import { isAuthenticated, json } from '../../lib/auth'
import { ensureInit } from '../../lib/init'
import type { Env } from '../../lib/types'

// 保护 /api/* 的所有路由，登录接口除外
export const onRequest: PagesFunction<Env> = async (context) => {
  const url = new URL(context.request.url)
  const path = url.pathname
  const publicPaths = ['/api/auth/login', '/api/auth/status']
  if (publicPaths.includes(path)) {
    return context.next()
  }
  const ok = await isAuthenticated(context.request, context.env)
  if (!ok) return json({ error: '未登录或会话已过期' }, 401)
  await ensureInit(context.env)
  return context.next()
}
