import { checkPassword } from '../../../lib/crypto'
import {
  createSessionCookie,
  json,
  getClientIp,
  reserveLoginAttempt,
  markLoginBlocked,
  clearLoginFailures,
  LOGIN_MAX_FAILURES,
  LOGIN_BLOCK_MS,
} from '../../../lib/auth'
import { ensureInit } from '../../../lib/init'
import type { Env } from '../../../lib/types'

function blockedResponse(retryAfterMs: number, message?: string): Response {
  const ms = Math.max(1, retryAfterMs)
  return json(
    { error: message || `尝试次数过多，请 ${Math.ceil(ms / 60000)} 分钟后再试` },
    429,
    { 'Retry-After': String(Math.ceil(ms / 1000)) }
  )
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let password = ''
  try {
    const body = (await request.json()) as Record<string, unknown> | null
    password = String(body?.password ?? '')
  } catch {
    return json({ error: '请求格式错误' }, 400)
  }
  if (!password) return json({ error: '请输入密码' }, 400)

  // 防止未配置密钥时用可预测的空/默认密钥签发会话
  if (!env.APP_PASSWORD || !env.APP_SECRET) {
    return json({ error: '服务端未配置 APP_PASSWORD 或 APP_SECRET，请检查 Cloudflare 环境变量' }, 500)
  }

  await ensureInit(env)
  const ip = getClientIp(request)

  // 防爆破：校验密码前先原子占用一次尝试次数，并发请求也无法绕过
  let attempt
  try {
    attempt = await reserveLoginAttempt(env, ip)
  } catch (e) {
    // 限流失效时拒绝登录（fail-closed），避免数据库异常时被无限爆破
    console.error('reserveLoginAttempt failed', e)
    return json({ error: '登录服务暂时不可用，请稍后重试' }, 503)
  }

  const now = Date.now()
  if (attempt.blockedUntil > now) {
    return blockedResponse(attempt.blockedUntil - now)
  }
  if (attempt.count > LOGIN_MAX_FAILURES) {
    // 并发请求可能已越过上限：立即封禁并拒绝，不再校验密码
    try {
      await markLoginBlocked(env, ip)
    } catch (e) {
      console.error('markLoginBlocked failed', e)
    }
    return blockedResponse(LOGIN_BLOCK_MS, `尝试次数过多，已临时限制登录，请 ${Math.ceil(LOGIN_BLOCK_MS / 60000)} 分钟后再试`)
  }

  const ok = await checkPassword(password, env.APP_PASSWORD)
  if (!ok) {
    if (attempt.count >= LOGIN_MAX_FAILURES) {
      try {
        await markLoginBlocked(env, ip)
      } catch (e) {
        console.error('markLoginBlocked failed', e)
      }
      return blockedResponse(LOGIN_BLOCK_MS, `密码错误次数过多，已临时限制登录，请 ${Math.ceil(LOGIN_BLOCK_MS / 60000)} 分钟后再试`)
    }
    // 不暴露剩余尝试次数，避免辅助爆破
    return json({ error: `密码错误（连续失败 ${LOGIN_MAX_FAILURES} 次将临时限制登录）` }, 401)
  }

  await clearLoginFailures(env, ip)
  const cookie = await createSessionCookie(env)
  return json({ ok: true }, 200, { 'Set-Cookie': cookie })
}
