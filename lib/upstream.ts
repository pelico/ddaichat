// 上游模型调用：OpenAI 兼容 / Gemini 原生双协议 + SSE 流式 + 故障退避切换
import type { Env, ChatMessage, PublicModel } from './types'

// 超时策略：没有整条流的总时长上限（长回答/推理模型可一直流式输出）
const FIRST_TOKEN_TIMEOUT_MS = 60_000 // 发起请求到收到首段响应数据
const STREAM_IDLE_TIMEOUT_MS = 30_000 // 流式相邻数据块之间的最大间隔
const NON_STREAM_TIMEOUT_MS = 180_000 // 非流式模式等待完整响应
const TEST_TIMEOUT_MS = 45_000 // 设置页「测试连接」
const LIST_TIMEOUT_MS = 15_000 // 拉取模型列表（单次尝试）
const LIST_TOTAL_BUDGET_MS = 40_000 // 拉取模型列表总时限，避免多候选长时间等待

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
    // 不传 temperature：交给上游用官方默认值，避免影响推理质量或与部分模型不兼容
    const body: Record<string, unknown> = { contents }
    if (systemParts.length) body.systemInstruction = { parts: systemParts }
    return {
      url,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': model.api_key },
      body: JSON.stringify(body),
      protocol: 'gemini',
      stream,
    }
  }

  // OpenAI 兼容（含 Google AI Studio /v1beta/openai/ 与 AI Gateway /compat）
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
    }),
    protocol: 'openai',
    stream,
  }
}

interface StreamPayload {
  delta: string
  // OpenAI: 收到 [DONE]
  done: boolean
  // OpenAI: finish_reason 非空；Gemini: finishReason 非空
  finished: boolean
}

function parseStreamPayload(protocol: PublicModel['protocol'], data: string): StreamPayload {
  if (data === '[DONE]') return { delta: '', done: true, finished: true }
  try {
    const json = JSON.parse(data)
    if (protocol === 'gemini') {
      const cand = json?.candidates?.[0]
      const parts = cand?.content?.parts
      const delta = Array.isArray(parts) ? parts.map((p: { text?: string }) => p?.text || '').join('') : ''
      return { delta, done: false, finished: !!cand?.finishReason }
    }
    const choice = json?.choices?.[0]
    const delta = choice?.delta?.content ?? ''
    return { delta, done: false, finished: !!choice?.finish_reason }
  } catch {
    return { delta: '', done: false, finished: false }
  }
}

// 流正常结束应满足：OpenAI 收到 [DONE] 或 finish_reason；Gemini 收到 finishReason
export function isStreamComplete(protocol: PublicModel['protocol'], doneSeen: boolean, finishSeen: boolean): boolean {
  return protocol === 'gemini' ? finishSeen : doneSeen || finishSeen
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
  cancelled?: boolean
}

type TimeoutKind = '' | 'first' | 'idle' | 'total'

