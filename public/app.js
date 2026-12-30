'use strict'

const APP_VERSION = 'v2026-12-31.1 (security+)'
const $ = (id) => document.getElementById(id)
const state = {
  conversations: [],
  currentId: '',
  models: [],
  currentModel: 'auto',
  streaming: false,
  abort: null,
  serverSkew: 0, // 服务器时间 - 本机时间，用于准确显示冷却倒计时
}
let editingId = null
let editingBase = '' // 编辑对象的已保存 base_url，用于判断是否改了接口地址

// 安全绑定：单个元素缺失只警告，不中断后续绑定（避免缓存不一致时整页按钮失灵）
function on(target, evt, fn) {
  const el = typeof target === 'string' ? $(target) : target
  if (!el) { console.warn('[ddaichat] 未找到元素，跳过事件绑定：', target, evt); return null }
  el.addEventListener(evt, fn)
  return el
}

function showVersion() {
  const text = `版本 ${APP_VERSION}`
  for (const id of ['login-version', 'settings-version']) {
    const el = $(id)
    if (el) el.textContent = text
  }
  console.log('[ddaichat]', text)
}

// 获取模型列表用事件委托：脚本在加载时即使有其它异常，这个按钮仍能响应
document.addEventListener('click', (e) => {
  const t = e.target
  if (t && t.closest && t.closest('#fetch-models-btn')) handleFetchModelsClick()
})

function toast(msg) {
  const el = $('toast')
  el.textContent = msg
  el.classList.add('show')
  clearTimeout(toast._t)
  toast._t = setTimeout(() => el.classList.remove('show'), 2600)
}

async function api(path, options = {}) {
  const resp = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  })
  let data = {}
  try { data = await resp.json() } catch { /* ignore */ }
  // 会话过期：业务接口返回 401 时切回登录页
  if (resp.status === 401 && !path.startsWith('/api/auth/')) {
    $('app').classList.add('hidden')
    $('login-view').classList.remove('hidden')
  }
  return { ok: resp.ok, status: resp.status, data }
}

function escapeHtml(s) {
  const div = document.createElement('div')
  div.textContent = s
  return div.innerHTML
}

let mdHooksInstalled = false
function installMdHooks() {
  if (mdHooksInstalled || typeof DOMPurify === 'undefined') return
  mdHooksInstalled = true
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    // 禁止模型输出里的外链图片自动加载（防提示注入借图片 URL 外传对话），改为可点击链接
    if (node.tagName === 'IMG') {
      const src = node.getAttribute('src') || ''
      if (!/^data:image\//i.test(src)) {
        const a = document.createElement('a')
        a.setAttribute('href', src || '#')
        a.setAttribute('target', '_blank')
        a.setAttribute('rel', 'noopener noreferrer nofollow')
        a.textContent = `[图片] ${node.getAttribute('alt') || src.slice(0, 100)}`
        node.replaceWith(a)
      }
    }
    if (node.tagName === 'A' && node.getAttribute('target') === '_blank') {
      node.setAttribute('rel', 'noopener noreferrer nofollow')
    }
  })
}

function md(text) {
  // 任一库加载失败都退回纯文本，避免未净化 HTML 直接插入
  if (typeof marked === 'undefined' || typeof DOMPurify === 'undefined') {
    return escapeHtml(text || '').replace(/\n/g, '<br>')
  }
  installMdHooks()
  return DOMPurify.sanitize(marked.parse(text || '', { breaks: true, gfm: true }))
}

/* ---------- 模型健康状态（冷却/失败/顺序） ---------- */
function serverNow() { return Date.now() + (state.serverSkew || 0) }

function fmtCountdown(ms) {
  const total = Math.max(1, Math.ceil(ms / 1000))
  const m = Math.floor(total / 60)
  const sec = total % 60
  return m ? `${m}:${String(sec).padStart(2, '0')}` : `${sec} 秒`
}

function modelHealth(m) {
  const remain = Math.max(0, (m.cooldown_until || 0) - serverNow())
  if (!m.enabled) return { key: 'off', badge: '已禁用', remaining: 0, cooling: false }
  if (remain > 0) return { key: 'cool', badge: `冷却中 剩 ${fmtCountdown(remain)}`, remaining: remain, cooling: true }
  return { key: 'ok', badge: '可用', remaining: 0, cooling: false }
}

// Auto 模式实际调用顺序：仅统计启用的模型（含冷却中的），与后端 ORDER BY priority 一致
function autoOrderMap() {
  const map = new Map()
  let n = 0
  for (const m of state.models) if (m.enabled) map.set(m.id, ++n)
  return map
}

function autoSummary() {
  const enabled = state.models.filter((m) => m.enabled)
  const cooling = enabled.filter((m) => modelHealth(m).cooling).length
  return { enabled: enabled.length, cooling, available: enabled.length - cooling, disabled: state.models.length - enabled.length }
}

function autoLabel() {
  const s = autoSummary()
  if (!s.enabled) return 'Auto 自动（无可用模型）'
  return `Auto 自动（${s.available} 可用${s.cooling ? `，${s.cooling} 冷却` : ''}${s.disabled ? `，${s.disabled} 禁用` : ''}）`
}

