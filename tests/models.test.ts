import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, makeRequest, callHandler, type TestEnv } from './helpers/app'
import { decryptSecret } from '../lib/crypto'
import { onRequestPost as createModel } from '../functions/api/models/index'
import { onRequestPut as updateModel, onRequestDelete as deleteModel } from '../functions/api/models/[id]'
import { onRequestPost as fetchList } from '../functions/api/models/fetch-list'
import { onRequestPost as testTempModel } from '../functions/api/models/test'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

async function seedModel(env: TestEnv, overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await callHandler(createModel, {
    request: makeRequest('/api/models', {
      body: {
        name: 'Saved',
        base_url: 'https://saved.example/v1',
        model_id: 'gpt-x',
        api_key: 'sk-saved-secret',
        ...overrides,
      },
    }),
    env,
  })
  assert.equal(res.status, 200)
  return (await res.json() as { id: string }).id
}

function listOk() {
  return new Response(JSON.stringify({ data: [{ id: 'gpt-x' }, { id: 'gpt-y' }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('fetch-list：改了接口地址且 Key 留空时拒绝，不会把已保存 Key 发出', async () => {
  const env = makeEnv()
  const id = await seedModel(env)
  let called = false
  globalThis.fetch = (async () => { called = true; return listOk() }) as typeof fetch

  const res = await callHandler(fetchList, {
    request: makeRequest('/api/models/fetch-list', {
      body: { base_url: 'https://evil.example/v1', api_key: '', model_id: id },
    }),
    env,
  })
  assert.equal(res.status, 400)
  assert.match((await res.json() as { error: string }).error, /重新输入 API Key/)
  assert.equal(called, false)
})

test('fetch-list：地址仅末尾斜杠不同视为未改，沿用已保存 Key', async () => {
  const env = makeEnv()
  const id = await seedModel(env)
  let calledUrl = ''
  let calledAuth = ''
  globalThis.fetch = (async (input: any, init: any) => {
    calledUrl = String(input)
    calledAuth = String(init?.headers?.Authorization || '')
    return listOk()
  }) as typeof fetch

  const res = await callHandler(fetchList, {
    request: makeRequest('/api/models/fetch-list', {
      body: { base_url: 'https://saved.example/v1/', api_key: '', model_id: id },
    }),
    env,
  })
  assert.equal(res.status, 200)
  const data = await res.json() as { ok: boolean; models: string[] }
  assert.equal(data.ok, true)
  assert.deepEqual(data.models, ['gpt-x', 'gpt-y'])
  assert.equal(calledUrl, 'https://saved.example/v1/models')
  assert.equal(calledAuth, 'Bearer sk-saved-secret')
})

test('fetch-list：改了地址并提供新 Key 时使用新地址与新 Key', async () => {
  const env = makeEnv()
  const id = await seedModel(env)
  let calledUrl = ''
  let calledAuth = ''
  globalThis.fetch = (async (input: any, init: any) => {
    calledUrl = String(input)
    calledAuth = String(init?.headers?.Authorization || '')
    return listOk()
  }) as typeof fetch

  const res = await callHandler(fetchList, {
    request: makeRequest('/api/models/fetch-list', {
      body: { base_url: 'https://other.example/v1', api_key: 'sk-new-key', model_id: id },
    }),
    env,
  })
  assert.equal(res.status, 200)
  assert.equal(calledUrl, 'https://other.example/v1/models')
  assert.equal(calledAuth, 'Bearer sk-new-key')
})

test('PUT /api/models/:id：改地址必须重新输入 Key，原配置保持不变', async () => {
  const env = makeEnv()
  const id = await seedModel(env)

  const bad = await callHandler(updateModel, {
    request: makeRequest(`/api/models/${id}`, {
      method: 'PUT',
      body: { name: 'Saved', base_url: 'https://evil.example/v1', model_id: 'gpt-x', api_key: '' },
    }),
    env,
    params: { id },
  })
  assert.equal(bad.status, 400)
  assert.match((await bad.json() as { error: string }).error, /重新输入 API Key/)
  const row = env.DB.raw.prepare('SELECT base_url, api_key_enc FROM models WHERE id = ?').get(id) as any
  assert.equal(row.base_url, 'https://saved.example/v1')
  assert.equal(await decryptSecret(row.api_key_enc, env.APP_SECRET), 'sk-saved-secret')

  const ok = await callHandler(updateModel, {
    request: makeRequest(`/api/models/${id}`, {
      method: 'PUT',
      body: { name: 'Saved', base_url: 'https://evil.example/v1', model_id: 'gpt-x', api_key: 'sk-brand-new' },
    }),
    env,
    params: { id },
  })
  assert.equal(ok.status, 200)
  const updated = env.DB.raw.prepare('SELECT base_url, api_key_enc FROM models WHERE id = ?').get(id) as any
  assert.equal(updated.base_url, 'https://evil.example/v1')
  assert.equal(await decryptSecret(updated.api_key_enc, env.APP_SECRET), 'sk-brand-new')
})

test('PUT /api/models/:id：地址未改时 Key 留空表示不修改', async () => {
  const env = makeEnv()
  const id = await seedModel(env)
  const res = await callHandler(updateModel, {
    request: makeRequest(`/api/models/${id}`, {
      method: 'PUT',
      body: { name: 'Renamed', base_url: 'https://saved.example/v1/', model_id: 'gpt-x', api_key: '' },
    }),
    env,
    params: { id },
  })
  assert.equal(res.status, 200)
  const row = env.DB.raw.prepare('SELECT name, base_url, api_key_enc FROM models WHERE id = ?').get(id) as any
  assert.equal(row.name, 'Renamed')
  assert.equal(row.base_url, 'https://saved.example/v1/')
  assert.equal(await decryptSecret(row.api_key_enc, env.APP_SECRET), 'sk-saved-secret')
})

test('POST /api/models/test：用临时配置测试且不写入数据库', async () => {
  const env = makeEnv()
  let calledUrl = ''
  let calledAuth = ''
  globalThis.fetch = (async (input: any, init: any) => {
    calledUrl = String(input)
    calledAuth = String(init?.headers?.Authorization || '')
    return new Response(JSON.stringify({ choices: [{ message: { content: '正常' } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch

  const res = await callHandler(testTempModel, {
    request: makeRequest('/api/models/test', {
      body: {
        name: 'Temp',
        protocol: 'openai',
        base_url: 'https://temp.example/v1',
        model_id: 'temp-model',
        api_key: 'sk-temp',
      },
    }),
    env,
  })
  assert.equal(res.status, 200)
  const data = await res.json() as { ok: boolean; message: string }
  assert.equal(data.ok, true)
  assert.match(data.message, /连接成功/)
  assert.equal(calledUrl, 'https://temp.example/v1/chat/completions')
  assert.equal(calledAuth, 'Bearer sk-temp')

  const count = env.DB.raw.prepare('SELECT COUNT(*) AS n FROM models').get() as { n: number }
  assert.equal(count.n, 0)
})

test('POST /api/models/test：缺少 API Key 或参数时返回 400', async () => {
  const env = makeEnv()
  const missingKey = await callHandler(testTempModel, {
    request: makeRequest('/api/models/test', {
      body: { base_url: 'https://temp.example/v1', model_id: 'm', api_key: '' },
    }),
    env,
  })
  assert.equal(missingKey.status, 400)
  const missingBase = await callHandler(testTempModel, {
    request: makeRequest('/api/models/test', {
      body: { base_url: '', model_id: 'm', api_key: 'k' },
    }),
    env,
  })
  assert.equal(missingBase.status, 400)
})

test('DELETE /api/models/:id 删除模型', async () => {
  const env = makeEnv()
  const id = await seedModel(env)
  const res = await callHandler(deleteModel, {
    request: makeRequest(`/api/models/${id}`, { method: 'DELETE' }),
    env,
    params: { id },
  })
  assert.equal(res.status, 200)
  const row = env.DB.raw.prepare('SELECT id FROM models WHERE id = ?').get(id)
  assert.equal(row, undefined)
})
