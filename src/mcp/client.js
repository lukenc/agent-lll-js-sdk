/**
 * MCP_Client —— 单个 MCP 服务端的会话:状态机 + 双向 JSON-RPC 多路复用。
 *
 * 状态机 `connecting → ready → closing → closed`(单向,非法迁移同步抛)。
 *
 * 出站(client → server):
 *   - 请求 / 通知多路复用(`_pending`,按 id 关联响应),超时、取消、进度;
 *   - 握手 `initialize` + `notifications/initialized`,能力声明来自选项;
 *   - tools(列表缓存 + 分页 + 命名空间化 + 结果归一化 + outputSchema 校验 + tasks)、
 *     resources、prompts、completion、logging、ping、roots 变更通知。
 *
 * 入站(server → client):
 *   - **请求**:`ping` / `roots/list` / `sampling/createMessage` / `elicitation/create`
 *     交给对应处理器并回响应;没有处理器的方法回 `-32601`。早先的实现把它们当畸形消息
 *     丢掉,服务端只能干等到超时。
 *   - **通知**:列表变更、资源更新、日志、进度、`elicitation/complete`、任务状态,以及
 *     `notifications/cancelled` —— 它取消的是**服务端发给我们的**请求(两个方向的 id 各自
 *     编号),所以去中止对应的入站处理器,而不是我们自己的 pending 请求。
 *
 * 会话恢复:Streamable HTTP 传输报 `MCP_SESSION_EXPIRED`(会话 404)时,重新握手并把
 * 失败的那条消息重发一次;期间其他消息排队等握手完成,资源订阅与日志级别随后恢复。
 *
 * 传输契约:`transport.send(message)` 收原生对象;`onMessage` / `onError` / `onClose`
 * 注册回调;`close()` 幂等。
 */

import { MCPAuthRequiredError, MCPClosedError, MCPProtocolError, MCPRequestError } from './errors.js'
import { codec } from './codec.js'
import { assignUniqueNames } from './namespace.js'
import { normalizeCallToolResult } from './normalize.js'
import { validateJsonSchema, formatSchemaErrors } from './json-schema.js'
import {
  attachMcpToolMetadata,
  describeMcpToolForModel,
} from './metadata.js'

/** 本地超时沿用 JSON-RPC 保留区间里的 -32000(Req 6.11)。 */
const TIMEOUT_ERROR_CODE = -32000

/** 客户端认可的协议版本(最新在前)。服务端回其他版本时断开。 */
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])

/** JSON-RPC / MCP 错误码。 */
export const MCP_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  RESOURCE_NOT_FOUND: -32002,
  URL_ELICITATION_REQUIRED: -32042,
})

/** RFC 5424 日志级别,由低到高。 */
export const MCP_LOG_LEVELS = Object.freeze(['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency'])

const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled'])

const LEGAL_TRANSITIONS = Object.freeze({
  connecting: new Set(['ready', 'closed']),
  ready: new Set(['closing', 'closed']),
  closing: new Set(['closed']),
  closed: new Set(),
})

/**
 * @typedef {object} PendingEntry
 * @property {number} id
 * @property {string} method
 * @property {(result: unknown) => void} resolve
 * @property {(err: Error) => void} reject
 * @property {ReturnType<typeof setTimeout> | null} timer
 * @property {number} startedAt
 * @property {number | undefined} timeoutMs
 * @property {number | undefined} maxTotalTimeoutMs
 * @property {boolean} resetOnProgress
 * @property {AbortSignal} [signal]
 * @property {() => void} [onAbort]
 * @property {string} [toolName]
 * @property {string | number} [progressToken]
 * @property {boolean} [keepProgressListener]
 */

export class MCP_Client {
  /**
   * @param {{ transport: object, serverName: string, options?: object }} params
   *   `options` 见 `createMCPClient` 的文档(index.js)。
   */
  constructor({ transport, serverName, options = {} } = {}) {
    this._transport = transport
    this._serverName = String(serverName ?? '')
    this._options = options ?? {}
    this._state = 'connecting'

    /** 下一条出站请求 id,从 1 单调递增(生命周期内两两不同)。 */
    this._nextId = 1
    /** @type {Map<number, PendingEntry>} */
    this._pending = new Map()
    /** progressToken → { onProgress, pendingId? }。 */
    this._progress = new Map()
    this._nextProgressToken = 1
    /** 入站请求 id → AbortController(服务端取消时中止处理器)。 */
    this._inbound = new Map()
    /** taskId → Set<() => void>:`notifications/tasks/status` 到达时提前唤醒轮询。 */
    this._taskWaiters = new Map()
    /** elicitationId → Set<() => void>:URL 模式完成通知。 */
    this._elicitationWaiters = new Map()
    /** 已订阅的资源 uri;会话恢复后重新订阅。 */
    this._subscriptions = new Set()
    /** 最近一次 `logging/setLevel` 的级别;会话恢复后重发。 */
    this._logLevel = null
    /** 会话恢复的进行中 Promise(单飞)。 */
    this._recovering = null
    this._keepaliveTimer = null

    /** @type {object[] | null} */
    this._toolsCache = null
    /** @type {Promise<object[]> | null} */
    this._toolsPromise = null
    /** rawName → 服务端原始工具描述(callTool 要看 execution / outputSchema)。 */
    this._descriptors = new Map()
    /** @type {Promise<void> | null} */
    this._closePromise = null

    /** @type {{ name: string, version: string } | null} */
    this.serverInfo = null
    /** @type {object | null} */
    this.serverCapabilities = null
    /** @type {string | null} */
    this.instructions = null
    /** @type {string | null} 协商出的协议版本 */
    this.protocolVersion = null
    /** 会话恢复次数(诊断用)。 */
    this.sessionRecoveries = 0

    transport.onMessage((msg) => this._onMessage(msg))
    transport.onError((err) => this._onTransportError(err))
    transport.onClose((reason) => this._handleTransportClose(reason))
  }

  /** @returns {'connecting' | 'ready' | 'closing' | 'closed'} */
  get state() {
    return this._state
  }

  /** 命名空间前缀用的服务端名。 */
  get serverName() {
    return this._serverName
  }

  _transitionTo(next) {
    const allowed = LEGAL_TRANSITIONS[this._state]
    if (!allowed || !allowed.has(next)) {
      throw new Error(`[mcp] illegal state transition: ${this._state} -> ${next}`)
    }
    this._state = next
  }

