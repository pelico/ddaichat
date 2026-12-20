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