function healthDetailHtml(m, h) {
  const parts = []
  if (h.cooling) {
    parts.push(`冷却至 <b>${new Date(m.cooldown_until).toLocaleTimeString()}</b>（约剩 ${fmtCountdown(h.remaining)}）`)
    if (m.fail_count) parts.push(`连续失败 <b>${m.fail_count}</b> 次`)
  } else if (m.enabled && m.fail_count > 0) {
    parts.push(`曾连续失败 <b>${m.fail_count}</b> 次；冷却已结束，下次调用自动重试`)
  }
  if (m.last_error) parts.push(`最近错误：<b>${escapeHtml(m.last_error)}</b>`)
  return parts.join(' · ')
}

// 刷新下拉框状态、底栏提示、设置页模型卡片倒计时（每秒调用；冷却到期自动恢复可用）
function refreshHealthUI() {
  const sel = $('model-select')
  const order = autoOrderMap()
  if (sel) {
    const autoOpt = sel.querySelector('option[value="auto"]')
    if (autoOpt) autoOpt.textContent = autoLabel()
    for (const opt of sel.querySelectorAll('option[data-model-id]')) {
      const m = state.models.find((x) => x.id === opt.dataset.modelId)
      if (!m) continue
      const h = modelHealth(m)
      const seq = order.get(m.id)
      const prefix = seq ? `#${seq} ` : ''
      if (h.key === 'ok') {
        opt.textContent = `${prefix}${m.name}${m.fail_count > 0 ? '（上次失败，待验证）' : ''}`
      } else {
        opt.textContent = `${prefix}${m.name}（${h.badge}）`
      }
      opt.disabled = h.key !== 'ok'
    }
    // 当前选中的模型进入冷却/被禁用 → 自动改用 Auto，避免发送时直接报错
    if (state.currentModel !== 'auto') {
      const cur = state.models.find((m) => m.id === state.currentModel)
      if (cur && modelHealth(cur).key !== 'ok') {
        toast(`模型「${cur.name}」${modelHealth(cur).badge}，已切换到 Auto`)
        state.currentModel = 'auto'
        sel.value = 'auto'
      }
    }
    const selected = sel.options[sel.selectedIndex]
    sel.title = selected ? selected.textContent : ''
  }
  const s = autoSummary()
  const status = $('status-model')
  if (status) {
    if (!state.models.length) status.textContent = '未配置模型'
    else if (!s.enabled) status.textContent = '所有模型已禁用'
    else if (!s.available) status.textContent = `全部 ${s.cooling} 个模型冷却中，请稍候`
    else status.textContent = `${s.available}/${s.enabled} 个模型可用${s.cooling ? `，${s.cooling} 个冷却中` : ''}`
  }
  for (const card of document.querySelectorAll('.model-card[data-model-id]')) {
    const m = state.models.find((x) => x.id === card.dataset.modelId)
    if (!m) continue
    const h = modelHealth(m)
    const badge = card.querySelector('[data-health-badge]')
    if (badge) {
      badge.textContent = h.badge
      badge.className = `mc-badge ${h.key === 'ok' ? 'health-ok' : h.key === 'cool' ? 'health-cool' : 'health-off'}`
    }
    const detail = card.querySelector('[data-health-detail]')
    if (detail) detail.innerHTML = healthDetailHtml(m, h)
  }
}

let healthTicker = null
function startHealthTicker() {
  if (healthTicker) return
  healthTicker = setInterval(() => {
    if (document.hidden || !state.models.length) return
    refreshHealthUI()
  }, 1000)
}

/* ---------- 登录 ---------- */
async function init() {
  bindEvents()
  showVersion()
  const { data } = await api('/api/auth/status')
  if (data.authenticated) {
    enterApp()
  } else {
    $('login-view').classList.remove('hidden')
  }
}

on('login-form', 'submit', async (e) => {
  e.preventDefault()
  const btn = $('login-btn')
  const err = $('login-error')
  err.textContent = ''
  btn.disabled = true
  btn.textContent = '进入中…'
  const res = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ password: $('login-password').value }),
  })
  btn.disabled = false
  btn.textContent = '进入'
  if (res.ok) enterApp()
  else err.textContent = res.data.error || '登录失败'
})

async function enterApp() {
  $('login-view').classList.add('hidden')
  $('app').classList.remove('hidden')
  await Promise.all([loadModels(), loadConversations()])
}

on('logout-btn', 'click', async () => {
  await api('/api/auth/logout', { method: 'POST' })
  location.reload()
})

/* ---------- 模型 ---------- */
async function loadModels() {
  const res = await api('/api/models')
  if (!res.ok) return
  state.models = res.data.models || []
  if (typeof res.data.now === 'number') state.serverSkew = res.data.now - Date.now()
  const sel = $('model-select')
  if (sel) {
    sel.innerHTML = ''
    const auto = document.createElement('option')
    auto.value = 'auto'
    sel.appendChild(auto)
    for (const m of state.models) {
      const opt = document.createElement('option')
      opt.value = m.id
      opt.dataset.modelId = m.id
      sel.appendChild(opt)
    }
    const cur = state.models.find((m) => m.id === state.currentModel)
    if (!cur || modelHealth(cur).key !== 'ok') {
      if (cur && modelHealth(cur).cooling) toast(`模型「${cur.name}」${modelHealth(cur).badge}，已切换到 Auto`)
      state.currentModel = 'auto'
    }
    sel.value = state.currentModel
  }
  startHealthTicker()
  refreshHealthUI()
  if (sel) {
    const selected = sel.options[sel.selectedIndex]
    sel.title = selected ? selected.textContent : ''
  }
}

