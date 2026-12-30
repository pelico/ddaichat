import { json } from '../../../lib/auth'
import { getModel } from '../../../lib/db'
import { fetchModelList } from '../../../lib/upstream'
import type { Env } from '../../../lib/types'

// 比较接口地址时忽略末尾斜杠与首尾空白
export function normalizeBaseUrl(url: string): string {
  return String(url || '').trim().replace(/\/+$/, '')
}

// POST /api/models/fetch-list - 拉取上游可用模型列表
// body: { base_url, protocol, api_key, model_id?, model_hint? }
// 编辑已保存模型且接口地址未变时，api_key / base_url 留空可回退到库中已保存的值；
// 一旦 base_url 与已保存值不同，必须重新输入 Key，避免已保存的 Key 被发送到任意地址。
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return json({ error: '请求格式错误' }, 400)
  }

  const baseInput = String(body.base_url ?? '').trim()
  const protocol = body.protocol === 'gemini' ? 'gemini' : 'openai'
  let apiKey = String(body.api_key ?? '').trim()
  const savedId = String(body.model_id ?? '').trim()
  // 当前表单里填的模型 ID（用于 AI Gateway /compat 推断提供商，如 google-ai-studio/gemini-2.5-flash）
  const modelHint = String(body.model_hint ?? '').trim()

  let baseUrl = baseInput
  if (savedId) {
    const saved = await getModel(env, savedId)
    if (!saved) return json({ error: '模型不存在' }, 404)
    if (!baseUrl) {
      baseUrl = saved.base_url
    } else if (normalizeBaseUrl(baseUrl) !== normalizeBaseUrl(saved.base_url)) {
      // 改动了接口地址：不允许回退到已保存的 Key
      if (!apiKey) return json({ error: '修改了接口地址，请重新输入 API Key' }, 400)
    } else if (!apiKey) {
      apiKey = saved.api_key
    }
  }

  if (!baseUrl) return json({ error: '请先填写接口地址' }, 400)
  if (!apiKey) return json({ error: '请先填写 API Key' }, 400)

  const result = await fetchModelList(baseUrl, protocol, apiKey, modelHint)
  return json(result, result.ok ? 200 : 400)
}
