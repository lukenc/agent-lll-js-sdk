/**
 * HTTP 传输：Streamable HTTP（/mcp）、旧版 HTTP+SSE（/sse + /messages）、URL 征询的授权页
 * （/connect/calendar）、管理端点（/admin/expire-sessions、/healthz），以及可选的 OAuth 鉴权。
 *
 * Streamable HTTP 要点（协议 2025-11-25）：
 *   - POST 一条消息：通知/响应回 202；请求按需回 application/json 或 text/event-stream。
 *     tools/call、tasks/result 以及带 progressToken 的请求走 SSE —— 相关的通知、
 *     服务器→客户端请求先在流上发出，最后是响应，然后关流。
 *   - 每个 SSE 事件带会话内唯一的 id，格式 `<流标识>_<序号>`（流标识 g=独立 GET 流，
 *     pN=第 N 条 POST 流），GET + Last-Event-ID 只回放**同一条流**里之后的事件并接着续上。
 *   - 轮询模式（ssePolling）：POST 的 SSE 流发完带 id 与 retry 的首个空事件就断开，
 *     其余消息（含最终响应）等客户端用 GET + Last-Event-ID 来取。
 */
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { createStore } from './data.js'
import { createWorkspaceProtocol } from './protocol.js'
import { WRITE_TOOLS } from './tools.js'
import {
  AbortedError, ErrorCode, SUPPORTED_PROTOCOL_VERSIONS, classify,
} from './jsonrpc.js'

const MAX_BODY_BYTES = 4 * 1024 * 1024
const KEEPALIVE_MS = 15_000
const SESSION_IDLE_MS = 30 * 60_000
const SWEEP_INTERVAL_MS = 60_000
const MAX_EVENTS_PER_STREAM = 500
const MAX_STANDALONE_BUFFER = 100
const DONE_STREAM_TTL_MS = 5 * 60_000
const MAX_DONE_STREAMS = 50
const POLL_RETRY_MS = 500
const CONNECT_TTL_MS = 10 * 60_000

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
}

// ==================== 小工具 ====================

function isLoopbackHostname(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '')
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h)
}

function isLoopbackAddress(addr = '') {
  return addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.')
}

function isJsonContentType(value) {
  return typeof value === 'string' && value.split(';')[0].trim().toLowerCase() === 'application/json'
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', chunk => {
      if (tooLarge) return
      size += chunk.length
      if (size > limit) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(tooLarge ? { tooLarge } : { text: Buffer.concat(chunks).toString('utf8') }))
    req.on('error', reject)
  })
}

function sendJson(res, status, body, headers = {}) {
  if (res.headersSent) return res.end()
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers })
  res.end(JSON.stringify(body))
}

/** HTTP 层的错误：body 是不带 id 的 JSON-RPC 错误响应。 */
function sendRpcError(res, status, code, message, headers) {
  sendJson(res, status, { jsonrpc: '2.0', error: { code, message } }, headers)
}