on('model-select', 'change', (e) => {
  state.currentModel = e.target.value
  const selected = e.target.options[e.target.selectedIndex]
  e.target.title = selected ? selected.textContent : ''
})

/* ---------- 会话 ---------- */
async function loadConversations() {
  const res = await api('/api/conversations')
  if (!res.ok) return
  state.conversations = res.data.conversations || []
  renderConversations()
}

function renderConversations() {
  const list = $('conv-list')
  list.innerHTML = ''
  if (!state.conversations.length) {
    list.innerHTML = '<div class="conv-empty">还没有对话，点击上方 + 新建</div>'
    return
  }
  for (const c of state.conversations) {
    const item = document.createElement('div')
    item.className = 'conv-item' + (c.id === state.currentId ? ' active' : '')
    item.innerHTML = `
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" style="flex-shrink:0;opacity:.7"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
      <span class="conv-title">${escapeHtml(c.title)}</span>
      <button class="conv-del" title="删除">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>
      </button>`
    item.querySelector('.conv-title').onclick = () => openConversation(c.id)
    item.querySelector('.conv-del').onclick = async (e) => {
      e.stopPropagation()
      if (!confirm('确定删除这个对话？')) return
      await api(`/api/conversations/${c.id}`, { method: 'DELETE' })
      if (state.currentId === c.id) newChat()
      await loadConversations()
    }
    list.appendChild(item)
  }
}

on('new-chat-btn', 'click', () => newChat())
function newChat() {
  if (state.streaming) { toast('请先等待当前回复完成'); return }
  state.currentId = ''
  $('messages').innerHTML = `
    <div class="empty-state" id="empty-state">
      <div class="empty-logo"><svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M12 3a4 4 0 0 1 4 4v1a4 4 0 0 1-2 3.46A4 4 0 0 1 16 18v.5a3.5 3.5 0 0 1-3.5 3.5h-1A3.5 3.5 0 0 1 8 18.5V18a4 4 0 0 1 2-3.46A4 4 0 0 1 8 11.5V11a4 4 0 0 1 4-4h.5"/></svg></div>
      <h2>有什么可以帮你？</h2>
      <p>输入消息开始对话，Auto 模式会自动选择可用模型</p>
    </div>`
  $('head-title').textContent = '新对话'
  renderConversations()
  closeSidebar()
  $('composer').focus()
}

async function openConversation(id) {
  if (state.streaming) { toast('请先等待当前回复完成'); return }
  const res = await api(`/api/conversations/${id}`)
  if (!res.ok) { toast('加载失败'); return }
  state.currentId = id
  $('head-title').textContent = res.data.conversation.title
  renderMessages(res.data.messages || [])
  renderConversations()
  closeSidebar()
}

function renderMessages(messages) {
  const box = $('messages')
  box.innerHTML = ''
  for (const m of messages) appendMessage(m.role, m.content, m.model_name, false)
  scrollBottom(true)
}

function appendMessage(role, content, modelName = '', animate = false) {
  const empty = $('empty-state')
  if (empty) empty.remove()
  const box = $('messages')
  const div = document.createElement('div')
  div.className = `msg ${role}`
  const avatar = role === 'user' ? '我' : 'AI'
  div.innerHTML = `
    <div class="msg-avatar">${avatar}</div>
    <div class="msg-body">
      <div class="msg-name">${role === 'user' ? '你' : '助手'}${modelName ? ` <span class="msg-model">· ${escapeHtml(modelName)}</span>` : ''}</div>
      <div class="msg-content"></div>
    </div>`
  const contentEl = div.querySelector('.msg-content')
  contentEl.innerHTML = md(content)
  if (role === 'assistant' && animate) contentEl.classList.add('cursor-blink')
  box.appendChild(div)
  scrollBottom(true)
  return contentEl
}

// 是否停留在底部（允许少量误差；上滑查看历史时返回 false）
function isNearBottom() {
  const box = $('messages')
  if (!box) return true
  return box.scrollHeight - box.scrollTop - box.clientHeight <= 48
}

// 仅当用户本就在底部时才跟随新内容，避免上滑查看历史时被拽回
function scrollBottom(force = false) {
  const box = $('messages')
  if (!box) return
  if (!force && !isNearBottom()) return
  box.scrollTop = box.scrollHeight
  updateJumpBtn()
}

// 「回到底部」悬浮按钮：不在底部时显示，点击平滑滚到底
function updateJumpBtn() {
  const box = $('messages')
  const btn = $('jump-bottom')
  if (!box || !btn) return
  btn.classList.toggle('show', !isNearBottom())
}

function jumpToBottom() {
  const box = $('messages')
  if (!box) return
  box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' })
}

