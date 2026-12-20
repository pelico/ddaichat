import { verifySession, signSession } from './crypto'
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
  if (!env.APP_SECRET) return false
  const cookies = parseCookies(request.headers.get('Cookie'))
  const token = cookies[COOKIE_NAME]
  if (!token) return false
  return !!(await verifySession(token, env.APP_SECRET))
}

export async function createSessionCookie(env: Env): Promise<string> {
  if (!env.APP_SECRET) throw new Error('APP_SECRET 未配置')
  const token = await signSession({ exp: Date.now() + SESSION_TTL_MS, iat: Date.now() }, env.APP_SECRET)
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
}

export const CLEAR_COOKIE = `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`

// ---------- 登录防爆破（D1 按 IP 计数） ----------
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

async function readAttempt(env: Env, key: string): Promise<LoginAttemptRow | null> {
  return (await env.DB.prepare('SELECT count, first_at, blocked_until FROM login_attempts WHERE key = ?')
    .bind(key)
    .first()) as LoginAttemptRow | null
}

// 返回剩余封禁毫秒数；0 表示未封禁
export async function getLoginBlock(env: Env, key: string): Promise<number> {
  try {
    const row = await readAttempt(env, key)
    if (!row) return 0
    const now = Date.now()
    if (row.blocked_until > now) return row.blocked_until - now
    // 窗口已过或封禁已解除：清理旧记录
    if (row.blocked_until > 0 || now - row.first_at > LOGIN_WINDOW_MS) {
      await env.DB.prepare('DELETE FROM login_attempts WHERE key = ?').bind(key).run()
    }
    return 0
  } catch {
    return 0
  }
}

export async function recordLoginFailure(env: Env, key: string): Promise<{ blocked: boolean; retryAfterMs: number }> {
  const now = Date.now()
  try {
    const row = await readAttempt(env, key)
    let count = 1
    let firstAt = now
    if (row && now - row.first_at <= LOGIN_WINDOW_MS) {
      count = row.count + 1
      firstAt = row.first_at
    }
    const blockedUntil = count >= LOGIN_MAX_FAILURES ? now + LOGIN_BLOCK_MS : 0
    await env.DB.prepare(
      `INSERT INTO login_attempts (key, count, first_at, blocked_until) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET count = excluded.count, first_at = excluded.first_at, blocked_until = excluded.blocked_until`
    ).bind(key, count, firstAt, blockedUntil).run()
    return { blocked: blockedUntil > now, retryAfterMs: blockedUntil > now ? LOGIN_BLOCK_MS : 0 }
  } catch {
    return { blocked: false, retryAfterMs: 0 }
  }
}

export async function clearLoginFailures(env: Env, key: string): Promise<void> {
  try {
    await env.DB.prepare('DELETE FROM login_attempts WHERE key = ?').bind(key).run()
  } catch {
    // 忽略清理失败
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