function writeEvent(res, id, message) {
  res.write(`id: ${id}\nevent: message\ndata: ${JSON.stringify(message)}\n\n`)
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

function needsStream(msg) {
  return msg.method === 'tools/call' || msg.method === 'tasks/result' || msg.params?._meta?.progressToken !== undefined
}

function requiredScopes(messages) {
  const write = messages.some(m => m?.method === 'tools/call' && WRITE_TOOLS.has(m.params?.name))
  return write ? ['notes:read', 'notes:write'] : ['notes:read']
}

// ==================== SSE 流 ====================

class SseStream {
  constructor(key, kind) {
    this.key = key
    this.kind = kind // 'post' | 'standalone'
    this.events = [] // { seq, id, message }，message 为 null 的是首个空事件
    this.conn = null
    this.done = false
    this.doneAt = 0
    this.pending = new Set()
    this.deliveredSeq = 0
  }

  attach(res, { pollOnce = false } = {}) {
    if (this.conn) this.detach()
    const keepAlive = setInterval(() => {
      try { res.write(': keepalive\n\n') } catch { /* 连接已断 */ }
    }, KEEPALIVE_MS)
    keepAlive.unref?.()
    const conn = { res, keepAlive }
    this.conn = conn
    this.pollOnce = pollOnce
    res.on('close', () => {
      clearInterval(keepAlive)
      if (this.conn === conn) this.conn = null
    })
  }

  /** 断开当前连接（不结束流本身，客户端可续传）。 */
  detach(trailer = '') {
    const conn = this.conn
    if (!conn) return
    this.conn = null
    this.pollOnce = false
    clearInterval(conn.keepAlive)
    try { conn.res.end(trailer) } catch { /* 已断开 */ }
  }
}

class JsonOutlet {
  constructor(res, ids, onFinish) {
    this.kind = 'json'
    this.res = res
    this.order = ids
    this.pending = new Set(ids)
    this.responses = new Map()
    this.onFinish = onFinish
    this.finished = false
  }

  settle(id, response) {
    if (response) this.responses.set(id, response)
    this.pending.delete(id)
    if (this.pending.size === 0) this.finish()
  }

  finish() {
    if (this.finished) return
    this.finished = true
    this.onFinish(this)
  }
}

class HttpSession {
  constructor(id, protocol) {
    this.id = id
    this.protocol = protocol
    this.seq = 0
    this.streamCounter = 0
    this.streams = new Map()
    this.requests = new Map() // 客户端请求 id → SseStream | JsonOutlet
    this.standalone = new SseStream('g', 'standalone')
    this.streams.set('g', this.standalone)
    this.lastSeen = Date.now()
    this.authClientId = null
    this.closed = false
  }

  record(stream, message) {
    const seq = ++this.seq
    const id = `${stream.key}_${seq}`
    stream.events.push({ seq, id, message })
    const cap = stream.kind === 'standalone' ? MAX_STANDALONE_BUFFER : MAX_EVENTS_PER_STREAM
    if (stream.events.length > cap) stream.events.splice(0, stream.events.length - cap)
    return { seq, id }
  }

  emit(stream, message) {
    const { seq, id } = this.record(stream, message)
    if (stream.conn) {
      writeEvent(stream.conn.res, id, message)
      stream.deliveredSeq = seq
      // 轮询模式下的续传连接：送出一个事件就断开，客户端带着新游标再来
      if (stream.pollOnce && !('result' in message || 'error' in message)) stream.detach(`retry: ${POLL_RETRY_MS}\n\n`)
    }
  }

  /** 首个空事件：带 id 让客户端拿到续传游标；轮询模式附带 retry。 */
  prime(stream, res, retryMs) {
    const { seq, id } = this.record(stream, null)
    res.write(`id: ${id}\n${retryMs ? `retry: ${retryMs}\n` : ''}data: \n\n`)
    stream.deliveredSeq = seq
  }

  sweepStreams(now = Date.now()) {
    const done = [...this.streams.values()].filter(s => s.done)
    const excess = done.length - MAX_DONE_STREAMS
    done.forEach((s, i) => {
      if (i < excess || now - s.doneAt > DONE_STREAM_TTL_MS) this.streams.delete(s.key)
    })
  }

  get active() {
    return [...this.streams.values()].some(s => s.conn) || this.requests.size > 0
  }
}

// ==================== URL 征询登记处 ====================

function createConnectRegistry({ publicUrl }) {
  const entries = new Map()

  const sweep = () => {
    const now = Date.now()
    for (const [eid, e] of entries) if (now - e.createdAt > CONNECT_TTL_MS) entries.delete(eid)
  }

  return {
    begin(session) {
      sweep()
      const elicitationId = randomUUID()
      entries.set(elicitationId, { session, state: 'pending', waiters: new Set(), createdAt: Date.now() })
      return { elicitationId, url: `${publicUrl}/connect/calendar?eid=${elicitationId}` }
    },

    get(eid) {
      return entries.get(eid) ?? null
    },

    /** 用户在授权页上做出选择：approve → completed，其他 → declined。 */
    decide(eid, decision) {
      const e = entries.get(eid)
      if (!e || e.state !== 'pending') return e?.state ?? null
      e.state = decision === 'approve' ? 'completed' : 'declined'
      if (e.state === 'completed') e.session.calendarConnected = true
      e.session.notify('notifications/elicitation/complete', { elicitationId: eid })
      for (const fn of e.waiters) fn(e.state)
      e.waiters.clear()
      return e.state
    },

    wait(eid, { signal, timeoutMs = 120_000 } = {}) {
      const e = entries.get(eid)
      if (!e) return Promise.resolve('timeout')
      if (e.state !== 'pending') return Promise.resolve(e.state)
      return new Promise((resolve, reject) => {
        const finish = state => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          e.waiters.delete(finish)
          resolve(state)
        }
        const onAbort = () => {
          clearTimeout(timer)
          e.waiters.delete(finish)
          reject(new AbortedError(signal.reason))
        }
        const timer = setTimeout(() => finish('timeout'), timeoutMs)
        timer.unref?.()
        if (signal?.aborted) return onAbort()
        signal?.addEventListener('abort', onAbort, { once: true })
        e.waiters.add(finish)
      })
    },

    forget(session) {
      for (const [eid, e] of entries) if (e.session === session) entries.delete(eid)
    },

    clear() {
      entries.clear()
    },
  }
}