/* ---------- 发送 ---------- */
const composer = $('composer')
on(composer, 'input', () => {
  composer.style.height = 'auto'
  composer.style.height = Math.min(composer.scrollHeight, 160) + 'px'
})
on(composer, 'keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    send()
  }
})
on('send-btn', 'click', () => send())
on('stop-btn', 'click', () => {
  if (state.abort) state.abort.abort()
})
// 失败消息的「重试」按钮：事件委托，复用原用户消息与原消息气泡
on('messages', 'click', (e) => {
  const btn = e.target && e.target.closest && e.target.closest('.retry-btn')
  if (!btn || !btn._retry || state.streaming) return
  const msgEl = btn.closest('.msg.assistant')
  if (!msgEl) return
  send({ retry: btn._retry, retryEl: msgEl })
})
// 滚动监听：用户离开底部时浮出「回到底部」按钮，回到顶部（底部）自动隐藏
on('messages', 'scroll', updateJumpBtn)
on('jump-bottom', 'click', jumpToBottom)

async function send(opts = {}) {
  if (state.streaming) return
  const retry = opts.retry || null
  const content = retry ? retry.content : composer.value.trim()
  if (!content) return
  if (!state.models.some((m) => m.enabled)) { toast('请先在设置里添加并启用模型'); return }

  if (!retry) {
    composer.value = ''
    composer.style.height = 'auto'
    // 后端只允许重试最后一条提问：发新消息前清掉旧气泡上的重试按钮
    document.querySelectorAll('#messages .retry-btn').forEach((b) => b.remove())
  }
  state.streaming = true
  $('send-btn').disabled = true
  $('send-btn').classList.add('hidden')
  $('stop-btn').classList.remove('hidden')

  let contentEl, nameEl
  if (opts.retryEl) {
    // 在同一条失败气泡内重试，避免出现重复的错误/回复气泡
    contentEl = opts.retryEl.querySelector('.msg-content')
    nameEl = opts.retryEl.querySelector('.msg-name')
    contentEl.innerHTML = ''
    contentEl.classList.add('cursor-blink')
    nameEl.innerHTML = '助手'
  } else {
    appendMessage('user', content)
    contentEl = appendMessage('assistant', '', '', true)
    nameEl = contentEl.parentElement.querySelector('.msg-name')
  }
  const session = {
    conversationId: retry ? retry.conversationId : state.currentId,
    userMessageId: retry ? retry.userMessageId : '',
  }
  const retryInfo = () => ({ conversationId: session.conversationId, userMessageId: session.userMessageId, content })
  const renderRetry = () => {
    if (!session.userMessageId) return ''
    return '<div class="msg-actions"><button type="button" class="retry-btn">↻ 重试</button></div>'
  }
  const attachRetry = () => {
    const btn = contentEl.querySelector('.retry-btn')
    if (btn) btn._retry = retryInfo()
  }
  let full = ''
  let gotMeta = false
  let gotError = false
  let metaModel = ''
  const skippedModels = []

  // 流式输出节流：合并高频 delta，最多每 80ms 重渲染一次 Markdown
  let renderTimer = null
  let lastRender = 0
  const RENDER_INTERVAL = 80
  const scheduleRender = () => {
    if (renderTimer) return
    renderTimer = setTimeout(() => {
      renderTimer = null
      lastRender = Date.now()
      contentEl.innerHTML = md(full)
      scrollBottom()
    }, Math.max(0, RENDER_INTERVAL - (Date.now() - lastRender)))
  }

  // 等待 / 退避状态面板：尝试顺序、当前模型、已等待秒数、跳过原因与每次失败记录
  let planInfo = null
  let attemptInfo = null
  let switchInfo = null
  const failedReasons = []
  const requestStart = Date.now()
  let waitTicker = null
  const stopWaitTicker = () => {
    if (waitTicker) { clearInterval(waitTicker); waitTicker = null }
  }
  const renderWait = () => {
    if (full || gotError) return
    const now = Date.now()
    const totalWait = Math.max(0, Math.round((now - requestStart) / 1000))
    const rows = []
    if (switchInfo) {
      const reason = switchInfo.reason ? `（${escapeHtml(String(switchInfo.reason).slice(0, 60))}）` : ''
      const nextText = switchInfo.next
        ? ` → 切到「${escapeHtml(switchInfo.next)}」…`
        : '，已无候选'
      rows.push(`<div class="wait-head wait-switch">「${escapeHtml(switchInfo.failed || '')}」失败${reason}${nextText}<span class="wait-timer"> · 已等 ${totalWait} 秒</span></div>`)
    } else if (attemptInfo) {
      const multi = planInfo && Array.isArray(planInfo.candidates) && planInfo.candidates.length > 1
      const pos = multi ? `第 ${attemptInfo.index}/${attemptInfo.total} 个 · ` : ''
      const cur = Math.max(0, Math.round((now - attemptInfo.startedAt) / 1000))
      rows.push(`<div class="wait-head">等待「${escapeHtml(attemptInfo.model)}」响应 · ${pos}已等 ${totalWait} 秒<span class="wait-sub">（本模型 ${cur} 秒）</span></div>`)
    } else {
      rows.push(`<div class="wait-head">准备请求…<span class="wait-timer">已等 ${totalWait} 秒</span></div>`)
    }
    if (planInfo && Array.isArray(planInfo.candidates) && planInfo.candidates.length) {
      const curId = attemptInfo && !switchInfo ? attemptInfo.modelId : ''
      const queue = planInfo.candidates.map((c, i) => {
        if (failedReasons[i] !== undefined) {
          const why = String(failedReasons[i]).replace(/（失败）/g, '').slice(0, 40)
          return `<span class="wait-failed" title="${escapeHtml(failedReasons[i])}">${escapeHtml(c.name)}（${escapeHtml(why)}）</span>`
        }
        if (curId && c.id === curId) return `<b class="wait-cur">${escapeHtml(c.name)}</b>`
        return escapeHtml(c.name)
      }).join(' <span class="wait-arrow">→</span> ')
      rows.push(`<div class="wait-queue">顺序：${queue}</div>`)
    }
    if (planInfo && Array.isArray(planInfo.skipped) && planInfo.skipped.length) {
      const skipped = planInfo.skipped.map((sk) =>
        `${escapeHtml(sk.name)}（${sk.reason === 'cooling' ? `冷却剩 ${fmtCountdown(sk.remainingMs || 0)}` : '已禁用'}）`
      ).join('、')
      rows.push(`<div class="wait-skipped">跳过：${skipped}</div>`)
    }
    contentEl.innerHTML = `<div class="wait-box">${rows.join('')}</div>`
    scrollBottom()
  }
  renderWait()
  waitTicker = setInterval(renderWait, 1000)

  const controller = new AbortController()
  state.abort = controller

  try {
    const resp = await fetch('/api/chat', {
      method: 'POST',
      credentials: 'same-origin',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content,
        conversation_id: retry ? retry.conversationId : state.currentId,
        retry: !!retry,
        retry_user_id: retry ? retry.userMessageId : '',
        model_id: state.currentModel,
        system: localStorage.getItem('dd_system') || '',
      }),
    })
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}))
      throw new Error(data.error || `请求失败 (${resp.status})`)
    }
    const reader = resp.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const chunk = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        let event = '', dataLine = ''
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim()
          if (line.startsWith('data:')) dataLine = line.slice(5).trim()
        }
        if (!dataLine) continue
        let data
        try { data = JSON.parse(dataLine) } catch { continue }
        if (event === 'session') {
          if (data.conversationId) state.currentId = data.conversationId
          session.conversationId = data.conversationId || session.conversationId
          session.userMessageId = data.userMessageId || ''
        } else if (event === 'plan') {
          planInfo = data
          renderWait()
        } else if (event === 'attempt') {
          attemptInfo = {
            model: data.model || '',
            modelId: data.modelId || '',
            index: data.index || 1,
            total: data.total || 1,
            startedAt: Date.now(),
          }
          switchInfo = null
          renderWait()
        } else if (event === 'meta') {
          gotMeta = true
          metaModel = data.model || ''
          stopWaitTicker()
          if (data.conversationId) {
            state.currentId = data.conversationId
            session.conversationId = data.conversationId
          }
          const skipped = skippedModels.length
            ? ` <span class="msg-model-switch">（已自动跳过 ${escapeHtml(skippedModels.join('、'))}）</span>`
            : ''
          nameEl.innerHTML = `助手 <span class="msg-model">· ${escapeHtml(data.model)}</span>${skipped}`
        } else if (event === 'retry') {
          // 候选模型失败、即将切换：记录失败原因并更新等待面板
          if (data.failed) skippedModels.push(data.failed)
          switchInfo = {
            failed: data.failed || '',
            failedId: data.failedId || '',
            reason: data.reason || '',
            next: data.next || '',
          }
          if (planInfo && Array.isArray(planInfo.candidates)) {
            const at = planInfo.candidates.findIndex((c) => c.id === data.failedId || c.name === data.failed)
            if (at >= 0) failedReasons[at] = String(data.reason || '调用失败').slice(0, 120)
          }
          if (!full && !gotError) renderWait()
        } else if (event === 'delta') {
          if (!full) {
            stopWaitTicker()
            contentEl.innerHTML = '' // 清掉等待/切换提示，开始输出正文
          }
          full += data.text || ''
          contentEl.classList.add('cursor-blink')
          scheduleRender()
        } else if (event === 'done') {
          if (!metaModel) metaModel = data.model || ''
          if (!gotMeta) nameEl.innerHTML = `助手 <span class="msg-model">· ${escapeHtml(data.model)}</span>`
        } else if (event === 'error') {
          gotError = true
          stopWaitTicker()
          if (renderTimer) { clearTimeout(renderTimer); renderTimer = null }
          contentEl.classList.remove('cursor-blink')
          const errMsg = escapeHtml(data.message || '出错了')
          // 已输出部分内容时保留原文、错误追加在末尾；否则只显示错误原因
          contentEl.innerHTML = full
            ? md(full) + `<div class="msg-error">${errMsg}</div>` + renderRetry()
            : `<span style="color:var(--danger)">${errMsg}</span>` + renderRetry()
          attachRetry()
          toast(data.message || '调用失败')
        }
      }
    }
    // 收尾：补上尚未渲染的节流内容
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null }
    contentEl.classList.remove('cursor-blink')
    if (!gotError) {
      contentEl.innerHTML = full
        ? md(full)
        : '<span style="color:var(--text-dim)">（无回复内容）</span>'
    }
  } catch (e) {
    stopWaitTicker()
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null }
    contentEl.classList.remove('cursor-blink')
    if (e.name === 'AbortError') {
      // 用户点击停止：保留已生成的部分内容
      contentEl.innerHTML = full
        ? md(full) + '<div class="msg-stopped">已停止生成</div>'
        : '<span style="color:var(--text-dim)">（已停止生成）</span>'
      toast('已停止生成')
      // 把已输出的部分内容落库，刷新后不丢失
      if (full && session.conversationId && session.userMessageId) {
        try {
          const saved = await api('/api/messages/partial', {
            method: 'POST',
            body: JSON.stringify({
              conversation_id: session.conversationId,
              user_message_id: session.userMessageId,
              content: full,
              model_name: metaModel,
            }),
          })
          if (saved.ok && metaModel) {
            const nm = contentEl.parentElement && contentEl.parentElement.querySelector('.msg-name')
            if (nm) nm.innerHTML = `助手 <span class="msg-model">· ${escapeHtml(metaModel)}</span>`
          }
        } catch { /* 部分内容保存失败不影响界面 */ }
      }
    } else {
      // 网络中断/请求失败：保留已显示的部分内容，错误信息追加在末尾
      contentEl.innerHTML = full
        ? md(full) + `<div class="msg-error">${escapeHtml(e.message)}</div>` + renderRetry()
        : `<span style="color:var(--danger)">${escapeHtml(e.message)}</span>` + renderRetry()
      attachRetry()
      toast(e.message)
    }
  } finally {
    stopWaitTicker()
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null }
    state.streaming = false
    state.abort = null
    $('send-btn').disabled = false
    $('send-btn').classList.remove('hidden')
    $('stop-btn').classList.add('hidden')
    // 刷新模型健康状态（失败/冷却/切换后的可用性）
    await loadModels()
    // conversation_id 已由 meta 事件回填，无需再猜测最新会话
    await loadConversations()
    renderConversations()
  }
}

