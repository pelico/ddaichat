import { ensureSchema } from './db'
import type { Env } from './types'

let initialized = false

// 每个 Worker 隔离实例只初始化一次；表已存在时 CREATE IF NOT EXISTS 幂等
export async function ensureInit(env: Env): Promise<void> {
  if (initialized) return
  try {
    await env.DB.prepare("SELECT value FROM app_meta WHERE key = 'schema_ready'").first()
    initialized = true
    return
  } catch {
    // 表不存在，继续建表
  }
  await ensureSchema(env)
  try {
    await env.DB.prepare("INSERT OR IGNORE INTO app_meta (key, value) VALUES ('schema_ready', '1')").run()
  } catch {
    // 忽略
  }
  initialized = true
}