async function attempt(
  model: PublicModel,
  messages: ChatMessage[],
  emit: (event: string, data: unknown) => void,
  emitMeta: () => void,
  externalSignal?: AbortSignal
): Promise<AttemptResult> {
  const useStream = !!model.supports_stream
  const prepared = buildRequest(model, messages, useStream)
  const controller = new AbortController()
  // 用对象属性保存状态，避免 TS 把闭包赋值的变量收窄成 ''
  const state: { kind: TimeoutKind; cancelled: boolean } = { kind: '', cancelled: false }
  // 分阶段超时：先等首段响应，收到数据后切换为流式空闲超时，每个数据块都会重置
  let timer: ReturnType<typeof setTimeout> | null = null
  const arm = (ms: number, kind: TimeoutKind) => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      state.kind = kind
      controller.abort()
    }, ms)
  }
  const onExternalAbort = () => {
    state.cancelled = true
    controller.abort()
  }
  if (externalSignal) {
    if (externalSignal.aborted) return { ok: false, text: '', partial: false, reason: '已停止生成', cancelled: true }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  arm(useStream ? FIRST_TOKEN_TIMEOUT_MS : NON_STREAM_TIMEOUT_MS, useStream ? 'first' : 'total')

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
      emit('delta', { text: content })
      return { ok: true, text: content, partial: false, reason: '' }
    }

    const reader = resp.body?.getReader()
    if (!reader) return { ok: false, text, partial: false, reason: '上游未返回流' }
    const decoder = new TextDecoder()
    let buffer = ''
    let doneSeen = false
    let finishSeen = false
    const handleLine = (line: string) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) return
      const data = trimmed.slice(5).trim()
      if (!data) return
      const payload = parseStreamPayload(prepared.protocol, data)
      if (payload.done) doneSeen = true
      if (payload.finished) finishSeen = true
      if (!payload.delta) return
      if (!emitted) {
        emitted = true
        emitMeta()
      }
      text += payload.delta
      emit('delta', { text: payload.delta })
    }
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      // 收到任意数据即说明上游仍在输出：重置为空闲超时
      arm(STREAM_IDLE_TIMEOUT_MS, 'idle')
      buffer += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        handleLine(line)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) handleLine(buffer)
    if (state.cancelled) return { ok: false, text, partial: emitted, reason: '已停止生成', cancelled: true }
    if (!text) return { ok: false, text, partial: false, reason: '空响应' }
    if (!isStreamComplete(prepared.protocol, doneSeen, finishSeen)) {
      return { ok: false, text, partial: emitted, reason: '上游流提前结束（未收到完成标记），内容可能不完整' }
    }
    return { ok: true, text, partial: false, reason: '' }
  } catch (e) {
    if (state.cancelled) return { ok: false, text, partial: emitted, reason: '已停止生成', cancelled: true }
    let reason: string
    if (state.kind === 'first') reason = `首段响应超时（${FIRST_TOKEN_TIMEOUT_MS / 1000} 秒内未收到内容）`
    else if (state.kind === 'idle') reason = `流式输出超时（${STREAM_IDLE_TIMEOUT_MS / 1000} 秒无新数据）`
    else if (state.kind === 'total') reason = `响应超时（${NON_STREAM_TIMEOUT_MS / 1000} 秒）`
    else reason = e instanceof Error ? e.message : String(e)
    return { ok: false, text, partial: emitted, reason }
  } finally {
    if (timer) clearTimeout(timer)
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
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

// 按单个模型的上下文条数裁剪：系统提示始终保留，只取最近 N 条对话消息
export function trimMessages(messages: ChatMessage[], maxContext: number): ChatMessage[] {
  const limit = Math.max(1, Math.floor(Number(maxContext) || 0))
  const systems = messages.filter((m) => m.role === 'system')
  const rest = messages.filter((m) => m.role !== 'system')
  return [...systems, ...rest.slice(-limit)]
}

export interface StreamHooks {
  onStart?: () => Record<string, unknown> | null
  onFinish?: (modelName: string, fullText: string) => Promise<void> | void
  onAttempt?: (modelName: string) => Promise<void> | void
  onMeta?: () => string
}

// 返回 SSE ReadableStream；按模型列表顺序尝试，失败自动切换并退避冷却。
// 传入外部 signal（通常是 request.signal）：客户端断开或 Steam cancel 时中止上游请求，且不再写库。
export function streamChat(
  env: Env,
  messages: ChatMessage[],
  models: PublicModel[],
  hooks: StreamHooks = {},
  externalSignal?: AbortSignal
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const stop = new AbortController()
  const onExternalAbort = () => stop.abort()
  if (externalSignal) {
    if (externalSignal.aborted) stop.abort()
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const cleanup = () => {
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
  }
  return new ReadableStream<Uint8Array>({
    async start(ctrl) {
      const send = (event: string, data: unknown) => {
        try {
          ctrl.enqueue(encoder.encode(sseEvent(event, data)))
        } catch {
          // 客户端已断开 / 流已关闭：忽略后续写入
        }
      }
      const close = () => {
        try { ctrl.close() } catch { /* 已关闭 */ }
      }
      // 会话信息先于任何模型尝试下发，保证即使全部失败前端也知道要重试哪条消息
      if (hooks.onStart) {
        const info = hooks.onStart()
        if (info) send('session', info)
      }
      const now = Date.now()
      const cooling = models.filter((m) => m.enabled && m.cooldown_until > now)
      const candidates = models.filter((m) => m.enabled && m.cooldown_until <= now)

      if (!candidates.length) {
        let message = '所有模型都在冷却期或已禁用，请稍后再试或检查模型配置'
        if (cooling.length) {
          const soonest = cooling.reduce((a, b) => (a.cooldown_until < b.cooldown_until ? a : b))
          const waitSec = Math.max(1, Math.ceil((soonest.cooldown_until - now) / 1000))
          const who = cooling.length === 1
            ? `模型「${soonest.name}」正在冷却，约 ${waitSec} 秒后自动恢复`
            : `${cooling.length} 个模型正在冷却，最近约 ${waitSec} 秒后恢复（${soonest.name}）`
          const disabledCount = models.length - cooling.length
          message = `暂无可用模型：${who}${disabledCount > 0 ? `；另有 ${disabledCount} 个已禁用` : ''}`
        } else if (models.length) {
          message = '所有模型均已禁用，请到模型设置中启用'
        }
        send('error', { message })
        close()
        cleanup()
        return
      }

      let metaSent = false
      const failures: string[] = []
      // 告知前端本次尝试队列及被跳过的模型（冷却中/已禁用），便于展示退避进度与等待预期
      send('plan', {
        candidates: candidates.map((m) => ({ id: m.id, name: m.name })),
        skipped: [
          ...cooling.map((m) => ({ name: m.name, reason: 'cooling', remainingMs: Math.max(1, m.cooldown_until - now) })),
          ...models.filter((m) => !m.enabled).map((m) => ({ name: m.name, reason: 'disabled' })),
        ],
        firstTimeoutMs: FIRST_TOKEN_TIMEOUT_MS,
        startedAt: Date.now(),
      })
      for (let i = 0; i < candidates.length; i++) {
        if (stop.signal.aborted) break
        const model = candidates[i]
        send('attempt', {
          model: model.name,
          modelId: model.id,
          index: i + 1,
          total: candidates.length,
          startedAt: Date.now(),
        })
        if (hooks.onAttempt) await hooks.onAttempt(model.name)
        // 每个模型按自己的 max_context 裁剪上下文
        const modelMessages = trimMessages(messages, model.max_context)
        const result = await attempt(model, modelMessages, send, () => {
          if (!metaSent) {
            metaSent = true
            const conversationId = hooks.onMeta ? hooks.onMeta() : ''
            send('meta', {
              model: model.name,
              modelId: model.id,
              conversationId,
            })
          }
        }, stop.signal)

        // 客户端已停止：不再落库、不再发事件
        if (result.cancelled || stop.signal.aborted) {
          close()
          cleanup()
          return
        }

        if (result.ok) {
          // DB 状态写入失败不应中断已生成的回复
          try { await markSuccess(env, model) } catch (e) { console.error('markSuccess failed', e) }
          try {
            if (hooks.onFinish) await hooks.onFinish(model.name, result.text)
          } catch (e) { console.error('onFinish failed', e) }
          send('done', { model: model.name })
          close()
          cleanup()
          return
        }

        try { await markFailure(env, model, result.reason) } catch (e) { console.error('markFailure failed', e) }
        failures.push(`${model.name}：${result.reason.slice(0, 120)}`)
        if (result.partial) {
          send('error', { message: `模型「${model.name}」输出中断：${result.reason}` })
          close()
          cleanup()
          return
        }
        // 尚未输出任何内容：把失败原因和切换目标发给前端，避免长时间无反馈
        const next = candidates[i + 1]
        send('retry', {
          failed: model.name,
          failedId: model.id,
          reason: result.reason.slice(0, 160),
          next: next ? next.name : '',
          nextId: next ? next.id : '',
          remaining: candidates.length - i - 1,
        })
        // 然后切换到下一个模型
      }

      if (!stop.signal.aborted) {
        send('error', { message: `所有候选模型均调用失败：${failures.slice(0, 4).join('；')}`.slice(0, 600) })
      }
      close()
      cleanup()
    },
    cancel() {
      // 消费端取消响应流（客户端断开）：中止当前上游请求，onFinish 不会执行
      stop.abort()
    },
  })
}

/* ---------- 拉取上游模型列表（支持直连与 Cloudflare AI Gateway） ---------- */

const GOOGLE_LIST_URL = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000'

interface ModelListCandidate {
  url: string
  headers: Record<string, string>
  source: string // 成功时提示来源（为空表示上游本身）
}

interface CandidatePlan {
  candidates: ModelListCandidate[]
  hintOnly?: string
}

// 根据 base_url / 协议 / Key 生成候选的列表请求地址（按顺序尝试）
function buildListCandidates(
  baseUrl: string,
  protocol: PublicModel['protocol'],
  apiKey: string,
  modelHint: string
): CandidatePlan {
  const base = normalizeBase(baseUrl)
  const key = apiKey.trim()
  const candidates: ModelListCandidate[] = []
  const isGoogleKey = /^AIza[0-9A-Za-z_-]{10,}/.test(key)

  // Cloudflare AI Gateway 中转
  const aig = base.match(/^(https?:\/\/gateway\.ai\.cloudflare\.com\/v1\/[^/]+\/[^/]+)\/(.+)$/i)
  if (aig) {
    const gwRoot = aig[1]
    const rest = aig[2].replace(/^\/+|\/+$/g, '')
    const provider = (rest.split('/')[0] || '').toLowerCase()

    // 统一接口 /compat：先探测它自己的 /models，不行再按模型前缀或 Google Key 回退到 Google 官方列表
    if (provider === 'compat') {
      candidates.push({ url: `${gwRoot}/compat/v1/models`, headers: { Authorization: `Bearer ${key}` }, source: '' })
      const hintProvider = modelHint.includes('/') ? modelHint.split('/')[0].toLowerCase() : ''
      if ((hintProvider === 'google-ai-studio' || isGoogleKey || protocol === 'gemini') && isGoogleKey) {
        candidates.push({
          url: GOOGLE_LIST_URL,
          headers: { 'x-goog-api-key': key },
          source: 'Google 官方接口（compat 网关不支持列模型）',
        })
      }
      return { candidates }
    }

    // Google AI Studio 网关：优先试已被验证可用的 OpenAI 兼容列表（注意 GET 不能带 Content-Type），
    // 再试 v1beta / v1 原生列表；不行再用 Google Key 回退 Google 官方列表
    if (provider === 'google-ai-studio') {
      const gwBase = `${gwRoot}/google-ai-studio`
      candidates.push(
        { url: `${gwBase}/v1beta/openai/models`, headers: { Authorization: `Bearer ${key}` }, source: '' },
        { url: `${gwBase}/v1beta/models?pageSize=1000`, headers: { 'x-goog-api-key': key }, source: '' },
        { url: `${gwBase}/v1beta/models?pageSize=1000`, headers: { Authorization: `Bearer ${key}` }, source: '' },
        { url: `${gwBase}/v1/models?pageSize=1000`, headers: { 'x-goog-api-key': key }, source: '' }
      )
      if (isGoogleKey) {
        candidates.push({
          url: GOOGLE_LIST_URL,
          headers: { 'x-goog-api-key': key },
          source: 'Google 官方接口（网关列模型不可用）',
        })
      }
      return { candidates }
    }

    // 其他 AI Gateway 提供商：尝试通用的 OpenAI 风格模型列表
    const gwBase = `${gwRoot}/${rest.split('/')[0]}`
    candidates.push(
      { url: `${gwBase}/v1/models`, headers: { Authorization: `Bearer ${key}` }, source: '' },
      { url: `${gwBase}/models`, headers: { Authorization: `Bearer ${key}` }, source: '' }
    )
    return { candidates }
  }

  // 直连 Gemini 原生
  if (protocol === 'gemini') {
    let b = base
    if (/\/openai$/i.test(b)) {
      candidates.push({ url: `${b}/models`, headers: { Authorization: `Bearer ${key}` }, source: '' })
      b = b.replace(/\/openai$/i, '')
    }
    const rootNoVer = b.replace(/\/(v1beta|v1)$/i, '')
    candidates.push(
      { url: `${rootNoVer}/v1beta/models?pageSize=1000`, headers: { 'x-goog-api-key': key }, source: '' },
      // 部分第三方中转只认 Bearer 认证，补一组同样的路径
      { url: `${rootNoVer}/v1beta/models?pageSize=1000`, headers: { Authorization: `Bearer ${key}` }, source: '' },
      { url: `${rootNoVer}/v1/models?pageSize=1000`, headers: { 'x-goog-api-key': key }, source: '' },
      { url: `${rootNoVer}/v1/models`, headers: { 'x-goog-api-key': key }, source: '' }
    )
    return { candidates }
  }

  // 直连 OpenAI 兼容
  let b = base.replace(/\/chat\/completions$/, '')
  candidates.push({ url: `${b}/models`, headers: { Authorization: `Bearer ${key}` }, source: '' })
  // Google AI Studio 的 OpenAI 兼容端点若未实现 /models，回退到原生列表接口
  if (/generativelanguage\.googleapis\.com\/v1beta\/openai/i.test(b)) {
    candidates.push({ url: GOOGLE_LIST_URL, headers: { 'x-goog-api-key': key }, source: 'Google 原生列表接口' })
  } else if (/\/v1beta\/openai$/i.test(b)) {
    candidates.push({
      url: `${b.replace(/\/openai$/i, '')}/models?pageSize=1000`,
      headers: { 'x-goog-api-key': key },
      source: '',
    })
  }
  return { candidates }
}

// 兼容 OpenAI（data[].id）、Gemini 原生（models[].name）及网关包装（result[] / result.data[]）等返回结构
function extractModelNames(json: unknown): string[] {
  const out = new Set<string>()
  const add = (v: unknown) => {
    if (typeof v !== 'string') return
    const id = v.trim().replace(/^models\//, '')
    if (id) out.add(id)
  }
  const visit = (node: unknown, depth: number) => {
    if (depth > 5 || node == null) return
    if (Array.isArray(node)) {
      for (const item of node) {
        if (typeof item === 'string') {
          add(item)
        } else if (item && typeof item === 'object') {
          const o = item as Record<string, unknown>
          const idVal = o.id ?? o.model ?? o.name
          if (typeof idVal === 'string') add(idVal)
          else visit(o, depth + 1)
        }
      }
      return
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>
      for (const field of ['models', 'data', 'result', 'list']) {
        if (field in obj) visit(obj[field], depth + 1)
      }
    }
  }
  visit(json, 0)
  return Array.from(out)
}

function extractErrorText(json: unknown): string {
  if (!json || typeof json !== 'object') return ''
  const obj = json as Record<string, unknown>
  const err = obj.error
  if (typeof err === 'string') return err
  if (Array.isArray(err)) {
    return err
      .map((e) => {
        if (typeof e === 'string') return e
        if (e && typeof e === 'object') {
          const o = e as Record<string, unknown>
          return [o.message, o.code].filter(Boolean).join(' ')
        }
        return ''
      })
      .filter(Boolean)
      .join('; ')
  }
  if (err && typeof err === 'object') {
    const o = err as Record<string, unknown>
    return String(o.message || o.type || o.code || '')
  }
  if (obj.success === false) {
    return typeof obj.message === 'string' ? obj.message : '网关返回失败'
  }
  return ''
}

interface ListTryResult {
  ok: boolean
  models: string[]
  error: string
}

async function tryFetchModelList(candidate: ModelListCandidate, timeoutMs = LIST_TIMEOUT_MS): Promise<ListTryResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    // 注意：GET 请求不要带 Content-Type: application/json，部分网关会因此报 Internal server error
    const resp = await fetch(candidate.url, {
      method: 'GET',
      headers: candidate.headers,
      signal: controller.signal,
    })
    const text = await resp.text().catch(() => '')
    if (!resp.ok) {
      let detail = ''
      try {
        detail = extractErrorText(JSON.parse(text))
      } catch {
        detail = text.slice(0, 120)
      }
      return { ok: false, models: [], error: `HTTP ${resp.status}${detail ? ' ' + detail : ''}` }
    }
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      return { ok: false, models: [], error: `返回非 JSON：${text.slice(0, 100)}` }
    }
    const models = extractModelNames(json)
    if (models.length) return { ok: true, models, error: '' }
    const errText = extractErrorText(json)
    return { ok: false, models: [], error: errText || `未解析到模型（${text.slice(0, 100)}）` }
  } catch (e) {
    const msg = e instanceof Error
      ? (e.name === 'AbortError' ? '请求超时' : e.message)
      : String(e)
    return { ok: false, models: [], error: msg }
  } finally {
    clearTimeout(timer)
  }
}