/* ---------- 侧栏（手机） ---------- */
function openSidebar() { $('sidebar').classList.add('open'); $('sidebar-overlay').classList.add('show') }
function closeSidebar() { $('sidebar').classList.remove('open'); $('sidebar-overlay').classList.remove('show') }
on('menu-btn', 'click', openSidebar)
on('sidebar-overlay', 'click', closeSidebar)

/* ---------- 设置 ---------- */
on('settings-btn', 'click', () => {
  $('app').querySelector('.chat-main').classList.add('hidden')
  $('settings-view').classList.remove('hidden')
  closeSidebar()
  renderModelCards()
  $('system-prompt').value = localStorage.getItem('dd_system') || ''
})
on('settings-back', 'click', () => {
  $('settings-view').classList.add('hidden')
  $('app').querySelector('.chat-main').classList.remove('hidden')
  loadModels()
})

function renderModelCards() {
  const box = $('model-cards')
  box.innerHTML = ''
  if (!state.models.length) {
    box.innerHTML = '<div class="conv-empty">还没有配置模型，点击右上角添加</div>'
    return
  }
  const order = autoOrderMap()
  for (const m of state.models) {
    const h = modelHealth(m)
    const seq = order.get(m.id)
    const badgeClass = h.key === 'ok' ? 'health-ok' : h.key === 'cool' ? 'health-cool' : 'health-off'
    const card = document.createElement('div')
    card.className = 'model-card' + (m.enabled ? '' : ' off')
    card.dataset.modelId = m.id
    card.innerHTML = `
      <div class="model-card-top">
        <span class="mc-badge mc-order" title="Auto 模式按此顺序尝试">${seq ? `第 ${seq} 顺位` : '不参与 Auto'}</span>
        <span class="mc-name">${escapeHtml(m.name)}</span>
        <span class="mc-badge ${badgeClass}" data-health-badge>${h.badge}</span>
        <span class="mc-badge">优先级 ${m.priority}</span>
        <div class="mc-actions">
          <button class="icon-btn edit" title="编辑"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/></svg></button>
          <button class="icon-btn del" title="删除"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg></button>
        </div>
      </div>
      <div class="model-card-grid">
        <div>协议 <b>${m.protocol === 'gemini' ? 'Gemini 原生' : 'OpenAI 兼容'}</b></div>
        <div>模型 ID <b>${escapeHtml(m.model_id)}</b></div>
        <div>上下文 <b>${m.max_context} 条</b></div>
        <div>流式 <b>${m.supports_stream ? '是' : '否'}</b></div>
        <div>接口 <b>${escapeHtml(m.base_url)}</b></div>
      </div>
      <div class="model-health" data-health-detail>${healthDetailHtml(m, h)}</div>`
    card.querySelector('.edit').onclick = () => openModal(m)
    card.querySelector('.del').onclick = async () => {
      if (!confirm(`确定删除模型「${m.name}」？`)) return
      const res = await api(`/api/models/${m.id}`, { method: 'DELETE' })
      if (res.ok) { toast('已删除'); await loadModels(); renderModelCards() }
    }
    box.appendChild(card)
  }
  refreshHealthUI()
}

