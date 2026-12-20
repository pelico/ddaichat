import { isAuthenticated, json } from '../../lib/auth'
import { ensureInit } from '../../lib/init'
import type { Env } from '../../lib/types'

// 保护 /api/* 的所有路由，登录接口除外
export const onRequest: PagesFunction<Env> = async (context) => {
  const url = new URL(context.request.url)
  const path = url.pathname
  // 环境变量缺失时给出明确提示，避免用空密钥/默认值继续运行
  if (!context.env.APP_PASSWORD || !context.env.APP_SECRET) {
    return json({ error: '服务端未配置 APP_PASSWORD 或 APP_SECRET，请检查 Cloudflare 环境变量' }, 500)
  }
  const publicPaths = ['/api/auth/login', '/api/auth/status']
  if (publicPaths.includes(path)) {
    return context.next()
  }
  const ok = await isAuthenticated(context.request, context.env)
  if (!ok) return json({ error: '未登录或会话已过期' }, 401)
  await ensureInit(context.env)
  return context.next()
}
