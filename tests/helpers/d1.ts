// 用 Node 内置 node:sqlite 模拟 Cloudflare D1，供单元测试直接跑真实 SQL
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export interface TestD1 {
  prepare(sql: string): any
  exec(sql: string): Promise<{ count: number; duration: number }>
  raw: DatabaseSync
}

const SCHEMA_URL = new URL('../../schema.sql', import.meta.url)

export function createD1(): TestD1 {
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync(fileURLToPath(SCHEMA_URL), 'utf8'))
  // 跳过 ensureInit 的建表流程，避免多语句/幂等逻辑干扰单测
  db.exec("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('schema_version', '2')")

  const prepare = (sql: string) => {
    let params: unknown[] = []
    const bound: any = {
      bind(...args: unknown[]) {
        params = args
        return bound
      },
      async first() {
        const row = db.prepare(sql).get(...(params as any[])) as Record<string, unknown> | undefined
        return row === undefined ? null : { ...row }
      },
      async all() {
        const rows = db.prepare(sql).all(...(params as any[])) as Record<string, unknown>[]
        return { results: rows.map((r) => ({ ...r })), success: true, meta: { changes: 0 } }
      },
      async run() {
        const info = db.prepare(sql).run(...(params as any[]))
        return { success: true, meta: { changes: Number(info.changes) } }
      },
    }
    return bound
  }

  return {
    prepare,
    async exec(sql: string) {
      db.exec(sql)
      return { count: 0, duration: 0 }
    },
    raw: db,
  }
}