on('save-system-btn', 'click', () => {
  localStorage.setItem('dd_system', $('system-prompt').value.trim())
  toast('系统提示词已保存到本机')
})

/* ---------- 模型弹窗 ---------- */
on('add-model-btn', 'click', () => openModal(null))
on('modal-close', 'click', closeModal)
// 点击弹窗外遮罩不关闭，避免误触丢失正在填写的内容（只通过右上角 × 关闭）

function normalizeBaseUrl(url) { return String(url || '').trim().replace(/\/+$/, '') }
function baseChanged() {
  return !!editingId && normalizeBaseUrl($('f-base').value) !== normalizeBaseUrl(editingBase)
}

function openModal(model) {
  editingId = model ? model.id : null
  editingBase = model ? model.base_url || '' : ''
  $('modal-title').textContent = model ? '编辑模型' : '添加模型'
  $('f-name').value = model?.name || ''
  $('f-protocol').value = model?.protocol || 'openai'
  $('f-base').value = model?.base_url || ''
  $('f-modelid').value = model?.model_id || ''
  $('f-key').value = ''
  $('f-key').placeholder = model ? '留空表示不修改' : 'API Key'
  // 重置模型列表选择区
  $('f-modellist').innerHTML = ''
  $('f-modellist-wrap').classList.add('hidden')
  updateModelListCount()
  // 编辑模式为单选替换，添加模式才支持多选批量添加
  $('modellist-title').textContent = model
    ? '从列表选择（编辑模式：单选替换模型 ID）'
    : '从列表选择（可多选，保存后批量添加）'
  $('modellist-actions').classList.toggle('hidden', !!model)
  $('fetch-hint').textContent = model ? '编辑时可直接拉取，Key 留空用已保存的（改地址需重填 Key）' : '填好接口地址和 Key 后点击拉取'
  $('fetch-hint').className = 'fetch-hint'
  $('f-priority').value = model?.priority ?? 100
  $('f-context').value = model?.max_context ?? 20
  $('f-enabled').checked = model ? !!model.enabled : true
  $('f-stream').checked = model ? !!model.supports_stream : true
  $('modal-msg').textContent = ''
  $('modal-msg').className = 'modal-msg'
  $('model-modal').classList.remove('hidden')
}

