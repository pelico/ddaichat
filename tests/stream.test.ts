import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { streamChat, isStreamComplete, trimMessages } from '../lib/upstream'
import type { PublicModel } from '../lib/types'
import { makeEnv, parseSse } from './helpers/app'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

function baseModel(overrides: Partial<PublicModel> = {}): PublicModel {
  return {
    id: 'm1',
    name: 'Test Model',
    base_url: 'https://upstream.example/v1',
    api_key: 'sk-test',
    model_id: 'test-model',
    protocol: 'openai',
    priority: 100,
    enabled: 1,
    max_context: 20,
    temperature: 0.7,
    supports_stream: 1,
    fail_count: 0,
    cooldown_until: 0,
    last_error: '',
    created_at: 1,
    updated_at: 1,
    ...overrides,
  }
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(encoder.encode(c))
      ctrl.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

function withTimeout<T>(p: Promise<T>, ms = 3000): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('测试超时')), ms)),
  ])
}

test('isStreamComplete：OpenAI 认 [DONE] 或 finish_reason，Gemini 只认 finishReason', () => {
  assert.equal(isStreamComplete('openai', true, false), true)
  assert.equal(isStreamComplete('openai', false, true), true)
  assert.equal(isStreamComplete('openai', false, false), false)
  assert.equal(isStreamComplete('gemini', false, true), true)
  assert.equal(isStreamComplete('gemini', false, false), false)
  assert.equal(isStreamComplete('gemini', true, false), false)
})

