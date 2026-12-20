import { checkPassword } from '../../../lib/crypto'
import {
  createSessionCookie,
  json,
  getClientIp,
  getLoginBlock,
  recordLoginFailure,
  clearLoginFailures,
  LOGIN_MAX_FAILURES,
  LOGIN_BLOCK_MS,
} from '../../../lib/auth'
import { ensureInit } from '../../../lib/init'
import type { Env } from '../../../lib/types'

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let password = ''
  try {
    const body = await request.json()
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

  // 防爆破：同一 IP 在 15 分钟内连续失败过多时临时封禁
  const blockedMs = await getLoginBlock(env, ip)
  if (blockedMs > 0) {
    const retryAfter = Math.ceil(blockedMs / 1000)
    return json(
      { error: `尝试次数过多，请 ${Math.ceil(blockedMs / 60000)} 分钟后再试` },
      429,
      { 'Retry-After': String(retryAfter) }
    )
  }

  const ok = await checkPassword(password, env.APP_PASSWORD)
  if (!ok) {
    const r = await recordLoginFailure(env, ip)
    if (r.blocked) {
      return json(
        { error: `密码错误次数过多，已临时限制登录，请 ${Math.ceil(LOGIN_BLOCK_MS / 60000)} 分钟后再试` },
        429,
        { 'Retry-After': String(Math.ceil(r.retryAfterMs / 1000)) }
      )
    }
    // 不暴露剩余尝试次数，避免辅助爆破
    return json({ error: `密码错误（连续失败 ${LOGIN_MAX_FAILURES} 次将临时限制登录）` }, 401)
  }

  await clearLoginFailures(env, ip)
  const cookie = await createSessionCookie(env)
  return json({ ok: true }, 200, { 'Set-Cookie': cookie })
}
