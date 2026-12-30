import { json } from '../../lib/auth'
import { newId } from '../../lib/crypto'
import { getModels } from '../../lib/db'
import { streamChat } from '../../lib/upstream'
import type { Env, ChatMessage, PublicModel } from '../../lib/types'

// POST /api/chat - 流式聊天（携带上下文 + 自动退避切换模型；支持复用原消息重试）
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return json({ error: '请求格式错误' }, 400)
  }

  const retry = body.retry === true
  const retryUserId = String(body.retry_user_id ?? '').trim()
  let content = String(body.content ?? '').trim()
  const systemPrompt = String(body.system ?? '').trim()
  let conversationId = String(body.conversation_id ?? '').trim()
  const requestedModel = String(body.model_id ?? 'auto').trim()

  // 先校验模型可用性，避免校验失败时留下空会话或孤儿消息
  const allModels = await getModels(env, true)
  if (!allModels.length) return json({ error: '尚未配置任何启用的模型，请先在设置页添加模型' }, 400)

  let candidates: PublicModel[] = allModels
  if (requestedModel !== 'auto') {
    const picked = allModels.find((m) => m.id === requestedModel)
    if (!picked) return json({ error: '指定的模型不存在或已禁用' }, 400)
    candidates = [picked]
  }

  let sessionInfo: Record<string, unknown> | null = null
  if (retry) {
    // 重试：复用已落库的用户消息，不再插入新消息，避免历史和上下文重复
    if (!conversationId || !retryUserId) return json({ error: '重试参数不完整，请重新发送消息' }, 400)
    const conv = await env.DB.prepare('SELECT id FROM conversations WHERE id = ?').bind(conversationId).first()
    if (!conv) return json({ error: '会话不存在' }, 404)
    // 只允许重试「最后一条提问」：否则历史会以其他消息结尾，回答会对应错问题
    const last = (await env.DB.prepare(
      'SELECT id, role FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'
    ).bind(conversationId).first()) as { id: string; role: string } | null
    if (!last || last.role !== 'user' || last.id !== retryUserId) {
      return json({ error: '只能重试最后一条提问' }, 400)
    }
    const original = (await env.DB.prepare(
      "SELECT content FROM messages WHERE id = ? AND conversation_id = ? AND role = 'user'"
    ).bind(retryUserId, conversationId).first()) as { content: string } | null
    if (!original) return json({ error: '找不到要重试的消息' }, 404)
    content = String(original.content ?? '').trim()
    if (!content) return json({ error: '要重试的消息为空' }, 400)
  } else {
    if (!content) return json({ error: '消息不能为空' }, 400)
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
    const userId = newId()
    const now = Date.now()
    await env.DB.prepare(
      'INSERT INTO messages (id, conversation_id, role, content, model_name, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(userId, conversationId, 'user', content, '', now).run()
    sessionInfo = { conversationId, userMessageId: userId }
  }

  // 组装上下文：先按候选模型中最大的 max_context 取最近消息，
  // 真正发给上游前再由 streamChat 按每个模型自己的 max_context 裁剪
  const maxContext = Math.max(...candidates.map((m) => Math.max(1, Math.floor(Number(m.max_context) || 0))))

  const { results } = await env.DB.prepare(
    `SELECT role, content FROM messages WHERE conversation_id = ?
     ORDER BY created_at DESC, rowid DESC LIMIT ?`
  ).bind(conversationId, maxContext).all()
  const history = ((results || []) as { role: string; content: string }[]).reverse()

  const messages: ChatMessage[] = []
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt })
  for (const m of history) {
    if (m.role === 'system') continue
    messages.push({ role: m.role as 'user' | 'assistant', content: m.content })
  }

  // 流式输出：首个 token 前失败自动切换模型；完成后落库助手消息。
  // 透传 request.signal：客户端点「停止生成」断开后中止上游请求且不写库（部分内容由前端调 /api/messages/partial 保存）
  const stream = streamChat(env, messages, candidates, {
    onStart: () => sessionInfo,
    onMeta: () => conversationId,
    onFinish: async (modelName, fullText) => {
      await env.DB.prepare(
        'INSERT INTO messages (id, conversation_id, role, content, model_name, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(newId(), conversationId, 'assistant', fullText, modelName, Date.now()).run()
      await env.DB.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').bind(Date.now(), conversationId).run()
    },
  }, request.signal)

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  })
}