test('正常流式响应：输出 delta 并落库，触发 onFinish 与 done', async () => {
  const env = makeEnv()
  globalThis.fetch = (async () => sseResponse([
    'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ])) as typeof fetch

  let finished: { name: string; text: string } | null = null
  const stream = streamChat(env, [{ role: 'user', content: 'hi' }], [baseModel()], {
    onStart: () => ({ conversationId: 'c1', userMessageId: 'u1' }),
    onMeta: () => 'c1',
    onFinish: (name, text) => { finished = { name, text } },
  })
  const events = parseSse(await new Response(stream).text())
  const names = events.map((e) => e.event)
  assert.equal(names[0], 'session')
  assert.deepEqual(events[0].data, { conversationId: 'c1', userMessageId: 'u1' })
  assert.ok(names.includes('meta'))
  assert.ok(names.includes('done'))
  const text = events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('')
  assert.equal(text, '你好')
  assert.deepEqual(finished, { name: 'Test Model', text: '你好' })
})

test('只有 finish_reason 没有 [DONE] 也算完整（OpenAI 兼容网关常见）', async () => {
  const env = makeEnv()
  globalThis.fetch = (async () => sseResponse([
    'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"length"}]}\n\n',
  ])) as typeof fetch
  let finished = false
  const stream = streamChat(env, [{ role: 'user', content: 'hi' }], [baseModel()], {
    onFinish: () => { finished = true },
  })
  const events = parseSse(await new Response(stream).text())
  assert.ok(events.some((e) => e.event === 'done'))
  assert.equal(events.some((e) => e.event === 'error'), false)
  assert.equal(finished, true)
})

test('流提前结束（无 [DONE]/finish_reason）不算成功：发 error 且不落库', async () => {
  const env = makeEnv()
  globalThis.fetch = (async () => sseResponse([
    'data: {"choices":[{"delta":{"content":"半句"}}]}\n\n',
  ])) as typeof fetch
  let finished = false
  const stream = streamChat(env, [{ role: 'user', content: 'hi' }], [baseModel()], {
    onFinish: () => { finished = true },
  })
  const events = parseSse(await new Response(stream).text())
  const delta = events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('')
  assert.equal(delta, '半句')
  assert.equal(finished, false)
  assert.equal(events.some((e) => e.event === 'done'), false)
  const err = events.find((e) => e.event === 'error')
  assert.ok(err)
  assert.match(err.data.message, /提前结束/)
})

test('Gemini 原生流：缺 finishReason 视为不完整', async () => {
  const env = makeEnv()
  globalThis.fetch = (async () => sseResponse([
    'data: {"candidates":[{"content":{"parts":[{"text":"部分"}]}}]}\n\n',
  ])) as typeof fetch
  let finished = false
  const model = baseModel({ protocol: 'gemini', base_url: 'https://gemini.example' })
  const stream = streamChat(env, [{ role: 'user', content: 'hi' }], [model], {
    onFinish: () => { finished = true },
  })
  const events = parseSse(await new Response(stream).text())
  assert.equal(finished, false)
  const err = events.find((e) => e.event === 'error')
  assert.ok(err)
  assert.match(err.data.message, /提前结束/)
  assert.equal(events.some((e) => e.event === 'done'), false)
})

test('Gemini 原生流：带 finishReason 正常完成', async () => {
  const env = makeEnv()
  globalThis.fetch = (async () => sseResponse([
    'data: {"candidates":[{"content":{"parts":[{"text":"完成"}]},"finishReason":"STOP"}]}\n\n',
  ])) as typeof fetch
  let finished: string | null = null
  const model = baseModel({ protocol: 'gemini', base_url: 'https://gemini.example' })
  const stream = streamChat(env, [{ role: 'user', content: 'hi' }], [model], {
    onFinish: (_name, text) => { finished = text },
  })
  const events = parseSse(await new Response(stream).text())
  assert.equal(finished, '完成')
  assert.ok(events.some((e) => e.event === 'done'))
})

test('外部 signal 已中止时不再请求上游、不落库', async () => {
  const env = makeEnv()
  let called = false
  globalThis.fetch = (async () => { called = true; return sseResponse([]) }) as typeof fetch
  const ac = new AbortController()
  ac.abort()
  let finished = false
  const stream = streamChat(env, [{ role: 'user', content: 'hi' }], [baseModel()], {
    onFinish: () => { finished = true },
  }, ac.signal)
  const events = parseSse(await new Response(stream).text())
  assert.equal(called, false)
  assert.equal(finished, false)
  assert.equal(events.some((e) => e.event === 'done'), false)
  assert.equal(events.some((e) => e.event === 'delta'), false)
})

test('流式输出中途停止：中止上游请求且不触发 onFinish', async () => {
  const env = makeEnv()
  let upstreamSignal: AbortSignal | null = null
  const encoder = new TextEncoder()
  globalThis.fetch = (async (_url: any, init: any) => {
    upstreamSignal = init.signal
    return new Response(new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'))
        init.signal.addEventListener('abort', () => {
          try { ctrl.error(new Error('aborted')) } catch { /* 已关闭 */ }
        })
      },
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }) as typeof fetch

  let finished = false
  const ac = new AbortController()
  const stream = streamChat(env, [{ role: 'user', content: 'hi' }], [baseModel()], {
    onFinish: () => { finished = true },
  }, ac.signal)
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let seen = ''
  await withTimeout((async () => {
    while (!seen.includes('event: delta')) {
      const { value, done } = await reader.read()
      if (done) break
      seen += decoder.decode(value)
    }
  })())

  assert.ok(upstreamSignal)
  assert.equal(finished, false)
  ac.abort()
  await withTimeout((async () => {
    while (true) {
      const { done } = await reader.read()
      if (done) break
    }
  })())
  assert.equal(finished, false)
  const sig = upstreamSignal as AbortSignal | null
  assert.equal(sig?.aborted, true)
})

test('trimMessages：保留系统提示并只取最近 N 条', () => {
  const msgs = [
    { role: 'system' as const, content: 'sys' },
    { role: 'user' as const, content: '1' },
    { role: 'assistant' as const, content: '2' },
    { role: 'user' as const, content: '3' },
  ]
  const out = trimMessages(msgs, 2)
  assert.deepEqual(out.map((m) => m.content), ['sys', '2', '3'])
})
