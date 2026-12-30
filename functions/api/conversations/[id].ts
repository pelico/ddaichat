import { json } from '../../../lib/auth'
import type { Env } from '../../../lib/types'

type Ctx = PagesFunction<Env, string, { id: string }>

// GET /api/conversations/:id - 会话详情 + 全部消息
export const onRequestGet: Ctx = async ({ env, params }) => {
  const id = String(params.id)
  const conv = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(id).first()
  if (!conv) return json({ error: '会话不存在' }, 404)
  const { results } = await env.DB.prepare(
    'SELECT id, role, content, model_name, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC'
  ).bind(id).all()
  return json({ conversation: conv, messages: results || [] })
}

// PATCH /api/conversations/:id - 重命名
export const onRequestPatch: Ctx = async ({ request, env, params }) => {
  let title = ''
  try {
    const body = (await request.json()) as Record<string, unknown> | null
    title = String(body?.title ?? '').trim().slice(0, 80)
  } catch {
    return json({ error: '请求格式错误' }, 400)
  }
  if (!title) return json({ error: '标题不能为空' }, 400)
  await env.DB.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
    .bind(title, Date.now(), String(params.id)).run()
  return json({ ok: true })
}

// DELETE /api/conversations/:id - 删除会话（消息随外键级联删除）
export const onRequestDelete: Ctx = async ({ env, params }) => {
  const id = String(params.id)
  await env.DB.prepare('DELETE FROM messages WHERE conversation_id = ?').bind(id).run()
  await env.DB.prepare('DELETE FROM conversations WHERE id = ?').bind(id).run()
  return json({ ok: true })
}
