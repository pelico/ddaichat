import { checkPassword } from '../../../lib/crypto'
import { createSessionCookie, json } from '../../../lib/auth'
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

  const ok = await checkPassword(password, env.APP_PASSWORD || '')
  if (!ok) return json({ error: '密码错误' }, 401)

  await ensureInit(env)
  const cookie = await createSessionCookie(env)
  return json({ ok: true }, 200, { 'Set-Cookie': cookie })
}