  // ─────────────────────────────────────────────────────────────────────
  // 出站:请求 / 通知
  // ─────────────────────────────────────────────────────────────────────

  /**
   * 发一条 JSON-RPC 请求,resolve 为 `result`。
   *
   * opts:
   *   - `signal`:取消 → reject AbortError,并通知服务端 `notifications/cancelled`;
   *   - `timeoutMs`:单次超时;配了进度时,每收到一次进度重新计时(`resetOnProgress`,
   *     默认跟随 `options.resetTimeoutOnProgress`,缺省 true),但总时长不超过
   *     `maxTotalTimeoutMs`(缺省 `options.maxTotalTimeoutMs`,再缺省 10 分钟);
   *   - `onProgress`:带上 `_meta.progressToken`,进度通知回调到这里;
   *   - `progressToken`:指定 token(tasks 需要跨请求复用);`keepProgressListener`:
   *     请求结束后保留进度监听(由调用方负责删除);
   *   - `toolName`:填进超时 / 错误的 `MCPRequestError.toolName`;
   *   - `allowConnecting`:握手阶段专用;`duringRecovery`:会话恢复自身的请求。
   *
   * @returns {Promise<any>}
   */
  _sendRequest(method, params, opts = {}) {
    const { signal, timeoutMs, toolName, allowConnecting = false, onProgress } = opts

    if (this._state === 'closed' || this._state === 'closing') {
      return Promise.reject(new MCPClosedError('MCP client is closed'))
    }
    if (this._state === 'connecting' && !allowConnecting) {
      return Promise.reject(new MCPClosedError('MCP client is not ready'))
    }
    if (signal && signal.aborted) {
      return Promise.reject(makeAbortError())
    }

    const id = this._nextId++
    let finalParams = params
    let progressToken
    if (typeof onProgress === 'function') {
      progressToken = opts.progressToken ?? id
      const base = params && typeof params === 'object' && !Array.isArray(params) ? params : {}
      finalParams = { ...base, _meta: { ...(base._meta ?? {}), progressToken } }
    }

    const msg = { jsonrpc: '2.0', id, method }
    if (finalParams !== undefined) msg.params = finalParams
    // 程序员 bug 断言:结构拼错时同步暴露。
    codec.encode(msg)

    return new Promise((resolve, reject) => {
      /** @type {PendingEntry} */
      const entry = {
        id,
        method,
        resolve,
        reject,
        timer: null,
        startedAt: Date.now(),
        timeoutMs,
        maxTotalTimeoutMs: opts.maxTotalTimeoutMs ?? this._options.maxTotalTimeoutMs ?? 10 * 60 * 1000,
        resetOnProgress: opts.resetOnProgress ?? this._options.resetTimeoutOnProgress ?? true,
        signal,
        onAbort: undefined,
        toolName,
        progressToken,
        keepProgressListener: opts.keepProgressListener === true,
      }

      this._armTimeout(entry, timeoutMs)

      if (signal) {
        const onAbort = () => {
          if (!this._pending.has(id)) return
          this._cleanupPending(entry)
          reject(makeAbortError())
          this._notifyCancelled(id, 'aborted by client')
        }
        entry.onAbort = onAbort
        try { signal.addEventListener('abort', onAbort) } catch { /* 非标准 signal */ }
      }

      if (progressToken !== undefined) {
        this._progress.set(progressToken, { onProgress, pendingId: id })
      }
      this._pending.set(id, entry)
      this._dispatch(msg, entry, { duringRecovery: opts.duringRecovery === true })
    })
  }

  /**
   * 把请求交给传输;会话失效时恢复后重发一次。
   */
  _dispatch(msg, entry, { duringRecovery = false, recovered = false } = {}) {
    const waitRecovery = !duringRecovery && this._recovering ? this._recovering.catch(() => {}) : null
    Promise.resolve(waitRecovery)
      .then(() => {
        if (!this._pending.has(entry.id)) return undefined
        return this._transport.send(msg)
      })
      .catch((err) => {
        if (!this._pending.has(entry.id)) return
        if (isSessionExpired(err) && !recovered && !duringRecovery) {
          this._recoverSession().then(
            () => {
              if (this._pending.has(entry.id)) this._dispatch(msg, entry, { recovered: true })
            },
            (recErr) => {
              if (!this._pending.has(entry.id)) return
              this._cleanupPending(entry)
              entry.reject(recErr instanceof MCPAuthRequiredError ? recErr : new MCPClosedError('MCP client is closed', { cause: recErr }))
            },
          )
          return
        }
        this._cleanupPending(entry)
        // 鉴权失败原样抛,宿主要拿 authorizationUrl;其他一律视为连接不可用。
        entry.reject(err instanceof MCPAuthRequiredError ? err : new MCPClosedError('MCP client is closed', { cause: err }))
      })
  }

  /** 给 pending 条目挂(或重挂)超时。 */
  _armTimeout(entry, ms) {
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    if (typeof ms !== 'number' || ms <= 0) return
    entry.timer = setTimeout(() => {
      if (!this._pending.has(entry.id)) return
      this._cleanupPending(entry)
      entry.reject(new MCPRequestError(`timeout: ${entry.method}`, {
        code: TIMEOUT_ERROR_CODE,
        toolName: entry.toolName,
      }))
      // 规范:超时后应通知对方放弃该请求。
      this._notifyCancelled(entry.id, 'request timed out')
    }, ms)
  }

  _notifyCancelled(requestId, reason) {
    if (this._state !== 'ready') return
    this._sendNotification('notifications/cancelled', { requestId, reason }).catch(() => { /* 尽力而为 */ })
  }

  /**
   * 发一条 JSON-RPC 通知(无 id、无响应)。会话失效时恢复后重发一次。
   *
   * @returns {Promise<void>}
   */
  _sendNotification(method, params, { duringRecovery = false } = {}) {
    const msg = { jsonrpc: '2.0', method }
    if (params !== undefined) msg.params = params
    codec.encode(msg)
    const send = () => Promise.resolve(this._transport.send(msg))
    const waitRecovery = !duringRecovery && this._recovering ? this._recovering.catch(() => {}) : null
    return Promise.resolve(waitRecovery).then(send).catch((err) => {
      if (isSessionExpired(err) && !duringRecovery) {
        return this._recoverSession().then(send)
      }
      throw err
    })
  }

