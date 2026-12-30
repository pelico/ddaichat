import { json } from '../../../lib/auth'
import { newId } from '../../../lib/crypto'
import type { Env } from '../../../lib/types'

// GET /api/conversations - 会话列表（按更新时间倒序）
export const onRequestGet: PagesFunction<Env> = async ({ env }) => {
  const { results } = await env.DB.prepare(
    'SELECT id, title, created_at, updated_at FROM conversations ORDER BY updated_at DESC'
  ).all()
  return json({ conversations: results || [] })
}

// POST /api/conversations - 新建会话
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let title = '新对话'
  try {
    const body = (await request.json()) as Record<string, unknown> | null
    if (body?.title) title = String(body.title).trim().slice(0, 80) || '新对话'
  } catch {
    // 允许空 body
  }
  const id = newId()
  const now = Date.now()
  await env.DB.prepare(
    'INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)'
  ).bind(id, title, now, now).run()
  return json({ ok: true, id, title }, 201)
}