function closeModal() { $('model-modal').classList.add('hidden') }

on(document.querySelector('[data-preset="gemini"]'), 'click', () => {
  $('f-protocol').value = 'openai'
  $('f-base').value = 'https://generativelanguage.googleapis.com/v1beta/openai/'
  $('f-modelid').value = 'gemini-2.5-flash'
  $('modal-msg').textContent = '已填入 Google AI Studio 兼容配置，填入 API Key 即可'
  $('modal-msg').className = 'modal-msg ok'
})

// 拉取上游模型列表（由页面顶部的事件委托调用）
async function handleFetchModelsClick() {
  const btn = $('fetch-models-btn')
  const hint = $('fetch-hint')
  if (!btn || !hint) return
  if (btn.disabled) return // 正在拉取，防重复点击
  const base = $('f-base').value.trim()
  const key = $('f-key').value.trim()
  if (!base) {
    hint.textContent = '请先填写接口地址'
    hint.className = 'fetch-hint err'
    return
  }
  if (!key && editingId && baseChanged()) {
    hint.textContent = '修改了接口地址，请重新输入 API Key'
    hint.className = 'fetch-hint err'
    return
  }
  if (!key && !editingId) {
    hint.textContent = '请先填写 API Key'
    hint.className = 'fetch-hint err'
    return
  }
  btn.disabled = true
  btn.textContent = '拉取中…'
  const started = Date.now()
  const renderWaiting = () => {
    const sec = Math.round((Date.now() - started) / 1000)
    hint.textContent = `正在连接上游并拉取模型列表… 已等待 ${sec} 秒`
    hint.className = 'fetch-hint'
  }
  renderWaiting()
  const ticker = setInterval(renderWaiting, 500)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 60_000)
  try {
    const res = await api('/api/models/fetch-list', {
      method: 'POST',
      signal: controller.signal,
      body: JSON.stringify({
        base_url: base,
        protocol: $('f-protocol').value,
        api_key: key,
        model_id: editingId || '',
        model_hint: $('f-modelid').value.trim(),
      }),
    })
    if (!res.ok || !res.data.ok) {
      hint.textContent = '拉取失败：' + (res.data.message || res.data.error || `HTTP ${res.status}`)
      hint.className = 'fetch-hint err'
      return
    }
    const list = res.data.models || []
    const box = $('f-modellist')
    box.innerHTML = ''
    for (const m of list) {
      const label = document.createElement('label')
      label.className = 'model-opt'
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.value = m
      cb.checked = false
      cb.addEventListener('change', () => {
        // 编辑模式只允许选一个（单选语义），并自动填入模型 ID
        if (editingId && cb.checked) {
          box.querySelectorAll('input[type=checkbox]').forEach((o) => { if (o !== cb) o.checked = false })
          $('f-modelid').value = m
          if (!$('f-name').value.trim()) $('f-name').value = m
        }
        updateModelListCount()
      })
      const span = document.createElement('span')
      span.textContent = m
      label.appendChild(cb)
      label.appendChild(span)
      box.appendChild(label)
    }
    $('f-modellist-wrap').classList.remove('hidden')
    updateModelListCount()
    hint.textContent = `✓ ${res.data.message}，可勾选多个一次性添加`
    hint.className = 'fetch-hint ok'
  } catch (e) {
    const aborted = e && e.name === 'AbortError'
    hint.textContent = aborted
      ? '拉取失败：请求超时（60 秒），请检查网络或接口地址后重试'
      : '拉取失败：' + ((e && e.message) || String(e))
    hint.className = 'fetch-hint err'
  } finally {
    clearInterval(ticker)
    clearTimeout(timeout)
    btn.disabled = false
    btn.textContent = '获取模型列表'
  }
}