  /** 发一条原始响应(回服务端的请求)。失败只告警。 */
  _respond(message) {
    try {
      codec.encode(message)
    } catch (err) {
      console.warn('[mcp] failed to encode response:', err?.message ?? err)
      return
    }
    Promise.resolve()
      .then(() => this._transport.send(message))
      .catch((err) => {
        if (this._state === 'ready') console.warn('[mcp] failed to send response to server request:', err?.message ?? err)
      })
  }

  // ─────────────────────────────────────────────────────────────────────
  // 入站:消息分派
  // ─────────────────────────────────────────────────────────────────────

  _onMessage(msg) {
    if (msg === null || typeof msg !== 'object') {
      console.warn('[mcp] dropped malformed message')
      return
    }

    const hasId = msg.id !== undefined && msg.id !== null
    const hasMethod = typeof msg.method === 'string'
    const hasResult = Object.prototype.hasOwnProperty.call(msg, 'result')
    const hasError = Object.prototype.hasOwnProperty.call(msg, 'error')

    // 服务端发来的请求
    if (hasMethod && hasId) {
      this._onRequest(msg)
      return
    }

    // 对我们请求的响应
    if (hasId && (hasResult || hasError)) {
      const entry = this._pending.get(msg.id)
      if (!entry) {
        // 迟到的超时响应 / 已取消请求的响应:规范允许,忽略即可。
        return
      }
      this._cleanupPending(entry)
      if (hasError && msg.error != null && typeof msg.error === 'object') {
        entry.reject(new MCPRequestError(String(msg.error.message ?? 'MCP request failed'), {
          code: typeof msg.error.code === 'number' ? msg.error.code : 0,
          data: msg.error.data,
          toolName: entry.toolName,
        }))
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    if (hasMethod) {
      this._onNotification(msg)
      return
    }

    console.warn('[mcp] dropped malformed message')
  }

  /**
   * 服务端 → 客户端请求。处理器签名 `(params, { signal, requestId, serverName })`。
   * 被服务端取消(`notifications/cancelled`)后不再回响应(规范要求)。
   */
  _onRequest(msg) {
    const { id, method } = msg
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {}
    const handler = this._requestHandler(method)
    if (!handler) {
      this._respond({
        jsonrpc: '2.0',
        id,
        error: { code: MCP_ERROR_CODES.METHOD_NOT_FOUND, message: `Method not found: ${method}` },
      })
      return
    }

    const controller = new AbortController()
    this._inbound.set(id, controller)
    Promise.resolve()
      .then(() => handler(params, { signal: controller.signal, requestId: id, serverName: this._serverName }))
      .then(
        (result) => {
          if (controller.signal.aborted) return
          this._respond({ jsonrpc: '2.0', id, result: result ?? {} })
        },
        (err) => {
          if (controller.signal.aborted) return
          const error = {
            code: typeof err?.code === 'number' ? err.code : MCP_ERROR_CODES.INTERNAL_ERROR,
            message: String(err?.message ?? err ?? 'internal error'),
          }
          if (err && err.data !== undefined) error.data = err.data
          this._respond({ jsonrpc: '2.0', id, error })
        },
      )
      .finally(() => {
        this._inbound.delete(id)
      })
  }

  /** 按方法名取入站请求处理器;未声明对应能力时返回 null(→ -32601)。 */
  _requestHandler(method) {
    const o = this._options
    switch (method) {
      case 'ping':
        return () => ({})
      case 'roots/list':
        if (o.roots === undefined) return null
        return async () => ({ roots: await this._resolveRoots() })
      case 'sampling/createMessage':
        if (typeof o.sampling !== 'function') return null
        return async (params, ctx) => {
          if (Array.isArray(params.tools) || params.toolChoice !== undefined) {
            if (!this._samplingSupportsTools()) {
              throw requestError(MCP_ERROR_CODES.INVALID_PARAMS, 'client did not declare sampling.tools; tools / toolChoice are not allowed')
            }
          }
          const result = await o.sampling(params, ctx)
          if (!result || typeof result !== 'object' || result.content === undefined) {
            throw requestError(MCP_ERROR_CODES.INTERNAL_ERROR, 'sampling handler returned no content')
          }
          return { role: 'assistant', model: 'unknown', ...result }
        }
      case 'elicitation/create':
        if (typeof o.elicitation !== 'function') return null
        return async (params, ctx) => {
          const mode = params.mode ?? 'form'
          if (!this._elicitationModes().includes(mode)) {
            throw requestError(MCP_ERROR_CODES.INVALID_PARAMS, `elicitation mode "${mode}" is not supported by this client`)
          }
          const result = await o.elicitation({ ...params, mode }, ctx)
          const action = result?.action
          if (action !== 'accept' && action !== 'decline' && action !== 'cancel') {
            throw requestError(MCP_ERROR_CODES.INTERNAL_ERROR, 'elicitation handler must return { action: "accept" | "decline" | "cancel" }')
          }
          if (mode === 'form' && action === 'accept') {
            const content = result.content && typeof result.content === 'object' ? result.content : {}
            if (params.requestedSchema) {
              const check = validateJsonSchema(params.requestedSchema, content)
              if (!check.valid) {
                throw requestError(MCP_ERROR_CODES.INVALID_PARAMS, `elicitation response does not match requestedSchema: ${formatSchemaErrors(check.errors)}`)
              }
            }
            return { action, content }
          }
          return { action }
        }
      default:
        return null
    }
  }

  _samplingSupportsTools() {
    const s = this._options.sampling
    return this._options.samplingTools === true || (typeof s === 'function' && s.supportsTools === true)
  }

  _elicitationModes() {
    const e = this._options.elicitation
    const modes = this._options.elicitationModes ?? (typeof e === 'function' ? e.modes : undefined) ?? ['form']
    return Array.isArray(modes) ? modes : ['form']
  }

  async _resolveRoots() {
    const raw = typeof this._options.roots === 'function' ? await this._options.roots() : this._options.roots
    return normalizeRoots(raw)
  }

  /** 握手时声明的客户端能力:只声明真有处理器的那几项。 */
  _buildCapabilities() {
    const o = this._options
    const caps = {}
    if (o.roots !== undefined) caps.roots = { listChanged: true }
    if (typeof o.sampling === 'function') {
      caps.sampling = {}
      if (this._samplingSupportsTools()) caps.sampling.tools = {}
    }
    if (typeof o.elicitation === 'function') {
      caps.elicitation = {}
      for (const mode of this._elicitationModes()) {
        if (mode === 'form' || mode === 'url') caps.elicitation[mode] = {}
      }
    }
    if (o.capabilities && typeof o.capabilities === 'object') {
      // 宿主追加的实验性能力等;不覆盖上面按处理器推导出的项。
      for (const [k, v] of Object.entries(o.capabilities)) {
        if (!(k in caps)) caps[k] = v
      }
    }
    return caps
  }

  /**
   * 通知分派。宿主回调抛错一律吞成 warn,不影响连接。
   */
  _onNotification(msg) {
    const method = msg.method
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {}
    const o = this._options

    switch (method) {
      case 'notifications/cancelled': {
        // 服务端取消它发给我们的请求:中止处理器,不回响应。
        const controller = this._inbound.get(params.requestId)
        if (controller) {
          this._inbound.delete(params.requestId)
          try { controller.abort(params.reason) } catch { controller.abort() }
        }
        break
      }
      case 'notifications/progress': {
        const listener = this._progress.get(params.progressToken)
        if (listener) {
          safeCall(listener.onProgress, {
            progress: params.progress,
            total: params.total,
            message: params.message,
          })
          const entry = listener.pendingId !== undefined ? this._pending.get(listener.pendingId) : undefined
          if (entry && entry.resetOnProgress && typeof entry.timeoutMs === 'number' && entry.timeoutMs > 0) {
            const elapsed = Date.now() - entry.startedAt
            const remaining = entry.maxTotalTimeoutMs - elapsed
            this._armTimeout(entry, Math.max(0, Math.min(entry.timeoutMs, remaining)))
          }
        }
        break
      }
      case 'notifications/message':
        safeCall(o.onLog, { ...params, serverName: this._serverName })
        break
      case 'notifications/tools/list_changed':
        this._toolsCache = null
        if (this._state === 'ready') {
          this.refreshTools()
            .then((tools) => safeCall(o.onToolsChanged, tools))
            .catch((err) => console.warn('[mcp] refreshTools after list_changed failed:', err?.message ?? err))
        }
        break
      case 'notifications/resources/list_changed':
        safeCall(o.onResourcesChanged, { serverName: this._serverName })
        break
      case 'notifications/resources/updated':
        safeCall(o.onResourceUpdated, { ...params, serverName: this._serverName })
        break
      case 'notifications/prompts/list_changed':
        safeCall(o.onPromptsChanged, { serverName: this._serverName })
        break
      case 'notifications/elicitation/complete': {
        const waiters = this._elicitationWaiters.get(params.elicitationId)
        if (waiters) for (const w of waiters) w()
        safeCall(o.onElicitationComplete, { ...params, serverName: this._serverName })
        break
      }
      case 'notifications/tasks/status': {
        const waiters = this._taskWaiters.get(params.taskId)
        if (waiters) for (const w of waiters) w(params)
        safeCall(o.onTaskStatus, { ...params, serverName: this._serverName })
        break
      }
      default:
        // 规范允许服务端发我们不认识的通知;安静忽略。
        break
    }
    safeCall(o.onNotification, msg)
  }

  _onTransportError(err) {
    if (err !== null && typeof err === 'object' && err.kind === 'malformed_frame') {
      console.warn('[mcp] malformed frame from transport; continuing')
    }
    // 其他错误:传输会随后触发 onClose(或已在 send 的返回值里报告)。
  }

  /** 传输主动断开(远端退出 / 网络断)。显式 close() 不走这里。 */
  _handleTransportClose(reason) {
    if (this._state === 'closed') return
    this._transitionTo('closed')
    this._stopKeepalive()
    this._abortInbound()

    const err = new MCPClosedError('MCP client is closed', {
      reason: typeof reason?.kind === 'string' ? reason.kind : undefined,
      cause: reason?.cause ?? reason,
    })
    this._rejectAllPending(err)
    safeCall(this._options?.onClose, reason)
  }

  // ─────────────────────────────────────────────────────────────────────
  // 握手与会话恢复
  // ─────────────────────────────────────────────────────────────────────

  _initializeParams() {
    return {
      protocolVersion: this._options.protocolVersion,
      clientInfo: this._options.clientInfo,
      capabilities: this._buildCapabilities(),
    }
  }

  /** 校验并落地 initialize 结果;版本不在支持列表里抛 MCPProtocolError。 */
  _applyInitializeResult(result) {
    const serverVersion = result?.protocolVersion
    const supported = new Set([...SUPPORTED_PROTOCOL_VERSIONS, this._options.protocolVersion].filter(Boolean))
    if (typeof serverVersion !== 'string' || !supported.has(serverVersion)) {
      throw new MCPProtocolError('MCP protocol version mismatch', {
        kind: 'protocol_version_mismatch',
        detail: {
          expected: this._options.protocolVersion,
          actual: typeof serverVersion === 'string' ? serverVersion : undefined,
          supported: [...supported],
        },
      })
    }
    this.protocolVersion = serverVersion
    this.serverInfo = result.serverInfo ?? null
    this.serverCapabilities = result.capabilities ?? null
    this.instructions = typeof result.instructions === 'string' ? result.instructions : null
  }

  /**
   * initialize + initialized。失败时关闭传输、状态落到 closed,并把请求级错误翻成
   * 协议级错误(超时 → `initialize_timeout`,服务端 error → `initialize_error`);
   * AbortError / MCPClosedError / MCPAuthRequiredError 原样抛。
   */
  async _performHandshake() {
    try {
      const result = await this._sendRequest('initialize', this._initializeParams(), {
        allowConnecting: true,
        timeoutMs: this._options.requestTimeoutMs,
        signal: this._options.signal,
      })
      this._applyInitializeResult(result)
      await this._sendNotification('notifications/initialized', undefined, { duringRecovery: true })
      this._transitionTo('ready')
    } catch (err) {
      let finalErr = err
      if (err instanceof MCPRequestError) {
        finalErr = err.code === TIMEOUT_ERROR_CODE
          ? new MCPProtocolError('initialize timeout', { kind: 'initialize_timeout' })
          : new MCPProtocolError('initialize error', {
            kind: 'initialize_error',
            detail: { code: err.code, message: err.message, data: err.data },
          })
      }
      await this._transport.close().catch(() => { /* ignore */ })
      if (this._state !== 'closed') this._transitionTo('closed')
      throw finalErr
    }

    // 握手后的可选动作:都不影响连接可用性。
    if (this._options.logLevel && this.serverCapabilities?.logging) {
      this.setLoggingLevel(this._options.logLevel).catch((err) => {
        console.warn('[mcp] logging/setLevel failed:', err?.message ?? err)
      })
    }
    this._startKeepalive()
  }

  /**
   * 会话失效后重新握手(单飞)。成功后恢复资源订阅与日志级别。
   *
   * @returns {Promise<void>}
   */
  _recoverSession() {
    if (this._recovering) return this._recovering
    this._recovering = (async () => {
      const result = await this._sendRequest('initialize', this._initializeParams(), {
        timeoutMs: this._options.requestTimeoutMs,
        duringRecovery: true,
      })
      this._applyInitializeResult(result)
      await this._sendNotification('notifications/initialized', undefined, { duringRecovery: true })
      this.sessionRecoveries++
      for (const uri of this._subscriptions) {
        await this._sendRequest('resources/subscribe', { uri }, {
          timeoutMs: this._options.requestTimeoutMs,
          duringRecovery: true,
        }).catch(() => { /* 订阅恢复失败不阻断 */ })
      }
      if (this._logLevel) {
        await this._sendRequest('logging/setLevel', { level: this._logLevel }, {
          timeoutMs: this._options.requestTimeoutMs,
          duringRecovery: true,
        }).catch(() => {})
      }
    })().finally(() => {
      this._recovering = null
    })
    return this._recovering
  }

  // ─────────────────────────────────────────────────────────────────────
  // 心跳
  // ─────────────────────────────────────────────────────────────────────

  /** `pingIntervalMs > 0` 时定期 ping;连续两次失败视为连接已死,关闭传输。 */
  _startKeepalive() {
    const interval = this._options.pingIntervalMs
    if (typeof interval !== 'number' || interval <= 0 || this._keepaliveTimer) return
    let failures = 0
    this._keepaliveTimer = setInterval(() => {
      if (this._state !== 'ready') return
      this.ping({ timeoutMs: Math.min(interval, this._options.requestTimeoutMs ?? interval) })
        .then(() => { failures = 0 })
        .catch(() => {
          failures++
          if (failures >= 2 && this._state === 'ready') {
            this._transport.close().catch(() => {})
            this._handleTransportClose({ kind: 'ping_timeout' })
          }
        })
    }, interval)
    this._keepaliveTimer.unref?.()
  }

  _stopKeepalive() {
    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer)
      this._keepaliveTimer = null
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // 通用请求入口
  // ─────────────────────────────────────────────────────────────────────

  _assertReady() {
    if (this._state !== 'ready') throw new MCPClosedError('MCP client is not ready')
  }

  /** 服务端没声明的能力不发请求,给出明确错误。`path` 形如 `'resources.subscribe'`。 */
  _requireCapability(path) {
    let node = this.serverCapabilities
    for (const key of path.split('.')) {
      node = node && typeof node === 'object' ? node[key] : undefined
    }
    if (node === undefined || node === null || node === false) {
      throw new MCPProtocolError(`MCP server "${this._serverName}" does not support ${path}`, {
        kind: 'capability_not_supported',
        detail: { capability: path },
      })
    }
  }

  /**
   * 发任意请求(扩展方法 / 尚未封装的方法)。
   *
   * @param {string} method
   * @param {object} [params]
   * @param {{ signal?: AbortSignal, timeoutMs?: number, onProgress?: Function }} [opts]
   */
  async request(method, params, opts = {}) {
    this._assertReady()
    return this._sendRequest(method, params, {
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? this._options.requestTimeoutMs,
      onProgress: opts.onProgress,
    })
  }

  /** 发任意通知。 */
  async notify(method, params) {
    this._assertReady()
    return this._sendNotification(method, params)
  }

  /** 自动翻页,返回 `key` 下的全部条目。 */
  async _paginate(method, key, opts = {}) {
    this._assertReady()
    const out = []
    let cursor
    for (let page = 0; page < 1000; page++) {
      const params = cursor === undefined ? undefined : { cursor }
      const result = await this._sendRequest(method, params, {
        timeoutMs: this._options.requestTimeoutMs,
        signal: opts.signal ?? this._options.signal,
      })
      if (result && Array.isArray(result[key])) out.push(...result[key])
      if (result && typeof result.nextCursor === 'string' && result.nextCursor.length > 0) {
        cursor = result.nextCursor
        continue
      }
      break
    }
    return out
  }

  /** 主动 ping,resolve 为往返毫秒数。 */
  async ping(opts = {}) {
    this._assertReady()
    const started = Date.now()
    await this._sendRequest('ping', undefined, {
      timeoutMs: opts.timeoutMs ?? this._options.requestTimeoutMs,
      signal: opts.signal,
    })
    return Date.now() - started
  }

  // ─────────────────────────────────────────────────────────────────────
  // Tools
  // ─────────────────────────────────────────────────────────────────────

  /**
   * 当前可用的 Mcp_Tool_Def 数组(缓存;并发调用复用同一次请求)。
   * @returns {Promise<object[]>}
   */
  listTools() {
    if (this._state !== 'ready') {
      return Promise.reject(new MCPClosedError('MCP client is not ready'))
    }
    if (this._toolsCache !== null) return Promise.resolve(this._toolsCache)
    if (this._toolsPromise !== null) return this._toolsPromise
    this._toolsPromise = this._fetchAndBuildTools()
      .then((tools) => {
        this._toolsCache = tools
        return tools
      })
      .finally(() => {
        this._toolsPromise = null
      })
    return this._toolsPromise
  }

  /** 绕过缓存强制刷新;每次调用都发新的 `tools/list`。 */
  refreshTools() {
    if (this._state !== 'ready') {
      return Promise.reject(new MCPClosedError('MCP client is not ready'))
    }
    this._toolsCache = null
    return this._fetchAndBuildTools().then((tools) => {
      this._toolsCache = tools
      return tools
    })
  }

  async _fetchAndBuildTools() {
    const descriptors = []
    let cursor
    while (true) {
      const params = cursor === undefined ? undefined : { cursor }
      const result = await this._sendRequest('tools/list', params, {
        timeoutMs: this._options.requestTimeoutMs,
        signal: this._options.signal,
      })
      if (result != null && Array.isArray(result.tools)) {
        for (const descriptor of result.tools) descriptors.push(descriptor)
      }
      if (result != null && typeof result.nextCursor === 'string' && result.nextCursor.length > 0) {
        cursor = result.nextCursor
        continue
      }
      break
    }

    this._descriptors = new Map(descriptors.filter((d) => d && typeof d.name === 'string').map((d) => [d.name, d]))
    const pairs = assignUniqueNames(this._serverName, descriptors)
    return pairs.map(({ namespaced, descriptor }) => this._buildToolDef(namespaced, descriptor))
  }

  /**
   * 单个 MCP 工具描述 → Agent 能直接用的 Tool_Def。
   * 官方 metadata 以非枚举属性挂在 toolDef 上(不进 `Object.keys` / `formatToolsForOpenAI`)。
   */
  _buildToolDef(namespaced, descriptor) {
    const metadata = {
      serverName: this._serverName,
      rawName: descriptor.name,
      rawDescription: descriptor.description ?? '',
      title: descriptor.title,
      icons: descriptor.icons,
      outputSchema: descriptor.outputSchema,
      execution: descriptor.execution,
      annotations: descriptor.annotations,
    }
    const toolDef = {
      name: namespaced,
      description: describeMcpToolForModel({
        name: namespaced,
        description: descriptor.description ?? '',
        ...metadata,
      }),
      parameters: descriptor.inputSchema,
      execute: (args, ctx) => this._executeTool(descriptor.name, args, ctx),
    }
    return attachMcpToolMetadata(toolDef, metadata)
  }

  /**
   * 调工具,返回**原始** CallToolResult。
   *
   * - 总是带进度 token:服务端报进度时按进度重置超时,长任务不会被固定超时误杀;
   * - 工具声明 `execution.taskSupport: 'required'`(或 'optional' 且 `opts.task` /
   *   `options.preferTasks`)且服务端支持 tasks 时,以 task 方式调用并轮询到结束,
   *   返回最终结果(规范 2025-11-25,实验特性)。
   *
   * @param {string} name   服务端原始工具名
   * @param {object} [args]
   * @param {{ signal?: AbortSignal, onProgress?: Function, task?: boolean, timeoutMs?: number }} [opts]
   * @returns {Promise<object>}
   */
  async callTool(name, args, opts = {}) {
    this._assertReady()
    if (opts.signal?.aborted) throw makeAbortError()

    const descriptor = this._descriptors.get(name)
    const taskSupport = descriptor?.execution?.taskSupport
    const serverTasks = Boolean(this.serverCapabilities?.tasks?.requests?.tools?.call)
    const useTask = serverTasks && (taskSupport === 'required'
      || (taskSupport === 'optional' && (opts.task ?? this._options.preferTasks) === true))

    const params = { name, arguments: args ?? {} }
    if (useTask) {
      params.task = typeof this._options.taskTtlMs === 'number' ? { ttl: this._options.taskTtlMs } : {}
    }

    const token = `progress-${this._nextProgressToken++}`
    const globalProgress = this._options.onProgress
    const onProgress = (p) => {
      safeCall(opts.onProgress, p)
      safeCall(globalProgress, { ...p, serverName: this._serverName, toolName: name })
    }

    try {
      const result = await this._sendRequest('tools/call', params, {
        signal: opts.signal,
        timeoutMs: opts.timeoutMs ?? this._options.requestTimeoutMs,
        toolName: name,
        onProgress,
        progressToken: token,
        keepProgressListener: useTask,
      })
      if (isCreateTaskResult(result)) {
        // task 期间的进度沿用同一个 token(规范:token 在 task 生命周期内有效)。
        this._progress.set(token, { onProgress })
        return await this._awaitTask(result.task, { signal: opts.signal, toolName: name })
      }
      return result
    } finally {
      this._progress.delete(token)
    }
  }

  /**
   * `Mcp_Tool_Def.execute` 的实现:callTool + outputSchema 校验 + 归一化。
   * URL 模式 elicitation(`-32042`)在宿主支持时自动走一遍再重试,否则把链接交给模型转告用户。
   *
   * @returns {Promise<string|object>}
   */
  async _executeTool(rawName, args, ctx = {}) {
    if (this._state !== 'ready') {
      throw new MCPClosedError('MCP client is not ready')
    }
    if (ctx?.signal?.aborted) throw makeAbortError()

    let result
    try {
      result = await this.callTool(rawName, args, { signal: ctx?.signal, onProgress: ctx?.onProgress })
    } catch (err) {
      if (err instanceof MCPRequestError && err.code === MCP_ERROR_CODES.URL_ELICITATION_REQUIRED) {
        const handled = await this._handleUrlElicitationRequired(err, ctx)
        if (handled) {
          result = await this.callTool(rawName, args, { signal: ctx?.signal, onProgress: ctx?.onProgress })
        } else {
          return describeUrlElicitations(rawName, err)
        }
      } else {
        throw err
      }
    }

    const invalid = this._checkStructuredContent(rawName, result)
    if (invalid) return invalid
    return normalizeCallToolResult(result, rawName)
  }

  /** 按工具的 outputSchema 校验 structuredContent;不合格返回给模型的错误文本。 */
  _checkStructuredContent(rawName, result) {
    if (this._options.validateStructuredContent === false) return null
    const schema = this._descriptors.get(rawName)?.outputSchema
    if (!schema || !result || result.isError === true) return null
    if (result.structuredContent === undefined || result.structuredContent === null) {
      return `Error from MCP tool "${rawName}": the tool declares an outputSchema but returned no structuredContent`
    }
    const check = validateJsonSchema(schema, result.structuredContent)
    if (check.valid) return null
    return `Error from MCP tool "${rawName}": structuredContent does not match the declared outputSchema (${formatSchemaErrors(check.errors)})`
  }

  /**
   * 处理工具返回的 `-32042`:逐个把 URL 交给宿主的 elicitation 处理器,等服务端发
   * `notifications/elicitation/complete`。全部完成返回 true(调用方重试工具)。
   */
  async _handleUrlElicitationRequired(err, ctx) {
    const list = Array.isArray(err?.data?.elicitations) ? err.data.elicitations : []
    if (list.length === 0 || typeof this._options.elicitation !== 'function' || !this._elicitationModes().includes('url')) {
      return false
    }
    for (const item of list) {
      if (!item || typeof item.url !== 'string') return false
      const waitComplete = typeof item.elicitationId === 'string'
        ? this.waitForElicitationComplete(item.elicitationId, { signal: ctx?.signal })
        : Promise.resolve()
      const res = await this._options.elicitation(
        { mode: 'url', ...item },
        { signal: ctx?.signal, requestId: null, serverName: this._serverName },
      )
      if (res?.action !== 'accept') return false
      await waitComplete
    }
    return true
  }

  /**
   * 等某个 URL 模式 elicitation 的完成通知。
   *
   * @param {string} elicitationId
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts]
   */
  waitForElicitationComplete(elicitationId, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000
    return new Promise((resolve, reject) => {
      let set = this._elicitationWaiters.get(elicitationId)
      if (!set) {
        set = new Set()
        this._elicitationWaiters.set(elicitationId, set)
      }
      const cleanup = () => {
        clearTimeout(timer)
        set.delete(done)
        if (set.size === 0) this._elicitationWaiters.delete(elicitationId)
        opts.signal?.removeEventListener?.('abort', onAbort)
      }
      const done = () => { cleanup(); resolve() }
      const onAbort = () => { cleanup(); reject(makeAbortError()) }
      const timer = setTimeout(() => {
        cleanup()
        reject(new MCPRequestError(`timeout waiting for elicitation ${elicitationId}`, { code: TIMEOUT_ERROR_CODE }))
      }, timeoutMs)
      set.add(done)
      opts.signal?.addEventListener?.('abort', onAbort, { once: true })
    })
  }

  // ─────────────────────────────────────────────────────────────────────
  // Tasks(2025-11-25,实验特性)
  // ─────────────────────────────────────────────────────────────────────

  /**
   * 轮询 task 到终态(或 input_required),再取 `tasks/result`。
   * 外部取消 → `tasks/cancel` 后抛 AbortError。
   */
  async _awaitTask(task, { signal, toolName } = {}) {
    const taskId = task.taskId
    const deadline = Date.now() + (this._options.taskTimeoutMs ?? 30 * 60 * 1000)
    let current = task
    const cancelRemote = () => {
      this._sendRequest('tasks/cancel', { taskId }, { timeoutMs: this._options.requestTimeoutMs }).catch(() => {})
    }

    while (!TERMINAL_TASK_STATUSES.has(current.status) && current.status !== 'input_required') {
      if (signal?.aborted) {
        cancelRemote()
        throw makeAbortError()
      }
      if (Date.now() > deadline) {
        cancelRemote()
        throw new MCPRequestError(`timeout: task ${taskId}`, { code: TIMEOUT_ERROR_CODE, toolName })
      }
      const interval = typeof current.pollInterval === 'number' && current.pollInterval > 0
        ? current.pollInterval
        : (this._options.taskPollIntervalMs ?? 1000)
      const pushed = await this._waitTaskSignal(taskId, Math.min(interval, Math.max(0, deadline - Date.now())), signal)
      if (signal?.aborted) {
        cancelRemote()
        throw makeAbortError()
      }
      current = pushed && typeof pushed.status === 'string' ? { ...current, ...pushed } : await this.getTask(taskId, { signal })
    }

    // 终态或 input_required 都去取结果:后者由服务端借 tasks/result 的流发来 elicitation /
    // sampling 请求,处理完后同一个请求继续阻塞到任务结束。
    return this._sendRequest('tasks/result', { taskId }, {
      signal,
      timeoutMs: Math.max(this._options.requestTimeoutMs ?? 60000, deadline - Date.now()),
      toolName,
    })
  }

  _waitTaskSignal(taskId, ms, signal) {
    return new Promise((resolve) => {
      let set = this._taskWaiters.get(taskId)
      if (!set) {
        set = new Set()
        this._taskWaiters.set(taskId, set)
      }
      const finish = (value) => {
        clearTimeout(timer)
        set.delete(onStatus)
        if (set.size === 0) this._taskWaiters.delete(taskId)
        signal?.removeEventListener?.('abort', onAbort)
        resolve(value)
      }
      const onStatus = (params) => finish(params)
      const onAbort = () => finish(null)
      const timer = setTimeout(() => finish(null), ms)
      set.add(onStatus)
      signal?.addEventListener?.('abort', onAbort, { once: true })
    })
  }

  async getTask(taskId, opts = {}) {
    this._assertReady()
    return this._sendRequest('tasks/get', { taskId }, { signal: opts.signal, timeoutMs: this._options.requestTimeoutMs })
  }

  async getTaskResult(taskId, opts = {}) {
    this._assertReady()
    return this._sendRequest('tasks/result', { taskId }, { signal: opts.signal, timeoutMs: opts.timeoutMs ?? this._options.requestTimeoutMs })
  }

  async listTasks(opts = {}) {
    this._requireCapability('tasks.list')
    return this._paginate('tasks/list', 'tasks', opts)
  }

  async cancelTask(taskId, opts = {}) {
    this._assertReady()
    return this._sendRequest('tasks/cancel', { taskId }, { signal: opts.signal, timeoutMs: this._options.requestTimeoutMs })
  }

  // ─────────────────────────────────────────────────────────────────────
  // Resources
  // ─────────────────────────────────────────────────────────────────────

  async listResources(opts = {}) {
    this._assertReady()
    this._requireCapability('resources')
    return this._paginate('resources/list', 'resources', opts)
  }

  async listResourceTemplates(opts = {}) {
    this._assertReady()
    this._requireCapability('resources')
    return this._paginate('resources/templates/list', 'resourceTemplates', opts)
  }

  /** @returns {Promise<{ contents: object[] }>} */
  async readResource(uri, opts = {}) {
    this._assertReady()
    this._requireCapability('resources')
    return this._sendRequest('resources/read', { uri: String(uri) }, {
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? this._options.requestTimeoutMs,
    })
  }

  async subscribeResource(uri, opts = {}) {
    this._assertReady()
    this._requireCapability('resources.subscribe')
    await this._sendRequest('resources/subscribe', { uri: String(uri) }, {
      signal: opts.signal,
      timeoutMs: this._options.requestTimeoutMs,
    })
    this._subscriptions.add(String(uri))
  }

  async unsubscribeResource(uri, opts = {}) {
    this._assertReady()
    this._requireCapability('resources.subscribe')
    this._subscriptions.delete(String(uri))
    await this._sendRequest('resources/unsubscribe', { uri: String(uri) }, {
      signal: opts.signal,
      timeoutMs: this._options.requestTimeoutMs,
    })
  }

  // ─────────────────────────────────────────────────────────────────────
  // Prompts / completion / logging / roots
  // ─────────────────────────────────────────────────────────────────────

  async listPrompts(opts = {}) {
    this._assertReady()
    this._requireCapability('prompts')
    return this._paginate('prompts/list', 'prompts', opts)
  }

  /**
   * @param {string} name
   * @param {Record<string, unknown>} [args]  值会转成字符串(规范要求 prompt 参数是字符串)
   * @returns {Promise<{ description?: string, messages: object[] }>}
   */
  async getPrompt(name, args = {}, opts = {}) {
    this._assertReady()
    this._requireCapability('prompts')
    const stringArgs = {}
    for (const [k, v] of Object.entries(args ?? {})) {
      if (v !== undefined && v !== null) stringArgs[k] = String(v)
    }
    return this._sendRequest('prompts/get', { name, arguments: stringArgs }, {
      signal: opts.signal,
      timeoutMs: this._options.requestTimeoutMs,
    })
  }

  /**
   * 参数补全。`ref` 为 `{ type: 'ref/prompt', name }` 或 `{ type: 'ref/resource', uri }`。
   *
   * @returns {Promise<{ values: string[], total?: number, hasMore?: boolean }>}
   */
  async complete(ref, argument, context, opts = {}) {
    this._assertReady()
    this._requireCapability('completions')
    const params = { ref, argument }
    if (context && typeof context === 'object') {
      params.context = context.arguments ? context : { arguments: context }
    }
    const result = await this._sendRequest('completion/complete', params, {
      signal: opts.signal,
      timeoutMs: this._options.requestTimeoutMs,
    })
    return result?.completion ?? { values: [] }
  }

  async setLoggingLevel(level) {
    this._assertReady()
    this._requireCapability('logging')
    if (!MCP_LOG_LEVELS.includes(level)) {
      throw new TypeError(`setLoggingLevel: level must be one of ${MCP_LOG_LEVELS.join(', ')}`)
    }
    await this._sendRequest('logging/setLevel', { level }, { timeoutMs: this._options.requestTimeoutMs })
    this._logLevel = level
  }

  /**
   * 更新 roots 并通知服务端(`notifications/roots/list_changed`)。
   * 只有握手时声明过 roots 能力(构造时给了 `roots`)才会发通知。
   */
  async setRoots(roots) {
    const declared = this._options.roots !== undefined
    this._options.roots = roots
    if (declared && this._state === 'ready') {
      await this._sendNotification('notifications/roots/list_changed')
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // 关闭
  // ─────────────────────────────────────────────────────────────────────

  /**
   * 幂等关闭;同步 reject 全部在途请求,中止入站处理器。
   * 不调用 `options.onClose`(那只用于传输主动断开)。
   */
  close() {
    if (this._closePromise) return this._closePromise
    if (this._state === 'closed') {
      this._closePromise = Promise.resolve()
      return this._closePromise
    }
    if (this._state === 'ready') this._transitionTo('closing')

    this._stopKeepalive()
    this._abortInbound()
    this._rejectAllPending(new MCPClosedError('MCP client is closed'))

    this._closePromise = Promise.resolve()
      .then(() => this._transport.close())
      .catch(() => { /* 正在拆除会话,失败无可操作 */ })
      .then(() => {
        if (this._state !== 'closed') this._transitionTo('closed')
      })
    return this._closePromise
  }

  // ─────────────────────────────────────────────────────────────────────
  // 内部工具
  // ─────────────────────────────────────────────────────────────────────

  _cleanupPending(entry) {
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    if (entry.signal && entry.onAbort) {
      try { entry.signal.removeEventListener('abort', entry.onAbort) } catch { /* ignore */ }
      entry.onAbort = undefined
    }
    if (entry.progressToken !== undefined && !entry.keepProgressListener) {
      const listener = this._progress.get(entry.progressToken)
      if (listener && listener.pendingId === entry.id) this._progress.delete(entry.progressToken)
    }
    this._pending.delete(entry.id)
  }

  _rejectAllPending(reason) {
    if (this._pending.size === 0) return
    const entries = Array.from(this._pending.values())
    for (const entry of entries) {
      this._cleanupPending(entry)
      try { entry.reject(reason) } catch { /* ignore */ }
    }
  }

  _abortInbound() {
    for (const controller of this._inbound.values()) {
      try { controller.abort() } catch { /* ignore */ }
    }
    this._inbound.clear()
  }
}

// ─────────────────────────────────────────────────────────────────────────────

function makeAbortError() {
  const err = new Error('aborted')
  err.name = 'AbortError'
  return err
}

function requestError(code, message, data) {
  const err = new Error(message)
  err.code = code
  if (data !== undefined) err.data = data
  return err
}

function isSessionExpired(err) {
  return Boolean(err) && err.code === 'MCP_SESSION_EXPIRED'
}

function isCreateTaskResult(result) {
  return Boolean(result) && typeof result === 'object'
    && result.task && typeof result.task === 'object' && typeof result.task.taskId === 'string'
    && !Array.isArray(result.content)
}

function safeCall(fn, ...args) {
  if (typeof fn !== 'function') return
  try {
    const r = fn(...args)
    if (r && typeof r.catch === 'function') r.catch((err) => console.warn('[mcp] callback rejected:', err?.message ?? err))
  } catch (err) {
    console.warn('[mcp] callback threw:', err?.message ?? err)
  }
}

/**
 * roots 归一化:字符串当路径或 URI;绝对路径转成 `file://` URI(规范要求 file 协议)。
 *
 * @param {unknown} raw
 * @returns {Array<{ uri: string, name?: string }>}
 */
export function normalizeRoots(raw) {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : []
  const out = []
  for (const item of list) {
    const root = typeof item === 'string' ? { uri: item } : item && typeof item === 'object' ? { ...item } : null
    if (!root || typeof root.uri !== 'string' || root.uri.length === 0) continue
    root.uri = toFileUri(root.uri)
    out.push(root)
  }
  return out
}

function toFileUri(value) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value
  let path = value.replace(/\\/g, '/')
  if (/^[a-zA-Z]:\//.test(path)) path = '/' + path // Windows 盘符
  return 'file://' + encodeURI(path).replace(/[?#]/g, encodeURIComponent)
}

/** 宿主不支持 URL 模式 elicitation 时,把链接写成给模型看的说明。 */
function describeUrlElicitations(rawName, err) {
  const list = Array.isArray(err?.data?.elicitations) ? err.data.elicitations : []
  const lines = list
    .filter((e) => e && typeof e.url === 'string')
    .map((e) => `- ${e.message ? `${e.message}: ` : ''}${e.url}`)
  return `Error from MCP tool "${rawName}": the user must complete an action in the browser before this tool can run.`
    + (lines.length ? ` Ask the user to open:\n${lines.join('\n')}\nThen retry the tool.` : '')
}
