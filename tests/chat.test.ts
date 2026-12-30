import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, makeRequest, callHandler, parseSse, listMessages, type TestEnv } from './helpers/app'
import { onRequestPost as createModel } from '../functions/api/models/index'
import { onRequestPost as chat } from '../functions/api/chat'
import { onRequestPost as savePartial } from '../functions/api/messages/partial'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(encoder.encode(c))
      ctrl.close()
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

const COMPLETE_SSE = [
  'data: {"choices":[{"delta":{"content":"回答"},"finish_reason":"stop"}]}\n\n',
  'data: [DONE]\n\n',
]

async function seedModel(env: TestEnv): Promise<void> {
  const res = await callHandler(createModel, {
    request: makeRequest('/api/models', {
      body: {
        name: 'Test',
        base_url: 'https://upstream.example/v1',
        model_id: 'test-model',
        api_key: 'sk-test',
        supports_stream: true,
      },
    }),
    env,
  })
  assert.equal(res.status, 200)
}

function seedConversation(env: TestEnv, msgs: { id: string; role: 'user' | 'assistant'; content: string }[]): string {
  const cid = 'conv-1'
  const now = Date.now()
  env.DB.raw.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(cid, 'T', now, now)
  let t = 1000
  for (const m of msgs) {
    env.DB.raw.prepare(
      'INSERT INTO messages (id, conversation_id, role, content, model_name, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(m.id, cid, m.role, m.content, '', t++)
  }
  return cid
}

test('chat：新会话正常流式完成，落库用户消息与助手回答', async () => {
  const env = makeEnv()
  await seedModel(env)
  const calls: any[] = []
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) })
    return sseResponse(COMPLETE_SSE)
  }) as typeof fetch

  const res = await callHandler(chat, {
    request: makeRequest('/api/chat', {
      body: { content: 'Q1', conversation_id: '', model_id: 'auto', system: '' },
    }),
    env,
  })
  assert.equal(res.status, 200)
  const events = parseSse(await res.text())
  const session = events.find((e) => e.event === 'session')
  assert.ok(session)
  assert.ok(events.some((e) => e.event === 'done'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://upstream.example/v1/chat/completions')
  assert.deepEqual(calls[0].body.messages, [{ role: 'user', content: 'Q1' }])

  const msgs = listMessages(env, session.data.conversationId)
  assert.deepEqual(msgs.map((m) => [m.role, m.content]), [['user', 'Q1'], ['assistant', '回答']])
})

test('chat：重试旧消息被拒绝（只能重试最后一条提问）', async () => {
  const env = makeEnv()
  await seedModel(env)
  const cid = seedConversation(env, [
    { id: 'u1', role: 'user', content: '问题A' },
    { id: 'u2', role: 'user', content: '问题B' },
    { id: 'a2', role: 'assistant', content: 'B的回答' },
  ])
  let called = false
  globalThis.fetch = (async () => { called = true; return sseResponse(COMPLETE_SSE) }) as typeof fetch

  const res = await callHandler(chat, {
    request: makeRequest('/api/chat', {
      body: { content: '问题A', conversation_id: cid, retry: true, retry_user_id: 'u1', model_id: 'auto' },
    }),
    env,
  })
  assert.equal(res.status, 400)
  assert.match((await res.json() as { error: string }).error, /只能重试最后一条提问/)
  assert.equal(called, false)
  // 未新增任何消息
  assert.equal(listMessages(env, cid).length, 3)
})

test('chat：重试最后一条提问时上下文以该提问结尾，回答追加在其后', async () => {
  const env = makeEnv()
  await seedModel(env)
  const cid = seedConversation(env, [
    { id: 'u1', role: 'user', content: 'Q1' },
    { id: 'a1', role: 'assistant', content: 'A1' },
    { id: 'u2', role: 'user', content: 'Q2' },
  ])
  const calls: any[] = []
  globalThis.fetch = (async (_url: any, init: any) => {
    calls.push({ body: JSON.parse(String(init.body)) })
    return sseResponse(COMPLETE_SSE)
  }) as typeof fetch

  const res = await callHandler(chat, {
    request: makeRequest('/api/chat', {
      body: { content: 'Q2', conversation_id: cid, retry: true, retry_user_id: 'u2', model_id: 'auto' },
    }),
    env,
  })
  assert.equal(res.status, 200)
  await res.text()
  assert.equal(calls.length, 1)
  assert.deepEqual(
    calls[0].body.messages.map((m: any) => [m.role, m.content]),
    [['user', 'Q1'], ['assistant', 'A1'], ['user', 'Q2']]
  )
  const msgs = listMessages(env, cid)
  assert.deepEqual(msgs.map((m) => [m.role, m.content]), [
    ['user', 'Q1'], ['assistant', 'A1'], ['user', 'Q2'], ['assistant', '回答'],
  ])
})

test('chat：上游流无完成标记提前结束时不落库助手消息', async () => {
  const env = makeEnv()
  await seedModel(env)
  globalThis.fetch = (async () => sseResponse([
    'data: {"choices":[{"delta":{"content":"半句话"}}]}\n\n',
  ])) as typeof fetch

  const res = await callHandler(chat, {
    request: makeRequest('/api/chat', { body: { content: 'Q1', conversation_id: '', model_id: 'auto' } }),
    env,
  })
  assert.equal(res.status, 200)
  const events = parseSse(await res.text())
  const session = events.find((e) => e.event === 'session')
  assert.ok(session)
  assert.equal(events.some((e) => e.event === 'done'), false)
  const err = events.find((e) => e.event === 'error')
  assert.ok(err)
  assert.match(err.data.message, /提前结束/)

  const msgs = listMessages(env, session.data.conversationId)
  assert.deepEqual(msgs.map((m) => m.role), ['user'])
})

test('messages/partial：停止生成后保存部分回答；重复或非最后一条被拒绝', async () => {
  const env = makeEnv()
  const cid = seedConversation(env, [{ id: 'u1', role: 'user', content: 'Q1' }])

  const blank = await callHandler(savePartial, {
    request: makeRequest('/api/messages/partial', {
      body: { conversation_id: cid, user_message_id: 'u1', content: '   ' },
    }),
    env,
  })
  assert.equal(blank.status, 400)

  const notFound = await callHandler(savePartial, {
    request: makeRequest('/api/messages/partial', {
      body: { conversation_id: 'nope', user_message_id: 'u1', content: '部分内容' },
    }),
    env,
  })
  assert.equal(notFound.status, 404)

  const wrongUser = await callHandler(savePartial, {
    request: makeRequest('/api/messages/partial', {
      body: { conversation_id: cid, user_message_id: 'other', content: '部分内容' },
    }),
    env,
  })
  assert.equal(wrongUser.status, 409)

  const ok = await callHandler(savePartial, {
    request: makeRequest('/api/messages/partial', {
      body: { conversation_id: cid, user_message_id: 'u1', content: '部分内容', model_name: 'Test' },
    }),
    env,
  })
  assert.equal(ok.status, 200)
  let msgs = listMessages(env, cid)
  assert.deepEqual(msgs.map((m) => [m.role, m.content, m.model_name]), [
    ['user', 'Q1', ''],
    ['assistant', '部分内容', 'Test'],
  ])

  // 再保存一次：最后一条已是 assistant，拒绝
  const again = await callHandler(savePartial, {
    request: makeRequest('/api/messages/partial', {
      body: { conversation_id: cid, user_message_id: 'u1', content: '再存一次' },
    }),
    env,
  })
  assert.equal(again.status, 409)
  msgs = listMessages(env, cid)
  assert.equal(msgs.length, 2)
})
