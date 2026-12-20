import { json } from '../../../lib/auth'
import { getModels } from '../../../lib/db'
import { encryptSecret, newId } from '../../../lib/crypto'
import type { Env } from '../../../lib/types'

// GET /api/models - 列出所有模型（不回显明文 API Key，仅返回是否已配置）
export const onRequestGet: PagesFunction<Env> = async ({ env }) => {
  const models = await getModels(env)
  const safe = models.map(({ api_key, ...rest }) => ({ ...rest, has_key: !!api_key }))
  // now 用于前端按服务器时间计算冷却剩余时间，避免本机时钟偏差
  return json({ models: safe, now: Date.now() })
}

// POST /api/models - 新增模型
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return json({ error: '请求格式错误' }, 400)
  }
  const name = String(body.name ?? '').trim()
  const base_url = String(body.base_url ?? '').trim()
  const model_id = String(body.model_id ?? '').trim()
  if (!name || !base_url || !model_id) {
    return json({ error: '名称、接口地址和模型 ID 必填' }, 400)
  }
  const protocol = body.protocol === 'gemini' ? 'gemini' : 'openai'
  const api_key = String(body.api_key ?? '').trim()
  if (!api_key) return json({ error: 'API Key 必填' }, 400)
  const enc = await encryptSecret(api_key, env.APP_SECRET)
  const now = Date.now()
  const id = newId()
  const num = (v: unknown, fallback: number) => {
    const n = Number(v)
    return Number.isFinite(n) ? n : fallback
  }
  await env.DB.prepare(
    `INSERT INTO models (id, name, base_url, api_key_enc, model_id, protocol, priority, enabled, max_context, temperature, supports_stream, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, name, base_url, enc, model_id, protocol,
    Math.trunc(num(body.priority, 100)),
    body.enabled === false ? 0 : 1,
    Math.max(1, Math.trunc(num(body.max_context, 20))),
    Math.min(2, Math.max(0, num(body.temperature, 0.7))),
    body.supports_stream === false ? 0 : 1,
    now, now
  ).run()
  return json({ ok: true, id })
}
