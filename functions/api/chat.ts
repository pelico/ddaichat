import { json } from '../../lib/auth'
import { newId } from '../../lib/crypto'
import { getModels } from '../../lib/db'
import { streamChat } from '../../lib/upstream'
import type { Env, ChatMessage, PublicModel } from '../../lib/types'

// POST /api/chat - 流式聊天（携带上下文 + 自动退避切换模型）
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return json({ error: '请求格式错误' }, 400)
  }

  let content = String(body.content ?? '').trim()
  const systemPrompt = String(body.system ?? '').trim()
  let conversationId = String(body.conversation_id ?? '').trim()
  const requestedModel = String(body.model_id ?? 'auto').trim()

  if (!content) return json({ error: '消息不能为空' }, 400)

  // 先校验模型可用性，避免校验失败时留下空会话或孤儿消息
  const allModels = await getModels(env, true)
  if (!allModels.length) return json({ error: '尚未配置任何启用的模型，请先在设置页添加模型' }, 400)

  let candidates: PublicModel[] = allModels
  if (requestedModel !== 'auto') {
    const picked = allModels.find((m) => m.id === requestedModel)
    if (!picked) return json({ error: '指定的模型不存在或已禁用' }, 400)
    candidates = [picked]
  }

  // 新建会话（首次消息时）
  if (!conversationId) {
    conversationId = newId()
    const now = Date.now()
    const title = content.replace(/\s+/g, ' ').slice(0, 24)
    await env.DB.prepare(
      'INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)'
    ).bind(conversationId, title, now, now).run()
  } else {
    const conv = await env.DB.prepare('SELECT id FROM conversations WHERE id = ?').bind(conversationId).first()
    if (!conv) return json({ error: '会话不存在' }, 404)
  }

  // 落库用户消息
  const now = Date.now()
  await env.DB.prepare(
    'INSERT INTO messages (id, conversation_id, role, content, model_name, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(newId(), conversationId, 'user', content, '', now).run()

  // 组装上下文：取该会话最近 max_context 条，按时间正序（当前 max_context 取全局最大或按选中模型）
  const maxContext = requestedModel === 'auto'
    ? Math.max(...candidates.map((m) => m.max_context), 10)
    : candidates[0].max_context

  const { results } = await env.DB.prepare(
    `SELECT role, content FROM messages WHERE conversation_id = ?
     ORDER BY created_at DESC, rowid DESC LIMIT ?`
  ).bind(conversationId, Math.max(1, maxContext)).all()
  const history = ((results || []) as { role: string; content: string }[]).reverse()

  const messages: ChatMessage[] = []
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt })
  for (const m of history) {
    if (m.role === 'system') continue
    messages.push({ role: m.role as 'user' | 'assistant', content: m.content })
  }

  // 流式输出：首个 token 前失败自动切换模型；完成后落库助手消息
  const stream = streamChat(env, messages, candidates, {
    onMeta: () => conversationId,
    onFinish: async (modelName, fullText) => {
      await env.DB.prepare(
        'INSERT INTO messages (id, conversation_id, role, content, model_name, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(newId(), conversationId, 'assistant', fullText, modelName, Date.now()).run()
      await env.DB.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').bind(Date.now(), conversationId).run()
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  })
}
