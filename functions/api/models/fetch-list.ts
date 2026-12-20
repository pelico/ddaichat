import { json } from '../../../lib/auth'
import { getModel } from '../../../lib/db'
import { fetchModelList } from '../../../lib/upstream'
import type { Env } from '../../../lib/types'

// POST /api/models/fetch-list - 拉取上游可用模型列表
// body: { base_url, protocol, api_key, model_id?, model_hint? }
// 若传 model_id（已保存模型）且 api_key / base_url 为空，则使用库中已保存的值
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return json({ error: '请求格式错误' }, 400)
  }

  let baseUrl = String(body.base_url ?? '').trim()
  const protocol = body.protocol === 'gemini' ? 'gemini' : 'openai'
  let apiKey = String(body.api_key ?? '').trim()
  const savedId = String(body.model_id ?? '').trim()
  // 当前表单里填的模型 ID（用于 AI Gateway /compat 推断提供商，如 google-ai-studio/gemini-2.5-flash）
  const modelHint = String(body.model_hint ?? '').trim()

  // 编辑模式：接口地址或 Key 只要有一个留空，就回退到库中已保存的值
  if (savedId && (!baseUrl || !apiKey)) {
    const saved = await getModel(env, savedId)
    if (!saved) return json({ error: '模型不存在' }, 404)
    if (!baseUrl) baseUrl = saved.base_url
    if (!apiKey) apiKey = saved.api_key
  }

  if (!baseUrl) return json({ error: '请先填写接口地址' }, 400)
  if (!apiKey) return json({ error: '请先填写 API Key' }, 400)

  const result = await fetchModelList(baseUrl, protocol, apiKey, modelHint)
  return json(result, result.ok ? 200 : 400)
}