// 模型列表：勾选计数 + 全选/清空
function selectedModelIds() {
  return Array.from($('f-modellist').querySelectorAll('input[type=checkbox]:checked')).map((el) => el.value)
}
function updateModelListCount() {
  const n = selectedModelIds().length
  $('modellist-count').textContent = n ? `已选 ${n} 个` : '已选 0 个'
  $('modellist-count').className = 'modellist-count' + (n ? ' active' : '')
}
on('modellist-all', 'click', () => {
  const boxes = $('f-modellist').querySelectorAll('input[type=checkbox]')
  // 编辑模式只允许一个：全选退化为只选第一个
  if (editingId && boxes.length) {
    boxes.forEach((b, i) => { b.checked = i === 0 })
  } else {
    boxes.forEach((b) => { b.checked = true })
  }
  updateModelListCount()
})
on('modellist-none', 'click', () => {
  $('f-modellist').querySelectorAll('input[type=checkbox]').forEach((b) => { b.checked = false })
  updateModelListCount()
})

function collectForm() {
  return {
    name: $('f-name').value.trim(),
    protocol: $('f-protocol').value,
    base_url: $('f-base').value.trim(),
    model_id: $('f-modelid').value.trim(),
    api_key: $('f-key').value.trim(),
    priority: Number($('f-priority').value) || 100,
    max_context: Number($('f-context').value) || 20,
    enabled: $('f-enabled').checked,
    supports_stream: $('f-stream').checked,
  }
}

on('modal-save', 'click', async () => {
  const data = collectForm()
  const checked = selectedModelIds()

  // 新增模式 + 勾选了模型 → 批量添加（用列表里的模型 ID，优先级从输入值起递增）
  if (!editingId && checked.length) {
    if (!data.base_url) {
      $('modal-msg').textContent = '请填写接口地址'
      $('modal-msg').className = 'modal-msg err'
      return
    }
    if (!data.api_key) {
      $('modal-msg').textContent = '请填写 API Key'
      $('modal-msg').className = 'modal-msg err'
      return
    }
    const batchBody = {
      model_ids: checked,
      base_url: data.base_url,
      protocol: data.protocol,
      api_key: data.api_key,
      name_prefix: data.name, // 显示名称作为前缀，实际名称 = 前缀 · 模型ID
      priority: data.priority,
      max_context: data.max_context,
      enabled: data.enabled,
      supports_stream: data.supports_stream,
    }
    const res = await api('/api/models/batch', { method: 'POST', body: JSON.stringify(batchBody) })
    if (res.ok) {
      toast(`已添加 ${res.data.count} 个模型`)
      closeModal()
      await loadModels()
      renderModelCards()
    } else {
      $('modal-msg').textContent = res.data.error || '批量添加失败'
      $('modal-msg').className = 'modal-msg err'
    }
    return
  }

  // 原有单条逻辑（编辑，或未勾选列表时手动填写）
  if (!data.name || !data.base_url || !data.model_id) {
    $('modal-msg').textContent = '名称、接口地址、模型 ID 必填'
    $('modal-msg').className = 'modal-msg err'
    return
  }
  if (!editingId && !data.api_key) {
    $('modal-msg').textContent = '请填写 API Key'
    $('modal-msg').className = 'modal-msg err'
    return
  }
  const res = editingId
    ? await api(`/api/models/${editingId}`, { method: 'PUT', body: JSON.stringify(data) })
    : await api('/api/models', { method: 'POST', body: JSON.stringify(data) })
  if (res.ok) {
    toast('保存成功')
    closeModal()
    await loadModels()
    renderModelCards()
  } else {
    $('modal-msg').textContent = res.data.error || '保存失败'
    $('modal-msg').className = 'modal-msg err'
  }
})

on('modal-test', 'click', async () => {
  const msg = $('modal-msg')
  const data = collectForm()
  if (!data.base_url || !data.model_id) {
    msg.textContent = '请先填写接口地址和模型 ID'
    msg.className = 'modal-msg err'
    return
  }
  // 不落库：填了 Key 用表单配置直接测试；编辑模式且地址未改、Key 留空时用已保存的配置测试
  const useSavedKey = !!editingId && !data.api_key && !baseChanged()
  if (!useSavedKey && !data.api_key) {
    msg.textContent = editingId ? '修改了接口地址，请重新输入 API Key' : '请填写 API Key'
    msg.className = 'modal-msg err'
    return
  }
  msg.textContent = '测试中…'
  msg.className = 'modal-msg'
  const res = useSavedKey
    ? await api(`/api/models/${editingId}/test`, { method: 'POST' })
    : await api('/api/models/test', {
        method: 'POST',
        body: JSON.stringify({
          name: data.name,
          protocol: data.protocol,
          base_url: data.base_url,
          model_id: data.model_id,
          api_key: data.api_key,
          supports_stream: data.supports_stream,
          max_context: data.max_context,
        }),
      })
  const ok = res.ok && !!res.data.ok
  msg.textContent = ok
    ? `✓ ${res.data.message}`
    : `✗ ${res.data.message || res.data.error || '测试失败'}`
  msg.className = 'modal-msg ' + (ok ? 'ok' : 'err')
})

function bindEvents() { /* 事件在绑定时已注册，此函数保留扩展位 */ }

init()
