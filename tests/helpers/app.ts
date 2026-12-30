import type { Env } from '../../lib/types'
import { createSessionCookie } from '../../lib/auth'
import { createD1, type TestD1 } from './d1'

export type TestEnv = Env & { DB: TestD1 }

export function makeEnv(overrides: Partial<Env> = {}): TestEnv {
  return {
    DB: createD1(),
    APP_PASSWORD: 'test-password',
    APP_SECRET: 'test-app-secret',
    ...overrides,
  } as TestEnv
}

export interface RequestOptions {
  method?: string
  body?: unknown
  cookie?: string
  headers?: Record<string, string>
  signal?: AbortSignal
}

export function makeRequest(path: string, opts: RequestOptions = {}): Request {
  const headers = new Headers(opts.headers || {})
  if (opts.cookie) headers.set('Cookie', opts.cookie)
  const hasBody = opts.body !== undefined && opts.method !== 'GET' && opts.method !== 'HEAD'
  if (hasBody) headers.set('Content-Type', 'application/json')
  return new Request(`https://ddaichat.test${path}`, {
    method: opts.method || 'POST',
    headers,
    body: hasBody ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  })
}

// 生成合法会话 Cookie（形如 dd_session=...）
export async function authCookie(env: TestEnv): Promise<string> {
  const setCookie = await createSessionCookie(env)
  return setCookie.split(';')[0]
}

// 调用 Pages Function handler
export function callHandler(handler: any, opts: {
  request: Request
  env: TestEnv
  params?: Record<string, string>
}): Promise<Response> {
  return handler({
    request: opts.request,
    env: opts.env,
    params: opts.params || {},
    data: {},
    next: async () => new Response(null),
    waitUntil: () => {},
    passThroughOnException: () => {},
  })
}

interface AssistantRow {
  role: string
  content: string
  model_name: string
}

export function listMessages(env: TestEnv, conversationId: string): AssistantRow[] {
  const rows = env.DB.raw
    .prepare('SELECT role, content, model_name FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(conversationId) as unknown as AssistantRow[]
  return rows.map((r) => ({ ...r }))
}

// 解析 SSE 文本为 [{ event, data }]
export function parseSse(text: string): { event: string; data: any }[] {
  const out: { event: string; data: any }[] = []
  for (const chunk of text.split('\n\n')) {
    if (!chunk.trim()) continue
    let event = ''
    let dataLine = ''
    for (const line of chunk.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      if (line.startsWith('data:')) dataLine = line.slice(5).trim()
    }
    if (!dataLine) continue
    let data: any = dataLine
    try { data = JSON.parse(dataLine) } catch { /* 保留原始文本 */ }
    out.push({ event, data })
  }
  return out
}
