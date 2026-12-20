import { json } from '../../../lib/auth'
import { encryptSecret, newId } from '../../../lib/crypto'
import type { Env } from '../../../lib/types'

// POST /api/models/batch - 从上游拉取的模型中批量添加
// 公共配置（base_url/protocol/api_key/temperature 等）共用，每个模型单独一条记录
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return json({ error: '请求格式错误' }, 400)
  }

  const rawIds = Array.isArray(body.model_ids) ? body.model_ids : []
  // 去重、去空、限制数量，避免误操作插入过多
  const modelIds: string[] = []
  for (const v of rawIds) {
    const id = String(v ?? '').trim()
    if (id && !modelIds.includes(id)) modelIds.push(id)
  }
  if (!modelIds.length) return json({ error: '请至少选择一个模型' }, 400)
  if (modelIds.length > 100) return json({ error: '一次最多添加 100 个模型' }, 400)

  const base_url = String(body.base_url ?? '').trim()
  const api_key = String(body.api_key ?? '').trim()
  if (!base_url || !api_key) {
    return json({ error: '接口地址和 API Key 必填' }, 400)
  }

  const protocol = body.protocol === 'gemini' ? 'gemini' : 'openai'
  const namePrefix = String(body.name_prefix ?? '').trim()
  const startPriority = Number(body.priority ?? 100) || 100
  const maxContext = Number(body.max_context ?? 20) || 20
  const temperature = Number(body.temperature ?? 0.7)
  const enabled = body.enabled === false ? 0 : 1
  const stream = body.supports_stream === false ? 0 : 1
  const enc = await encryptSecret(api_key, env.APP_SECRET)
  const now = Date.now()

  // 显示名称默认用模型 ID；若传了前缀，则为「前缀 · 模型ID」便于识别
  const stmts = modelIds.map((mid, i) => {
    const name = namePrefix ? `${namePrefix} · ${mid}` : mid
    return env.DB.prepare(
      `INSERT INTO models (id, name, base_url, api_key_enc, model_id, protocol, priority, enabled, max_context, temperature, supports_stream, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      newId(), name, base_url, enc, mid, protocol,
      startPriority + i * 10, // 按勾选顺序递增，间距 10 便于后续插入
      enabled, maxContext, temperature, stream, now, now
    )
  })
  await env.DB.batch(stmts)

  return json({ ok: true, count: modelIds.length, models: modelIds })
}
