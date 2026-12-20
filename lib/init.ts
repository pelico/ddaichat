import { ensureSchema } from './db'
import type { Env } from './types'

const SCHEMA_VERSION = '2'
let initialized = false

// 每个 Worker 隔离实例只初始化一次；表已存在时 CREATE IF NOT EXISTS 幂等
export async function ensureInit(env: Env): Promise<void> {
  if (initialized) return
  try {
    const row = await env.DB.prepare("SELECT value FROM app_meta WHERE key = 'schema_version'").first() as { value?: string } | null
    if (row && row.value === SCHEMA_VERSION) {
      initialized = true
      return
    }
  } catch {
    // 表不存在或版本较旧，继续执行幂等建表/迁移
  }
  await ensureSchema(env)
  try {
    await env.DB.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('schema_version', ?)").bind(SCHEMA_VERSION).run()
    await env.DB.prepare("INSERT OR IGNORE INTO app_meta (key, value) VALUES ('schema_ready', '1')").run()
  } catch {
    // 忽略版本标记写入失败
  }
  initialized = true
}
