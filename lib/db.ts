import type { Env, ModelRow } from './types'
import { decryptSecret } from './crypto'

// 首次登录时幂等建表，无需手动跑迁移
export async function ensureSchema(env: Env): Promise<void> {
  const stmts = [
    `CREATE TABLE IF NOT EXISTS models (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL,
      api_key_enc TEXT NOT NULL DEFAULT '', model_id TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'openai', priority INTEGER NOT NULL DEFAULT 100,
      enabled INTEGER NOT NULL DEFAULT 1, max_context INTEGER NOT NULL DEFAULT 20,
      temperature REAL NOT NULL DEFAULT 0.7, supports_stream INTEGER NOT NULL DEFAULT 1,
      fail_count INTEGER NOT NULL DEFAULT 0, cooldown_until INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '新对话',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL,
      content TEXT NOT NULL, model_name TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE)`,
    `CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at)`,
    `CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS login_attempts (
      key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0,
      first_at INTEGER NOT NULL, blocked_until INTEGER NOT NULL DEFAULT 0)`,
  ]
  for (const sql of stmts) {
    await env.DB.prepare(sql).run()
  }
}

export type PublicModel = Omit<ModelRow, 'api_key_enc'> & { api_key: string }

// 读取模型并解密 key
export async function getModels(env: Env, onlyEnabled = false): Promise<PublicModel[]> {
  const sql = onlyEnabled
    ? 'SELECT * FROM models WHERE enabled = 1 ORDER BY priority ASC, created_at ASC'
    : 'SELECT * FROM models ORDER BY priority ASC, created_at ASC'
  const { results } = await env.DB.prepare(sql).all()
  const rows = (results || []) as ModelRow[]
  return Promise.all(
    rows.map(async (r) => {
      const { api_key_enc, ...rest } = r
      const api_key = await decryptSecret(api_key_enc, env.APP_SECRET)
      return { ...rest, api_key }
    })
  )
}

export async function getModel(env: Env, id: string): Promise<PublicModel | null> {
  const row = await env.DB.prepare('SELECT * FROM models WHERE id = ?').bind(id).first() as ModelRow | null
  if (!row) return null
  const { api_key_enc, ...rest } = row
  return { ...rest, api_key: await decryptSecret(api_key_enc, env.APP_SECRET) }
}
