// 上游模型调用：OpenAI 兼容 / Gemini 原生双协议 + SSE 流式 + 故障退避切换
import type { Env, ChatMessage, PublicModel } from './types'

const REQUEST_TIMEOUT_MS = 90_000
const BACKOFF_BASE_MS = 10_000
const BACKOFF_CAP_MS = 10 * 60_000

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function normalizeBase(url: string): string {
  return url.replace(/\/+$/, '')
}

interface PreparedRequest {
  url: string
  headers: Record<string, string>
  body: string
  protocol: PublicModel['protocol']
  stream: boolean
}

function buildRequest(model: PublicModel, messages: ChatMessage[], stream: boolean): PreparedRequest {
  if (model.protocol === 'gemini') {
    let base = normalizeBase(model.base_url)
    if (!/\/v1beta$/.test(base) && !/v1beta\//.test(base)) base = `${base}/v1beta`
    const action = stream ? 'streamGenerateContent' : 'generateContent'
    // 仅流式接口支持 alt=sse；非流式 generateContent 直接返回 JSON
    const url = `${base}/models/${encodeURIComponent(model.model_id)}:${action}${stream ? '?alt=sse' : ''}`
    const systemParts = messages
      .filter((m) => m.role === 'system')
      .map((m) => ({ text: m.content }))
    // 合并相邻同角色消息（Gemini 要求 user/model 交替，连续 user 可能被拒绝）
    const contents: { role: string; parts: { text: string }[] }[] = []
    for (const m of messages) {
      if (m.role === 'system') continue
      const role = m.role === 'assistant' ? 'model' : 'user'
      const last = contents[contents.length - 1]
      if (last && last.role === role) last.parts.push({ text: m.content })
      else contents.push({ role, parts: [{ text: m.content }] })
    }
    const body: Record<string, unknown> = {
      contents,
      generationConfig: { temperature: model.temperature },
    }
    if (systemParts.length) body.systemInstruction = { parts: systemParts }
    return {
      url,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': model.api_key },
      body: JSON.stringify(body),
      protocol: 'gemini',
      stream,
    }
  }

  // OpenAI 兼容（含 Google AI Studio /v1beta/openai/）
  let base = normalizeBase(model.base_url)
  if (!/\/chat\/completions$/.test(base)) base = `${base}/chat/completions`
  return {
    url: base,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${model.api_key}`,
    },
    body: JSON.stringify({
      model: model.model_id,
      messages,
      stream,
      temperature: model.temperature,
    }),
    protocol: 'openai',
    stream,
  }
}

function parseUpstreamChunk(protocol: PublicModel['protocol'], data: string): string {
  if (data === '[DONE]') return ''
  try {
    const json = JSON.parse(data)
    if (protocol === 'gemini') {
      const parts = json?.candidates?.[0]?.content?.parts
      if (!Array.isArray(parts)) return ''
      return parts.map((p: { text?: string }) => p?.text || '').join('')
    }
    return json?.choices?.[0]?.delta?.content ?? ''
  } catch {
    return ''
  }
}

function parseUpstreamFull(protocol: PublicModel['protocol'], text: string): string {
  try {
    const json = JSON.parse(text)
    if (protocol === 'gemini') {
      const parts = json?.candidates?.[0]?.content?.parts
      if (!Array.isArray(parts)) return ''
      return parts.map((p: { text?: string }) => p?.text || '').join('')
    }
    return json?.choices?.[0]?.message?.content ?? ''
  } catch {
    return ''
  }
}

interface AttemptResult {
  ok: boolean
  text: string
  partial: boolean
  reason: string
}

async function attempt(
  env: Env,
  model: PublicModel,
  messages: ChatMessage[],
  ctrl: ReadableStreamDefaultController<Uint8Array>,
  emitMeta: () => void
): Promise<AttemptResult> {
  const useStream = !!model.supports_stream
  const prepared = buildRequest(model, messages, useStream)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  let text = ''
  let emitted = false

  try {
    const resp = await fetch(prepared.url, {
      method: 'POST',
      headers: prepared.headers,
      body: prepared.body,
      signal: controller.signal,
    })
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '')
      return { ok: false, text, partial: false, reason: `HTTP ${resp.status} ${errBody.slice(0, 200)}` }
    }

    if (!useStream) {
      const raw = await resp.text()
      const content = parseUpstreamFull(prepared.protocol, raw)
      if (!content) return { ok: false, text, partial: false, reason: '空响应' }
      emitMeta()
      ctrl.enqueue(new TextEncoder().encode(sseEvent('delta', { text: content })))
      return { ok: true, text: content, partial: false, reason: '' }
    }

    const reader = resp.body?.getReader()
    if (!reader) return { ok: false, text, partial: false, reason: '上游未返回流' }
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data) continue
        const delta = parseUpstreamChunk(prepared.protocol, data)
        if (!delta) continue
        if (!emitted) {
          emitted = true
          emitMeta()
        }
        text += delta
        ctrl.enqueue(new TextEncoder().encode(sseEvent('delta', { text: delta })))
      }
    }
    if (!text) return { ok: false, text, partial: false, reason: '空响应' }
    return { ok: true, text, partial: false, reason: '' }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    return { ok: false, text, partial: emitted, reason }
  } finally {
    clearTimeout(timer)
  }
}

async function markFailure(env: Env, model: PublicModel, reason: string): Promise<void> {
  const fail = model.fail_count + 1
  const backoff = Math.min(BACKOFF_BASE_MS * Math.pow(2, fail - 1), BACKOFF_CAP_MS)
  const jitter = Math.floor(Math.random() * 2000)
  const until = Date.now() + backoff + jitter
  await env.DB.prepare(
    'UPDATE models SET fail_count = ?, cooldown_until = ?, last_error = ?, updated_at = ? WHERE id = ?'
  ).bind(fail, until, reason.slice(0, 500), Date.now(), model.id).run()
}

async function markSuccess(env: Env, model: PublicModel): Promise<void> {
  await env.DB.prepare(
    "UPDATE models SET fail_count = 0, cooldown_until = 0, last_error = '', updated_at = ? WHERE id = ?"
  ).bind(Date.now(), model.id).run()
}

export interface StreamHooks {
  onFinish?: (modelName: string, fullText: string) => Promise<void> | void
  onAttempt?: (modelName: string) => Promise<void> | void
  onMeta?: () => string
}

// 返回 SSE ReadableStream；按模型列表顺序尝试，失败自动切换并退避冷却
export function streamChat(
  env: Env,
  messages: ChatMessage[],
  models: PublicModel[],
  hooks: StreamHooks = {}
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    async start(ctrl) {
      const now = Date.now()
      const candidates = models.filter((m) => m.enabled && m.cooldown_until <= now)

      if (!candidates.length) {
        ctrl.enqueue(encoder.encode(sseEvent('error', { message: '所有模型都在冷却期或已禁用，请稍后再试或检查模型配置' })))
        ctrl.close()
        return
      }

      let metaSent = false
      for (const model of candidates) {
        if (hooks.onAttempt) await hooks.onAttempt(model.name)
        const result = await attempt(env, model, messages, ctrl, () => {
          if (!metaSent) {
            metaSent = true
            const conversationId = hooks.onMeta ? hooks.onMeta() : ''
            ctrl.enqueue(encoder.encode(sseEvent('meta', {
              model: model.name,
              modelId: model.id,
              conversationId,
            })))
          }
        })

        if (result.ok) {
          // DB 状态写入失败不应中断已生成的回复
          try { await markSuccess(env, model) } catch (e) { console.error('markSuccess failed', e) }
          try {
            if (hooks.onFinish) await hooks.onFinish(model.name, result.text)
          } catch (e) { console.error('onFinish failed', e) }
          ctrl.enqueue(encoder.encode(sseEvent('done', { model: model.name })))
          ctrl.close()
          return
        }

        try { await markFailure(env, model, result.reason) } catch (e) { console.error('markFailure failed', e) }
        if (result.partial) {
          ctrl.enqueue(encoder.encode(sseEvent('error', { message: `模型「${model.name}」输出中断：${result.reason}` })))
          ctrl.close()
          return
        }
        // 尚未输出任何内容，静默切换到下一个模型
      }

      ctrl.enqueue(encoder.encode(sseEvent('error', { message: '所有候选模型均调用失败，请检查 API Key、端点与额度' })))
      ctrl.close()
    },
  })
}

// 拉取上游可用模型列表（供设置页选择）
export async function fetchModelList(
  baseUrl: string,
  protocol: PublicModel['protocol'],
  apiKey: string
): Promise<{ ok: boolean; models: string[]; message: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20_000)
  try {
    if (protocol === 'gemini') {
      let base = normalizeBase(baseUrl)
      if (!/\/v1beta$/.test(base) && !/v1beta\//.test(base)) base = `${base}/v1beta`
      const url = `${base}/models`
      const resp = await fetch(url, {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
        signal: controller.signal,
      })
      if (!resp.ok) {
        const body = await resp.text().catch(() => '')
        return { ok: false, models: [], message: `HTTP ${resp.status} ${body.slice(0, 200)}` }
      }
      const json = await resp.json()
      const models = (json?.models || [])
        .map((m: { name?: string }) => (m.name || '').replace(/^models\//, ''))
        .filter(Boolean)
        .sort()
      return models.length
        ? { ok: true, models, message: `找到 ${models.length} 个模型` }
        : { ok: false, models: [], message: '接口返回为空，请检查 Key 与接口地址' }
    }

    // OpenAI 兼容（含 Google AI Studio /v1beta/openai/）
    let base = normalizeBase(baseUrl)
    // 去掉可能已拼上的 /chat/completions
    base = base.replace(/\/chat\/completions$/, '')
    const url = `${base}/models`
    const resp = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    })
    if (!resp.ok) {
      const body = await resp.text().catch(() => '')
      return { ok: false, models: [], message: `HTTP ${resp.status} ${body.slice(0, 200)}` }
    }
    const json = await resp.json()
    const models = (json?.data || [])
      .map((m: { id?: string }) => (m.id || '').trim())
      .filter(Boolean)
      .sort()
    return models.length
      ? { ok: true, models, message: `找到 ${models.length} 个模型` }
      : { ok: false, models: [], message: '接口返回为空，请检查 Key 与接口地址' }
  } catch (e) {
    return { ok: false, models: [], message: e instanceof Error ? e.message : String(e) }
  } finally {
    clearTimeout(timer)
  }
}

// 供设置页测试模型连通性（非流式）
export async function testModel(env: Env, model: PublicModel): Promise<{ ok: boolean; message: string }> {
  const prepared = buildRequest(model, [
    { role: 'user', content: '只回复两个字：正常' },
  ], false)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20_000)
  try {
    const resp = await fetch(prepared.url, {
      method: 'POST',
      headers: prepared.headers,
      body: prepared.body,
      signal: controller.signal,
    })
    if (!resp.ok) {
      const body = await resp.text().catch(() => '')
      return { ok: false, message: `HTTP ${resp.status} ${body.slice(0, 200)}` }
    }
    const raw = await resp.text()
    const content = parseUpstreamFull(prepared.protocol, raw)
    return content
      ? { ok: true, message: `连接成功，模型回复：${content.slice(0, 60)}` }
      : { ok: false, message: '连接成功但未解析到回复内容' }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  } finally {
    clearTimeout(timer)
  }
}
