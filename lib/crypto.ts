// Web Crypto 工具：API Key 加密（AES-GCM）、会话签名（HMAC-SHA256）、密码校验

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

function fromBase64(b64: string) {
  // 兼容省略了末尾 = 填充的 base64url 片段
  const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : ''
  const binary = atob(b64 + pad)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('')
}

function hexToBytes(hex: string) {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

// 从 APP_SECRET 派生 AES-GCM 密钥（SHA-256）
async function aesKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(secret))
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

export async function encryptSecret(plaintext: string, secret: string): Promise<string> {
  if (!plaintext) return ''
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await aesKey(secret)
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, textEncoder.encode(plaintext))
  return `${toBase64(iv)}.${toBase64(new Uint8Array(ciphertext))}`
}

export async function decryptSecret(payload: string, secret: string): Promise<string> {
  if (!payload) return ''
  try {
    const [ivB64, ctB64] = payload.split('.')
    const iv = fromBase64(ivB64)
    const ct = fromBase64(ctB64)
    const key = await aesKey(secret)
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct)
    return textDecoder.decode(plain)
  } catch {
    return ''
  }
}

// 会话签名密钥与 APP_PASSWORD 绑定：修改密码后旧会话自动失效，但不影响已加密的 API Key
export async function deriveSessionSecret(appSecret: string, appPassword: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(appSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(`session:v1:${appPassword}`))
  return bytesToHex(new Uint8Array(sig))
}

// 会话 token：base64url(payload).base64url(hmac)；payload 为 JSON，含 exp 时间戳
export async function signSession(payload: object, secret: string): Promise<string> {
  const body = toBase64(textEncoder.encode(JSON.stringify(payload))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const key = await crypto.subtle.importKey('raw', textEncoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(body))
  const sigB64 = toBase64(new Uint8Array(sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${body}.${sigB64}`
}

export async function verifySession(token: string, secret: string): Promise<{ exp: number } | null> {
  try {
    const [body, sigB64] = token.split('.')
    if (!body || !sigB64) return null
    const key = await crypto.subtle.importKey('raw', textEncoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
    const sig = fromBase64(sigB64.replace(/-/g, '+').replace(/_/g, '/'))
    const ok = await crypto.subtle.verify('HMAC', key, sig, textEncoder.encode(body))
    if (!ok) return null
    const json = body.replace(/-/g, '+').replace(/_/g, '/')
    const payload = JSON.parse(textDecoder.decode(fromBase64(json)))
    if (typeof payload.exp !== 'number' || payload.exp < Date.now()) return null
    return payload
  } catch {
    return null
  }
}

// 密码校验：APP_PASSWORD 可存明文，或 sha256:<64位hex> 形式；统一转 SHA-256 后等长比较，避免长度/时序泄露
export async function checkPassword(input: string, stored: string): Promise<boolean> {
  if (!stored) return false
  const inputDigest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input))
  const candidate = bytesToHex(new Uint8Array(inputDigest))
  let expected: string
  if (stored.startsWith('sha256:')) {
    expected = stored.slice(7).toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(expected)) return false
  } else {
    const storedDigest = await crypto.subtle.digest('SHA-256', textEncoder.encode(stored))
    expected = bytesToHex(new Uint8Array(storedDigest))
  }
  let diff = 0
  for (let i = 0; i < 64; i++) diff |= candidate.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}

// 生成随机 id
export function newId(): string {
  return crypto.randomUUID()
}

// 供外部可能需要的 hex 转换
export { hexToBytes, bytesToHex }
