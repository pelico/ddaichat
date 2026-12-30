import { deriveSessionSecret, verifySession, signSession } from './crypto'
import type { Env } from './types'

export const COOKIE_NAME = 'dd_session'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 天

export function parseCookies(header: string | null): Record<string, string> {
  const result: Record<string, string> = {}
  if (!header) return result
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (!k) continue
    try {
      result[k] = decodeURIComponent(v)
    } catch {
      result[k] = v
    }
  }
  return result
}

export async function isAuthenticated(request: Request, env: Env): Promise<boolean> {
  if (!env.APP_SECRET || !env.APP_PASSWORD) return false
  const cookies = parseCookies(request.headers.get('Cookie'))
  const token = cookies[COOKIE_NAME]
  if (!token) return false
  const secret = await deriveSessionSecret(env.APP_SECRET, env.APP_PASSWORD)
  return !!(await verifySession(token, secret))
}

export async function createSessionCookie(env: Env): Promise<string> {
  if (!env.APP_SECRET || !env.APP_PASSWORD) throw new Error('APP_SECRET 或 APP_PASSWORD 未配置')
  const secret = await deriveSessionSecret(env.APP_SECRET, env.APP_PASSWORD)
  const token = await signSession({ exp: Date.now() + SESSION_TTL_MS, iat: Date.now() }, secret)
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
}

export const CLEAR_COOKIE = `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`

// ---------- 登录防爆破（D1 按 IP 原子计数） ----------
export const LOGIN_WINDOW_MS = 15 * 60 * 1000
export const LOGIN_MAX_FAILURES = 10
export const LOGIN_BLOCK_MS = 15 * 60 * 1000

export function getClientIp(request: Request): string {
  const cf = request.headers.get('CF-Connecting-IP')
  if (cf && cf.trim()) return cf.trim()
  const xff = request.headers.get('X-Forwarded-For')
  if (xff && xff.trim()) return xff.split(',')[0].trim()
  return 'unknown'
}

interface LoginAttemptRow {
  count: number
  first_at: number
  blocked_until: number
}

export interface LoginAttemptState {
  count: number
  firstAt: number
  blockedUntil: number
}

// 原子占用一次尝试次数：一条 INSERT ... ON CONFLICT DO UPDATE ... RETURNING 完成
// 「封禁中保留 / 窗口过期重置 / 否则自增」，并发请求由 D1 串行化，不会丢失计数。
// 查询出错时直接抛出，由调用方按 fail-closed 处理，不能再放行。
export async function reserveLoginAttempt(env: Env, key: string): Promise<LoginAttemptState> {
  const now = Date.now()
  const row = (await env.DB.prepare(
    `INSERT INTO login_attempts (key, count, first_at, blocked_until)
     VALUES (?1, 1, ?2, 0)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE
         WHEN login_attempts.blocked_until > ?2 THEN login_attempts.count
         WHEN login_attempts.blocked_until > 0 OR login_attempts.first_at <= ?2 - ?3 THEN 1
         ELSE login_attempts.count + 1
       END,
       first_at = CASE
         WHEN login_attempts.blocked_until > ?2 THEN login_attempts.first_at
         WHEN login_attempts.blocked_until > 0 OR login_attempts.first_at <= ?2 - ?3 THEN ?2
         ELSE login_attempts.first_at
       END,
       blocked_until = CASE
         WHEN login_attempts.blocked_until > ?2 THEN login_attempts.blocked_until
         ELSE 0
       END
     RETURNING count, first_at, blocked_until`
  ).bind(key, now, LOGIN_WINDOW_MS).first()) as LoginAttemptRow | null
  if (!row) throw new Error('登录限流计数失败')
  return {
    count: Number(row.count) || 0,
    firstAt: Number(row.first_at) || now,
    blockedUntil: Number(row.blocked_until) || 0,
  }
}

// 达到上限后写入封禁截止时间；已有未过期封禁时不覆盖
export async function markLoginBlocked(env: Env, key: string): Promise<void> {
  const now = Date.now()
  await env.DB.prepare(
    'UPDATE login_attempts SET blocked_until = ?2 WHERE key = ?1 AND blocked_until <= ?3'
  ).bind(key, now + LOGIN_BLOCK_MS, now).run()
}

export async function clearLoginFailures(env: Env, key: string): Promise<void> {
  try {
    await env.DB.prepare('DELETE FROM login_attempts WHERE key = ?').bind(key).run()
  } catch (e) {
    // 清理失败不影响已通过校验的登录，但记录日志便于排查
    console.error('clearLoginFailures failed', e)
  }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  })
}
