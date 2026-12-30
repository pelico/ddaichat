import { json } from '../../../lib/auth'
import { testModel } from '../../../lib/upstream'
import type { Env, PublicModel } from '../../../lib/types'

// POST /api/models/test - 用表单中的临时配置测试连通性（不落库）
// body: { name?, base_url, protocol, api_key, model_id, supports_stream?, max_context? }
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return json({ error: '请求格式错误' }, 400)
  }

  const base_url = String(body.base_url ?? '').trim()
  const model_id = String(body.model_id ?? '').trim()
  const api_key = String(body.api_key ?? '').trim()
  if (!base_url || !model_id) return json({ error: '请先填写接口地址和模型 ID' }, 400)
  if (!api_key) return json({ error: '请填写 API Key' }, 400)

  const protocol = body.protocol === 'gemini' ? 'gemini' : 'openai'
  const now = Date.now()
  const model: PublicModel = {
    id: '',
    name: String(body.name ?? '').trim() || model_id,
    base_url,
    api_key,
    model_id,
    protocol,
    priority: 100,
    enabled: 1,
    max_context: Math.max(1, Math.trunc(Number(body.max_context) || 20)),
    temperature: 0.7,
    supports_stream: body.supports_stream === false ? 0 : 1,
    fail_count: 0,
    cooldown_until: 0,
    last_error: '',
    created_at: now,
    updated_at: now,
  }
  const result = await testModel(model)
  return json(result)
}
