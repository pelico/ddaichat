export interface Env {
  DB: any
  APP_PASSWORD: string
  APP_SECRET: string
}

export interface ModelRow {
  id: string
  name: string
  base_url: string
  api_key_enc: string
  model_id: string
  protocol: 'openai' | 'gemini'
  priority: number
  enabled: number
  max_context: number
  temperature: number
  supports_stream: number
  fail_count: number
  cooldown_until: number
  last_error: string
  created_at: number
  updated_at: number
}

// 已解密 API Key 的模型（仅在服务端使用，接口返回前需剔除 api_key）
export type PublicModel = Omit<ModelRow, 'api_key_enc'> & { api_key: string }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}