function connectPage({ heading, message, eid, showForm }) {
  const form = showForm
    ? `<form method="post" action="/connect/calendar">
        <input type="hidden" name="eid" value="${escapeHtml(eid)}">
        <button type="submit" name="decision" value="approve" class="primary">授权连接</button>
        <button type="submit" name="decision" value="deny">拒绝</button>
      </form>`
    : ''
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>连接工作日历</title>
<style>
  :root { color-scheme: light dark; --bg: #f8fafc; --card: #ffffff; --text: #0f172a; --muted: #475569; --accent: #2563eb; --border: #e2e8f0; }
  @media (prefers-color-scheme: dark) { :root { --bg: #0f172a; --card: #1e293b; --text: #e2e8f0; --muted: #94a3b8; --accent: #60a5fa; --border: #334155; } }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--text); font: 16px/1.6 system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { width: min(440px, calc(100vw - 32px)); background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 28px; box-sizing: border-box; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { color: var(--muted); margin: 0 0 20px; }
  form { display: flex; gap: 12px; }
  button { flex: 1; padding: 10px 0; border-radius: 8px; border: 1px solid var(--border); background: transparent; color: var(--text); font-size: 15px; cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(heading)}</h1>
  <p>${escapeHtml(message)}</p>
  ${form}
</main>
</body>
</html>`
}

// ==================== 服务器 ====================

/**
 * 在进程内启动 HTTP 模式的团队知识库 MCP 服务。
 *
 * @param {object} [options]
 * @param {number} [options.port=0]          0 表示随机端口
 * @param {string} [options.host='127.0.0.1']
 * @param {string} [options.publicUrl]       对外地址（反向代理 / 隧道后），默认 http://host:port
 * @param {boolean} [options.auth=false]     开启 OAuth 鉴权（需要 workspace/oauth-server.js）
 * @param {number} [options.tokenTtlSec]     访问令牌有效期
 * @param {{clientId:string, clientSecret:string, scopes?:string[]}[]} [options.m2mClients]
 * @param {boolean} [options.allowInsecureCimd=false]
 * @param {boolean} [options.ssePolling=false]  POST 的 SSE 流发完首个事件即断开，让客户端轮询续传
 * @param {(line: string) => void} [options.log]  诊断日志
 * @param {number} [options.timeScale=1]     长任务耗时倍率（测试用）
 * @param {number} [options.requestTimeoutMs] 服务器→客户端请求的超时，默认 60 秒
 */
export async function startWorkspaceServer({
  port = 0,
  host = '127.0.0.1',
  publicUrl,
  auth = false,
  tokenTtlSec,
  m2mClients,
  allowInsecureCimd = false,
  ssePolling = false,
  log,
  timeScale = 1,
  requestTimeoutMs,
} = {}) {
  const logLine = typeof log === 'function' ? log : () => {}
  const store = createStore()
  const sessions = new Map()
  const legacySessions = new Map()
  let oauth = null
  let connect = null
  let publicOrigin = null
  let base = ''

  const newProtocol = kind => createWorkspaceProtocol({
    store, kind, connect, timeScale, log: logLine, ...(requestTimeoutMs && { requestTimeoutMs }),
  })

  const originAllowed = origin => {
    try {
      const u = new URL(origin)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
      return isLoopbackHostname(u.hostname) || u.origin === publicOrigin
    } catch {
      return false
    }
  }

  const authenticate = (req, res, scopes) => {
    if (!oauth) return { ok: true, token: null }
    const r = oauth.authenticate(req, { requiredScopes: scopes })
    if (r.ok) return r
    const body = r.body ?? { error: 'unauthorized' }
    res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8', ...r.headers })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
    return null
  }

  // ---------- 会话 ----------

  function createSession(token) {
    const session = new HttpSession(randomUUID(), newProtocol('http'))
    session.authClientId = token?.clientId ?? null
    session.protocol.attach({
      send: (message, meta) => route(session, message, meta?.relatedRequestId),
      drop: requestId => settleRequest(session, requestId, null),
    })
    sessions.set(session.id, session)
    return session
  }

  function closeSession(session, reason) {
    if (session.closed) return
    session.closed = true
    sessions.delete(session.id)
    session.protocol.close(reason)
    for (const outlet of new Set(session.requests.values())) {
      if (outlet.kind === 'json' && !outlet.finished) {
        outlet.finished = true
        sendRpcError(outlet.res, 404, ErrorCode.RequestTimeout, '会话已结束')
      }
    }
    session.requests.clear()
    for (const stream of session.streams.values()) stream.detach()
  }

  /** 按会话 id 取会话：缺头 400，未知或已过期 404，鉴权主体不符也按 404 处理。 */
  function lookupSession(req, res, token) {
    const sid = req.headers['mcp-session-id']
    if (!sid) {
      sendRpcError(res, 400, ErrorCode.InvalidRequest, '缺少 Mcp-Session-Id 请求头')
      return null
    }
    const session = sessions.get(sid)
    if (!session || (session.authClientId && token && token.clientId !== session.authClientId)) {
      sendRpcError(res, 404, ErrorCode.InvalidRequest, '会话不存在或已过期，请重新初始化')
      return null
    }
    const version = req.headers['mcp-protocol-version']
    if (version !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
      sendRpcError(res, 400, ErrorCode.InvalidRequest, `不支持的 MCP-Protocol-Version：${version}（支持 ${SUPPORTED_PROTOCOL_VERSIONS.join('、')}）`)
      return null
    }
    session.lastSeen = Date.now()
    return session
  }

  // ---------- 出站路由 ----------

  function route(session, message, relatedRequestId) {
    if (session.closed) return
    if (!('method' in message)) {
      if (session.requests.has(message.id)) settleRequest(session, message.id, message)
      else logLine(`[workspace-mcp] 请求 ${JSON.stringify(message.id)} 的响应已无处投递（可能已取消）`)
      return
    }
    if (relatedRequestId !== undefined) {
      const outlet = session.requests.get(relatedRequestId)
      if (outlet?.kind === 'post' && !outlet.done) return session.emit(outlet, message)
    }
    session.emit(session.standalone, message)
  }

  /** 请求结束：response 为 null 表示被取消、不再响应。 */
  function settleRequest(session, requestId, response) {
    const outlet = session.requests.get(requestId)
    if (!outlet) return
    session.requests.delete(requestId)
    if (outlet.kind === 'json') return outlet.settle(requestId, response)
    if (response) session.emit(outlet, response)
    outlet.pending.delete(requestId)
    if (outlet.pending.size === 0) {
      outlet.done = true
      outlet.doneAt = Date.now()
      outlet.detach()
    }
  }

  // ---------- /mcp ----------

  async function handleMcpPost(req, res) {
    const accept = String(req.headers.accept ?? '')
    if (!accept.includes('*/*') && !(accept.includes('application/json') && accept.includes('text/event-stream'))) {
      return sendRpcError(res, 406, ErrorCode.InvalidRequest, 'Accept 头必须同时包含 application/json 与 text/event-stream')
    }
    if (!isJsonContentType(req.headers['content-type'])) {
      return sendRpcError(res, 415, ErrorCode.InvalidRequest, 'Content-Type 必须是 application/json')
    }
    const body = await readBody(req)
    if (body.tooLarge) return sendRpcError(res, 413, ErrorCode.InvalidRequest, '请求体过大')
    let parsed
    try {
      parsed = JSON.parse(body.text)
    } catch {
      return sendRpcError(res, 400, ErrorCode.ParseError, 'JSON 解析失败')
    }
    const batch = Array.isArray(parsed)
    const messages = batch ? parsed : [parsed]
    if (messages.length === 0 || messages.some(m => classify(m) === null)) {
      return sendRpcError(res, 400, ErrorCode.InvalidRequest, '不是合法的 JSON-RPC 2.0 消息')
    }

    const authResult = authenticate(req, res, requiredScopes(messages))
    if (!authResult) return
    const token = authResult.token

    const isInit = messages.some(m => m.method === 'initialize' && classify(m) === 'request')
    let session
    if (isInit) {
      if (batch) return sendRpcError(res, 400, ErrorCode.InvalidRequest, 'initialize 不能放在批量消息里')
      const existing = req.headers['mcp-session-id']
      if (existing && sessions.has(existing)) {
        return sendRpcError(res, 400, ErrorCode.InvalidRequest, '该会话已经初始化过；新会话请不要携带 Mcp-Session-Id')
      }
      session = createSession(token)
    } else {
      session = lookupSession(req, res, token)
      if (!session) return
      if (batch && (session.protocol.protocolVersion ?? '') >= '2025-06-18') {
        return sendRpcError(res, 400, ErrorCode.InvalidRequest, '协议 2025-06-18 起不再支持批量消息')
      }
    }

    const requests = messages.filter(m => classify(m) === 'request')
    if (requests.length === 0) {
      for (const m of messages) session.protocol.handle(m)
      res.writeHead(202, { 'Mcp-Session-Id': session.id })
      return res.end()
    }

    const ids = requests.map(r => r.id)
    if (requests.some(needsStream)) {
      const stream = new SseStream(`p${++session.streamCounter}`, 'post')
      ids.forEach(id => { stream.pending.add(id); session.requests.set(id, stream) })
      session.streams.set(stream.key, stream)
      session.sweepStreams()
      res.writeHead(200, { ...SSE_HEADERS, 'Mcp-Session-Id': session.id })
      res.flushHeaders()
      stream.attach(res)
      // 首个空事件只发给 2025-11-25 及以上的客户端：旧客户端处理不了空 data
      if ((session.protocol.protocolVersion ?? '') >= '2025-11-25') {
        session.prime(stream, res, ssePolling ? POLL_RETRY_MS : undefined)
        if (ssePolling) stream.detach()
      }
    } else {
      const outlet = new JsonOutlet(res, ids, o => {
        if (o.res.writableEnded || o.res.destroyed) return
        // initialize 失败时不建立会话
        const keep = !isInit || session.protocol.initialized
        if (!keep) closeSession(session, '初始化失败')
        const headers = keep ? { 'Mcp-Session-Id': session.id } : {}
        const out = o.order.map(id => o.responses.get(id)).filter(Boolean)
        if (out.length === 0) {
          o.res.writeHead(202, headers)
          return o.res.end()
        }
        sendJson(o.res, 200, batch ? out : out[0], headers)
      })
      ids.forEach(id => session.requests.set(id, outlet))
    }
    for (const m of messages) session.protocol.handle(m)
  }

  function handleMcpGet(req, res) {
    const accept = String(req.headers.accept ?? '')
    if (!accept.includes('text/event-stream') && !accept.includes('*/*')) {
      return sendRpcError(res, 406, ErrorCode.InvalidRequest, 'Accept 头必须包含 text/event-stream')
    }
    const authResult = authenticate(req, res, ['notes:read'])
    if (!authResult) return
    const session = lookupSession(req, res, authResult.token)
    if (!session) return

    const lastEventId = req.headers['last-event-id']
    if (lastEventId) return resumeStream(session, res, String(lastEventId))

    const stream = session.standalone
    if (stream.conn) {
      return sendRpcError(res, 409, ErrorCode.InvalidRequest, '每个会话只允许一条独立的 SSE 流')
    }
    res.writeHead(200, { ...SSE_HEADERS, 'Mcp-Session-Id': session.id })
    res.flushHeaders()
    // 先补发连接断开期间缓冲的事件，再发首个空事件（它的 id 最大，作为续传游标）
    const backlog = stream.events.filter(e => e.seq > stream.deliveredSeq && e.message)
    stream.attach(res)
    for (const e of backlog) writeEvent(res, e.id, e.message)
    if (backlog.length) stream.deliveredSeq = Math.max(stream.deliveredSeq, backlog.at(-1).seq)
    if ((session.protocol.protocolVersion ?? '') >= '2025-11-25') session.prime(stream, res)
  }

  function resumeStream(session, res, lastEventId) {
    const match = /^(g|p\d+)_(\d+)$/.exec(lastEventId)
    if (!match) return sendRpcError(res, 400, ErrorCode.InvalidRequest, 'Last-Event-ID 格式不正确')
    const stream = session.streams.get(match[1])
    const after = Number(match[2])
    const backlog = stream ? stream.events.filter(e => e.seq > after && e.message) : []
    if (!stream || (stream.done && backlog.length === 0)) {
      // 流已结束且没有可回放的消息：按规范以 405 表示这里没有可用的 SSE 流
      return sendRpcError(res, 405, ErrorCode.InvalidRequest, '该流已经结束，没有可续传的消息', {
        Allow: 'GET, POST, DELETE',
      })
    }
    res.writeHead(200, { ...SSE_HEADERS, 'Mcp-Session-Id': session.id })
    res.flushHeaders()
    stream.detach() // 同一条流的旧连接让位给续传
    for (const e of backlog) writeEvent(res, e.id, e.message)
    if (backlog.length) stream.deliveredSeq = Math.max(stream.deliveredSeq, backlog.at(-1).seq)
    if (stream.done) return res.end()
    const polling = ssePolling && stream.kind === 'post'
    if (polling && backlog.length) return res.end(`retry: ${POLL_RETRY_MS}\n\n`)
    // 轮询模式下没有可回放的事件时先挂着，等到下一个事件再断开 —— 空手断开会让客户端丢掉游标
    stream.attach(res, { pollOnce: polling })
  }

  function handleMcpDelete(req, res) {
    const authResult = authenticate(req, res, ['notes:read'])
    if (!authResult) return
    const session = lookupSession(req, res, authResult.token)
    if (!session) return
    closeSession(session, '客户端终止了会话')
    res.writeHead(200)
    res.end()
  }

  // ---------- 旧版 HTTP+SSE ----------

  function handleLegacySse(req, res) {
    const authResult = authenticate(req, res, ['notes:read'])
    if (!authResult) return
    const id = randomUUID()
    const protocol = newProtocol('sse')
    const entry = { id, protocol, authClientId: authResult.token?.clientId ?? null }
    legacySessions.set(id, entry)
    res.writeHead(200, SSE_HEADERS)
    res.flushHeaders()
    res.write(`event: endpoint\ndata: ${base}/messages?sessionId=${id}\n\n`)
    protocol.attach({ send: message => res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`) })
    const keepAlive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS)
    keepAlive.unref?.()
    entry.end = () => res.end()
    res.on('close', () => {
      clearInterval(keepAlive)
      legacySessions.delete(id)
      protocol.close('SSE 连接已断开')
    })
  }

  async function handleLegacyMessage(req, res, url) {
    const id = url.searchParams.get('sessionId')
    if (!id) return sendRpcError(res, 400, ErrorCode.InvalidRequest, '缺少 sessionId 查询参数')
    const entry = legacySessions.get(id)
    if (!entry) return sendRpcError(res, 404, ErrorCode.InvalidRequest, '会话不存在或连接已断开')
    if (!isJsonContentType(req.headers['content-type'])) {
      return sendRpcError(res, 415, ErrorCode.InvalidRequest, 'Content-Type 必须是 application/json')
    }
    const body = await readBody(req)
    if (body.tooLarge) return sendRpcError(res, 413, ErrorCode.InvalidRequest, '请求体过大')
    let parsed
    try {
      parsed = JSON.parse(body.text)
    } catch {
      return sendRpcError(res, 400, ErrorCode.ParseError, 'JSON 解析失败')
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed]
    if (messages.length === 0 || messages.some(m => classify(m) === null)) {
      return sendRpcError(res, 400, ErrorCode.InvalidRequest, '不是合法的 JSON-RPC 2.0 消息')
    }
    const authResult = authenticate(req, res, requiredScopes(messages))
    if (!authResult) return
    if (entry.authClientId && authResult.token?.clientId !== entry.authClientId) {
      return sendRpcError(res, 404, ErrorCode.InvalidRequest, '会话不存在或连接已断开')
    }
    res.writeHead(202, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Accepted')
    for (const m of messages) entry.protocol.handle(m)
  }

  // ---------- URL 征询授权页 ----------

  async function handleConnect(req, res, url) {
    const html = (status, page) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(page)
    }
    if (req.method === 'GET') {
      const eid = url.searchParams.get('eid') ?? ''
      const entry = connect.get(eid)
      if (!entry) return html(404, connectPage({ heading: '链接无效', message: '这个授权链接不存在或已过期，请回到对话中重新发起连接。' }))
      if (entry.state === 'completed') return html(200, connectPage({ heading: '已连接', message: '工作日历已经连接，可以关闭此页面。' }))
      if (entry.state === 'declined') return html(200, connectPage({ heading: '已拒绝', message: '你已拒绝连接工作日历，可以关闭此页面。' }))
      return html(200, connectPage({
        heading: '连接工作日历',
        message: '「团队知识库」请求读取你的工作日历，用于在笔记中关联会议安排。这是演示页面，不会访问任何真实账号。',
        eid,
        showForm: true,
      }))
    }
    if (req.method === 'POST') {
      const body = await readBody(req, 16 * 1024)
      const form = new URLSearchParams(body.text ?? '')
      const eid = form.get('eid') ?? ''
      const state = connect.decide(eid, form.get('decision'))
      if (!state) return html(404, connectPage({ heading: '链接无效', message: '这个授权链接不存在或已过期，请回到对话中重新发起连接。' }))
      return state === 'completed'
        ? html(200, connectPage({ heading: '授权完成', message: '工作日历已连接，可以关闭此页面并回到对话。' }))
        : html(200, connectPage({ heading: '已拒绝', message: '你已拒绝连接工作日历，可以关闭此页面。' }))
    }
    res.writeHead(405, { Allow: 'GET, POST' })
    res.end()
  }

  // ---------- 总入口 ----------

  async function onRequest(req, res) {
    const url = new URL(req.url ?? '/', publicUrl)
    // OAuth 元数据与授权端点由 oauth 模块自己处理（含 CORS），且必须在读请求体之前交给它
    if (oauth && await oauth.handle(req, res, url)) return
    const origin = req.headers.origin
    if (origin !== undefined) {
      if (!originAllowed(origin)) return sendRpcError(res, 403, ErrorCode.InvalidRequest, `不允许的 Origin：${origin}`)
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate')
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID',
        'Access-Control-Max-Age': '600',
      })
      return res.end()
    }

    const path = url.pathname.slice(base.length) || '/'
    switch (path) {
      case '/mcp':
        if (req.method === 'POST') return handleMcpPost(req, res)
        if (req.method === 'GET') return handleMcpGet(req, res)
        if (req.method === 'DELETE') return handleMcpDelete(req, res)
        return sendRpcError(res, 405, ErrorCode.InvalidRequest, '不支持的 HTTP 方法', { Allow: 'GET, POST, DELETE, OPTIONS' })
      case '/sse':
        if (req.method === 'GET') return handleLegacySse(req, res)
        break
      case '/messages':
        if (req.method === 'POST') return handleLegacyMessage(req, res, url)
        break
      case '/connect/calendar':
        return handleConnect(req, res, url)
      case '/admin/expire-sessions':
        if (!isLoopbackAddress(req.socket.remoteAddress)) return sendJson(res, 403, { error: '仅允许本机访问' })
        if (req.method === 'POST') return sendJson(res, 200, { expired: expireSessions() })
        break
      case '/healthz':
        if (req.method === 'GET') {
          return sendJson(res, 200, { ok: true, sessions: sessions.size, sseSessions: legacySessions.size, auth: !!oauth })
        }
        break
      case '/':
        if (req.method === 'GET') {
          return sendJson(res, 200, {
            name: 'team-workspace',
            title: '团队知识库',
            streamableHttp: `${publicUrl}/mcp`,
            legacySse: `${publicUrl}/sse`,
            auth: !!oauth,
          })
        }
        break
      default:
        return sendJson(res, 404, { error: '未找到' })
    }
    return sendJson(res, 405, { error: '不支持的 HTTP 方法' })
  }

  function expireSessions() {
    const all = [...sessions.values()]
    for (const s of all) closeSession(s, '会话已过期')
    return all.length
  }

  const server = http.createServer((req, res) => {
    onRequest(req, res).catch(err => {
      logLine(`[workspace-mcp] 处理 HTTP 请求出错：${err?.stack ?? err}`)
      if (!res.headersSent) sendRpcError(res, 500, ErrorCode.InternalError, '服务器内部错误')
      else res.end()
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host
  publicUrl = (publicUrl ?? `http://${displayHost}:${address.port}`).replace(/\/+$/, '')
  publicOrigin = new URL(publicUrl).origin
  base = new URL(publicUrl).pathname.replace(/\/+$/, '')
  connect = createConnectRegistry({ publicUrl })

  if (auth) {
    try {
      const { createOAuthServer } = await import('./oauth-server.js')
      oauth = await createOAuthServer({
        publicUrl,
        resourcePath: '/mcp',
        issuerPath: '/oauth',
        scopesSupported: ['notes:read', 'notes:write'],
        defaultScope: 'notes:read',
        ...(tokenTtlSec !== undefined && { tokenTtlSec }),
        m2mClients: m2mClients ?? [],
        allowInsecureCimd,
        log: logLine,
      })
    } catch (err) {
      await new Promise(resolve => server.close(resolve))
      throw err
    }
  }

  const sweepTimer = setInterval(() => {
    const now = Date.now()
    for (const s of sessions.values()) {
      if (!s.active && now - s.lastSeen > SESSION_IDLE_MS) closeSession(s, '会话长时间空闲')
      else s.sweepStreams(now)
    }
  }, SWEEP_INTERVAL_MS)
  sweepTimer.unref?.()

  let closing = null
  return {
    url: `${publicUrl}/mcp`,
    sseUrl: `${publicUrl}/sse`,
    publicUrl,
    oauth,
    store,
    expireSessions,
    stats: () => ({ sessions: sessions.size, sseSessions: legacySessions.size }),
    close() {
      if (closing) return closing
      clearInterval(sweepTimer)
      for (const s of [...sessions.values()]) closeSession(s, '服务器关闭')
      for (const entry of [...legacySessions.values()]) {
        entry.protocol.close('服务器关闭')
        entry.end?.()
      }
      legacySessions.clear()
      connect.clear()
      closing = new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
      return closing
    },
  }
}