// 拉取上游可用模型列表（供设置页选择）
export async function fetchModelList(
  baseUrl: string,
  protocol: PublicModel['protocol'],
  apiKey: string,
  modelHint = ''
): Promise<{ ok: boolean; models: string[]; message: string }> {
  const plan = buildListCandidates(baseUrl, protocol, apiKey, modelHint)
  if (!plan.candidates.length) {
    return { ok: false, models: [], message: plan.hintOnly || '无法生成模型列表请求地址' }
  }
  const failures: { url: string; error: string }[] = []
  let timedOut = false
  const deadline = Date.now() + LIST_TOTAL_BUDGET_MS
  for (const candidate of plan.candidates) {
    const remaining = deadline - Date.now()
    if (remaining < 1000) { timedOut = true; break }
    const r = await tryFetchModelList(candidate, Math.min(LIST_TIMEOUT_MS, remaining))
    if (r.ok) {
      const models = Array.from(new Set(r.models)).sort()
      const src = candidate.source ? `（来自 ${candidate.source}）` : ''
      return { ok: true, models, message: `找到 ${models.length} 个模型${src}` }
    }
    failures.push({ url: candidate.url, error: r.error })
  }
  const detail = failures
    .map((f) => `${f.url.replace(/^https?:\/\//, '').slice(0, 95)} → ${f.error.slice(0, 110)}`)
    .join('；')
  const authHint = failures.some((f) => /HTTP (401|403)/.test(f.error))
    ? '；若网关开启了认证（Authenticated Gateway）或启用了 BYOK，请确认当前 Key 与网关配置匹配'
    : ''
  const timeoutHint = timedOut ? `；总耗时超过 ${LIST_TOTAL_BUDGET_MS / 1000} 秒，剩余地址未尝试` : ''
  return {
    ok: false,
    models: [],
    message: `接口返回异常：${detail}${authHint}${timeoutHint}`.slice(0, 600),
  }
}

// 供设置页测试模型连通性（非流式）
export async function testModel(model: PublicModel): Promise<{ ok: boolean; message: string }> {
  const prepared = buildRequest(model, [
    { role: 'user', content: '只回复两个字：正常' },
  ], false)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS)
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
