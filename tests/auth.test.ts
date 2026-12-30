import test from 'node:test'
import assert from 'node:assert/strict'
import { checkPassword, signSession, verifySession, encryptSecret, decryptSecret } from '../lib/crypto'
import {
  createSessionCookie,
  isAuthenticated,
  reserveLoginAttempt,
  LOGIN_MAX_FAILURES,
  LOGIN_WINDOW_MS,
} from '../lib/auth'
import { onRequestPost as login } from '../functions/api/auth/login'
import { makeEnv, makeRequest, callHandler, authCookie } from './helpers/app'

const IP = '203.0.113.7'

function loginReq(password: string, ip = IP) {
  return makeRequest('/api/auth/login', { body: { password }, headers: { 'CF-Connecting-IP': ip } })
}

test('checkPassword 支持明文与 sha256: 哈希，错误密码拒绝', async () => {
  assert.equal(await checkPassword('hello', 'hello'), true)
  assert.equal(await checkPassword('hello ', 'hello'), false)
  assert.equal(await checkPassword('', ''), false)
  const hash = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' // sha256("hello")
  assert.equal(await checkPassword('hello', `sha256:${hash}`), true)
  assert.equal(await checkPassword('hello', `sha256:${hash.toUpperCase()}`), true)
  assert.equal(await checkPassword('hell0', `sha256:${hash}`), false)
  assert.equal(await checkPassword('hello', 'sha256:not-a-hash'), false)
})

test('会话签名可验证、过期失效、篡改失效', async () => {
  const good = await signSession({ exp: Date.now() + 60_000 }, 'secret')
  assert.ok(await verifySession(good, 'secret'))
  assert.equal(await verifySession(good, 'other-secret'), null)
  assert.equal(await verifySession(good + 'x', 'secret'), null)
  const expired = await signSession({ exp: Date.now() - 1 }, 'secret')
  assert.equal(await verifySession(expired, 'secret'), null)
})

test('修改 APP_PASSWORD 后旧会话失效，API Key 加解密不受影响', async () => {
  const env = makeEnv()
  const cookie = await authCookie(env)
  const req = () => makeRequest('/api/models', { method: 'GET', cookie })
  assert.equal(await isAuthenticated(req(), env), true)

  const enc = await encryptSecret('sk-abc', env.APP_SECRET)
  env.APP_PASSWORD = 'changed-password'
  assert.equal(await isAuthenticated(req(), env), false)
  assert.equal(await decryptSecret(enc, env.APP_SECRET), 'sk-abc')
})

test('缺少 APP_PASSWORD/APP_SECRET 时不接受会话或登录', async () => {
  const env = makeEnv({ APP_PASSWORD: '' })
  const res = await callHandler(login, { request: loginReq('test-password'), env })
  assert.equal(res.status, 500)
  assert.equal(await isAuthenticated(makeRequest('/api/models', { method: 'GET', cookie: 'dd_session=x' }), env), false)
  await assert.rejects(() => createSessionCookie(env))
})

test('登录限流：连续 9 次错误返回 401，第 10 次封禁返回 429，正确密码也会被拦', async () => {
  const env = makeEnv()
  for (let i = 1; i < LOGIN_MAX_FAILURES; i++) {
    const res = await callHandler(login, { request: loginReq('wrong'), env })
    assert.equal(res.status, 401, `第 ${i} 次应为 401`)
  }
  const tenth = await callHandler(login, { request: loginReq('wrong'), env })
  assert.equal(tenth.status, 429)
  assert.ok(Number(tenth.headers.get('Retry-After')) > 0)

  const correct = await callHandler(login, { request: loginReq('test-password'), env })
  assert.equal(correct.status, 429)
  assert.equal(correct.headers.get('Set-Cookie'), null)
})

test('登录限流按 IP 隔离：另一 IP 仍可登录成功并清空自己的失败记录', async () => {
  const env = makeEnv()
  for (let i = 0; i < LOGIN_MAX_FAILURES; i++) {
    await callHandler(login, { request: loginReq('wrong'), env })
  }
  const blocked = await callHandler(login, { request: loginReq('test-password'), env })
  assert.equal(blocked.status, 429)

  const other = await callHandler(login, { request: loginReq('test-password', '198.51.100.9'), env })
  assert.equal(other.status, 200)
  const setCookie = other.headers.get('Set-Cookie') || ''
  assert.match(setCookie, /^dd_session=/)
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /Secure/)
  assert.match(setCookie, /SameSite=Lax/)

  const row = env.DB.raw.prepare('SELECT * FROM login_attempts WHERE key = ?').get('198.51.100.9')
  assert.equal(row, undefined)
})

test('登录成功后清除失败计数', async () => {
  const env = makeEnv()
  await callHandler(login, { request: loginReq('wrong'), env })
  const ok = await callHandler(login, { request: loginReq('test-password'), env })
  assert.equal(ok.status, 200)
  const row = env.DB.raw.prepare('SELECT count FROM login_attempts WHERE key = ?').get(IP) as { count: number } | undefined
  assert.equal(row, undefined)
})

test('限流计数原子自增：并发请求不会丢计数', async () => {
  const env = makeEnv()
  const results = await Promise.all(Array.from({ length: 12 }, () => reserveLoginAttempt(env, IP)))
  const counts = results.map((r) => r.count).sort((a, b) => a - b)
  assert.deepEqual(counts, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
})

test('限流窗口过期后重置计数；封禁中保留封禁状态', async () => {
  const env = makeEnv()
  const now = Date.now()
  // 窗口已过期
  env.DB.raw.prepare('INSERT INTO login_attempts (key, count, first_at, blocked_until) VALUES (?, ?, ?, ?)')
    .run('1.2.3.4', 7, now - LOGIN_WINDOW_MS - 1000, 0)
  const reset = await reserveLoginAttempt(env, '1.2.3.4')
  assert.equal(reset.count, 1)
  assert.ok(reset.firstAt >= now)
  assert.equal(reset.blockedUntil, 0)

  // 已封禁：计数与截止时间保持不变
  const until = now + 60_000
  env.DB.raw.prepare('INSERT INTO login_attempts (key, count, first_at, blocked_until) VALUES (?, ?, ?, ?)')
    .run('5.6.7.8', 10, now, until)
  const during = await reserveLoginAttempt(env, '5.6.7.8')
  assert.equal(during.count, 10)
  assert.equal(during.blockedUntil, until)

  // 封禁已过期：重新从 1 开始计数
  env.DB.raw.prepare('UPDATE login_attempts SET blocked_until = ? WHERE key = ?').run(now - 1000, '5.6.7.8')
  const after = await reserveLoginAttempt(env, '5.6.7.8')
  assert.equal(after.count, 1)
  assert.equal(after.blockedUntil, 0)
})

test('限流查询异常时 fail-closed 返回 503，不放行登录', async () => {
  const env = makeEnv()
  env.DB.raw.exec('DROP TABLE login_attempts')
  const res = await callHandler(login, { request: loginReq('test-password'), env })
  assert.equal(res.status, 503)
})
