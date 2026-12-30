import { json } from '../../../lib/auth'
import { getModel } from '../../../lib/db'
import { encryptSecret } from '../../../lib/crypto'
import type { Env } from '../../../lib/types'

type Ctx = PagesFunction<Env, string, { id: string }>

// 比较接口地址时忽略末尾斜杠与首尾空白
function normalizeBaseUrl(url: string): string {
  return String(url || '').trim().replace(/\/+$/, '')
}

// PUT /api/models/:id - 更新模型
export const onRequestPut: Ctx = async ({ request, env, params }) => {
  const id = String(params.id)
  const existing = await getModel(env, id)
  if (!existing) return json({ error: '模型不存在' }, 404)
  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return json({ error: '请求格式错误' }, 400)
  }

  const name = String(body.name ?? existing.name).trim()
  const base_url = String(body.base_url ?? existing.base_url).trim()
  const model_id = String(body.model_id ?? existing.model_id).trim()
  if (!name || !base_url || !model_id) {
    return json({ error: '名称、接口地址和模型 ID 必填' }, 400)
  }
  const protocol = body.protocol === 'gemini' ? 'gemini' : (body.protocol === 'openai' ? 'openai' : existing.protocol)

  // api_key 留空表示不修改；但接口地址变化时必须重新输入 Key，
  // 避免已保存的 Key 被改址后发送到任意服务器
  const newKey = String(body.api_key ?? '').trim()
  const baseChanged = normalizeBaseUrl(base_url) !== normalizeBaseUrl(existing.base_url)
  if (baseChanged && !newKey) {
    return json({ error: '修改了接口地址，请重新输入 API Key' }, 400)
  }
  const enc = newKey ? await encryptSecret(newKey, env.APP_SECRET) : null

  const num = (v: unknown, fallback: number) => {
    const n = Number(v)
    return Number.isFinite(n) ? n : fallback
  }
  const priority = Math.trunc(num(body.priority, existing.priority))
  const enabled = body.enabled === undefined ? existing.enabled : (body.enabled ? 1 : 0)
  const max_context = Math.max(1, Math.trunc(num(body.max_context, existing.max_context)))
  const supports_stream = body.supports_stream === undefined ? existing.supports_stream : (body.supports_stream ? 1 : 0)

  // 改了配置（地址/模型/协议/Key，或从禁用改回启用）就清掉旧的失败计数与冷却，立即恢复可用
  const configChanged = enc !== null
    || baseChanged
    || model_id !== existing.model_id
    || protocol !== existing.protocol
    || (!existing.enabled && enabled === 1)
  const resetHealth = configChanged ? ", fail_count=0, cooldown_until=0, last_error=''" : ''

  if (enc !== null) {
    await env.DB.prepare(
      `UPDATE models SET name=?, base_url=?, api_key_enc=?, model_id=?, protocol=?, priority=?, enabled=?, max_context=?, supports_stream=?, updated_at=?${resetHealth} WHERE id=?`
    ).bind(name, base_url, enc, model_id, protocol, priority, enabled, max_context, supports_stream, Date.now(), id).run()
  } else {
    await env.DB.prepare(
      `UPDATE models SET name=?, base_url=?, model_id=?, protocol=?, priority=?, enabled=?, max_context=?, supports_stream=?, updated_at=?${resetHealth} WHERE id=?`
    ).bind(name, base_url, model_id, protocol, priority, enabled, max_context, supports_stream, Date.now(), id).run()
  }
  return json({ ok: true })
}

// DELETE /api/models/:id - 删除模型
export const onRequestDelete: Ctx = async ({ env, params }) => {
  await env.DB.prepare('DELETE FROM models WHERE id = ?').bind(String(params.id)).run()
  return json({ ok: true })
}
