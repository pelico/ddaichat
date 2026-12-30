import { json } from '../../../lib/auth'
import { newId } from '../../../lib/crypto'
import type { Env } from '../../../lib/types'

// POST /api/messages/partial - 保存「停止生成」时已输出的部分回答
// body: { conversation_id, user_message_id, content, model_name? }
// 仅允许为会话最后一条（尚未有回答的）用户消息写入一次，避免重复或错位。
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return json({ error: '请求格式错误' }, 400)
  }
  const conversationId = String(body.conversation_id ?? '').trim()
  const userMessageId = String(body.user_message_id ?? '').trim()
  const content = String(body.content ?? '')
  const modelName = String(body.model_name ?? '').trim().slice(0, 120)
  if (!conversationId || !userMessageId) return json({ error: '参数不完整' }, 400)
  if (!content.trim()) return json({ error: '没有可保存的内容' }, 400)
  if (content.length > 200_000) return json({ error: '内容过长' }, 400)

  const conv = await env.DB.prepare('SELECT id FROM conversations WHERE id = ?').bind(conversationId).first()
  if (!conv) return json({ error: '会话不存在' }, 404)

  const last = (await env.DB.prepare(
    'SELECT id, role FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'
  ).bind(conversationId).first()) as { id: string; role: string } | null
  if (!last || last.role !== 'user' || last.id !== userMessageId) {
    return json({ error: '该提问已不是最后一条消息，无法保存部分回答' }, 409)
  }

  const now = Date.now()
  await env.DB.prepare(
    'INSERT INTO messages (id, conversation_id, role, content, model_name, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(newId(), conversationId, 'assistant', content, modelName, now).run()
  await env.DB.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').bind(now, conversationId).run()
  return json({ ok: true })
}
