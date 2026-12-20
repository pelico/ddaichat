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

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}
