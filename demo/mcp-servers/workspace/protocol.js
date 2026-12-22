/**
 * 与传输无关的 MCP 会话：生命周期、方法分发、服务器→客户端请求、取消、日志、订阅、任务。
 *
 * 传输层（stdio / Streamable HTTP / 旧版 SSE）只需要：
 *   session.attach({ send(message, { relatedRequestId }), drop?(requestId) })
 *   session.handle(message)          —— 每收到一条 JSON-RPC 消息调用一次
 *   session.close()                  —— 连接或会话结束时调用
 *
 * `relatedRequestId` 告诉传输层这条消息属于哪个客户端请求（HTTP 据此选择 SSE 流）；
 * undefined 表示与任何请求无关（列表变化、资源更新、任务状态等）。
 * `drop(requestId)` 表示该请求被取消、不会再有响应，传输层可以收尾对应的流。
 */
import {
  AbortedError, ErrorCode, LATEST_PROTOCOL_VERSION, RELATED_TASK_META_KEY, RpcError,
  SUPPORTED_PROTOCOL_VERSIONS, classify, isObject, paginate, sleep, toRpcErrorObject, validateArgs,
} from './jsonrpc.js'
import { ALL_TOOLS } from './tools.js'
import {
  PROMPTS, RESOURCE_TEMPLATES, completeArgument, getPrompt, listResources, parseUri, readResource,
} from './catalog.js'
import { TaskManager } from './tasks.js'

export const LOG_LEVELS = ['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency']

export const SERVER_INFO = {
  name: 'team-workspace',
  title: '团队知识库',
  version: '1.0.0',
  description: '演示用的团队知识库 MCP 服务：检索、阅读、整理工程笔记。',
}

export const INSTRUCTIONS = [
  '「团队知识库」收录了团队的工程笔记（入职、发布、值班、架构、复盘等），可以检索、阅读、新建和整理笔记。',
  '笔记编号形如 n-001，全文也可以通过资源 note://n-001 读取，按标签浏览用 note://tag/{标签}。',
  '新建、删除等写操作会先请用户确认，用户拒绝后请不要重复调用。',
].join('')

export const SERVER_CAPABILITIES = {
  tools: { listChanged: true },
  resources: { subscribe: true, listChanged: true },
  prompts: { listChanged: true },
  completions: {},
  logging: {},
  tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
}

const TOOLS_PAGE = 8
const RESOURCES_PAGE = 5
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000

const text = t => ({ type: 'text', text: t })

function requireString(params, key) {
  const v = params[key]
  if (typeof v !== 'string' || v === '') throw new RpcError(ErrorCode.InvalidParams, `${key} 必须是非空字符串`)
  return v
}

export function createWorkspaceProtocol(options) {
  return new WorkspaceSession(options)
}

export class WorkspaceSession {
  /**
   * @param {object} options
   * @param {ReturnType<import('./data.js').createStore>} options.store
   * @param {'stdio'|'http'|'sse'} [options.kind]  决定可见工具（connect_calendar 仅 HTTP）
   * @param {{ begin(session): {elicitationId:string,url:string}, wait(eid, opts): Promise<string> }} [options.connect]
   * @param {number} [options.timeScale]  长任务耗时倍率，测试可调小
   * @param {(line: string) => void} [options.log]  服务端诊断日志（stderr）
   * @param {number} [options.requestTimeoutMs]  服务器→客户端请求的超时
   */
  constructor({ store, kind = 'stdio', connect = null, timeScale = 1, log, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }) {
    this.store = store
    this.kind = kind
    this.timeScale = timeScale
    this.requestTimeoutMs = requestTimeoutMs
    this._connect = connect
    this._log = typeof log === 'function' ? log : () => {}
    this._transport = null

    this.initialized = false
    this.ready = false
    this.closed = false
    this.protocolVersion = null
    this.clientCapabilities = {}
    this.clientInfo = null
    this.logLevel = 'info'
    this.adminEnabled = false
    this.calendarConnected = false

    this._inflight = new Map()
    this._outstanding = new Map()
    this._nextId = 0
    this._subscriptions = new Map()
    this._tasks = new TaskManager({ notify: (method, params) => this._notify(method, params) })
    this._unsubscribeStore = store.onChange(event => this._onStoreChange(event))

    this._handlers = {
      'logging/setLevel': p => this._setLevel(p),
      'tools/list': p => this._listTools(p),
      'tools/call': (p, rc) => this._callTool(p, rc),
      'resources/list': p => {
        const { page, nextCursor } = paginate(listResources(this.store), p.cursor, RESOURCES_PAGE, 'resources')
        return { resources: page, ...(nextCursor && { nextCursor }) }
      },
      'resources/templates/list': p => {
        const { page, nextCursor } = paginate(RESOURCE_TEMPLATES, p.cursor, RESOURCES_PAGE, 'templates')
        return { resourceTemplates: page, ...(nextCursor && { nextCursor }) }
      },
      'resources/read': p => ({ contents: readResource(this.store, requireString(p, 'uri')) }),
      'resources/subscribe': p => this._subscribe(requireString(p, 'uri')),
      'resources/unsubscribe': p => {
        const parsed = parseUri(requireString(p, 'uri'))
        if (parsed) this._subscriptions.delete(parsed.key)
        return {}
      },
      'prompts/list': p => {
        const { page, nextCursor } = paginate(PROMPTS, p.cursor, RESOURCES_PAGE, 'prompts')
        return { prompts: page, ...(nextCursor && { nextCursor }) }
      },
      'prompts/get': p => getPrompt(this.store, requireString(p, 'name'), p.arguments ?? {}),
      'completion/complete': p => ({ completion: completeArgument(this.store, p.ref, p.argument) }),
      'tasks/get': p => this._tasks.get(p.taskId),
      'tasks/result': (p, rc) => this._tasks.result(p.taskId, rc.signal),
      'tasks/list': p => this._tasks.list(p.cursor),
      'tasks/cancel': p => this._tasks.cancel(p.taskId),
    }
  }

  attach(transport) {
    this._transport = transport
  }

  // ==================== 入站 ====================

  handle(message) {
    if (this.closed) return
    const type = classify(message)
    if (type === 'request') return this._onRequest(message)
    if (type === 'notification') return this._onNotification(message)
    if (type === 'response') return this._onResponse(message)
    const id = isObject(message) && (typeof message.id === 'string' || typeof message.id === 'number') ? message.id : undefined
    this._send({
      jsonrpc: '2.0',
      ...(id !== undefined && { id }),
      error: { code: ErrorCode.InvalidRequest, message: '不是合法的 JSON-RPC 2.0 消息' },
    })
  }

  _onRequest(msg) {
    const { id, method } = msg
    const params = msg.params ?? {}
    if (method === 'ping') return this._reply(id, {})
    if (method === 'initialize') {
      // 同步处理：紧随其后的 notifications/initialized 与请求要能看到初始化后的状态
      try {
        return this._reply(id, this._initialize(params))
      } catch (err) {
        return this._replyError(id, err)
      }
    }
    if (!this.initialized) {
      return this._replyError(id, new RpcError(ErrorCode.InvalidRequest, '会话尚未初始化，请先发送 initialize 请求'))
    }
    if (!this.ready) {
      return this._replyError(id, new RpcError(ErrorCode.InvalidRequest, '尚未收到 notifications/initialized，请先完成初始化握手'))
    }
    const handler = this._handlers[method]
    if (!handler) return this._replyError(id, new RpcError(ErrorCode.MethodNotFound, `不支持的方法：${method}`))

    const ac = new AbortController()
    this._inflight.set(id, { ac, method })
    const rc = this._context(id, params, ac.signal)
    Promise.resolve()
      .then(() => handler(params, rc))
      .then(
        result => { if (!ac.signal.aborted) this._reply(id, result) },
        err => { if (!ac.signal.aborted) this._replyError(id, err) },
      )
      .finally(() => {
        if (this._inflight.get(id)?.ac === ac) this._inflight.delete(id)
      })
  }

  _onNotification(msg) {
    const params = msg.params ?? {}
    switch (msg.method) {
      case 'notifications/initialized':
        if (this.initialized) this.ready = true
        return
      case 'notifications/cancelled': {
        const entry = this._inflight.get(params.requestId)
        // initialize 不可取消；未知或已完成的请求按规范忽略
        if (!entry || entry.method === 'initialize') return
        entry.ac.abort(params.reason ?? '客户端取消了请求')
        this._inflight.delete(params.requestId)
        this._transport?.drop?.(params.requestId)
        this._emitLog('info', `请求 ${params.requestId}（${entry.method}）已被客户端取消`)
        return
      }
      case 'notifications/roots/list_changed':
        this._emitLog('info', '客户端的根目录列表已变化，下次调用 list_workspace_roots 会拿到新列表')
        return
      default:
        // notifications/progress、notifications/tasks/status 等：服务器不需要处理
    }
  }

  _onResponse(msg) {
    const entry = this._outstanding.get(msg.id)
    if (!entry) {
      this._log(`[workspace-mcp] 收到未知请求 ${JSON.stringify(msg.id)} 的响应，已忽略`)
      return
    }
    if (msg.error) entry.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data))
    else entry.resolve(msg.result ?? {})
  }

  // ==================== 出站 ====================

  _send(message, meta = {}) {
    if (this.closed || !this._transport) return
    try {
      this._transport.send(message, meta)
    } catch (err) {
      this._log(`[workspace-mcp] 发送失败：${err?.message ?? err}`)
    }
  }

  _reply(id, result) {
    this._send({ jsonrpc: '2.0', id, result })
  }

  _replyError(id, err) {
    if (!(err instanceof RpcError)) this._log(`[workspace-mcp] 处理请求出错：${err?.stack ?? err}`)
    this._send({ jsonrpc: '2.0', id, error: toRpcErrorObject(err) })
  }

  /** 与请求无关的通知（走 HTTP 的独立 GET 流）。 */
  _notify(method, params) {
    if (!this.initialized) return
    this._send({ jsonrpc: '2.0', method, ...(params !== undefined && { params }) })
  }

  /** 供传输层使用的公开版本（如 URL 征询完成通知）。 */
  notify(method, params) {
    this._notify(method, params)
  }

  _emitLog(level, data, { relatedRequestId, signal, meta } = {}) {
    if (!this.initialized || signal?.aborted) return
    if (LOG_LEVELS.indexOf(level) < LOG_LEVELS.indexOf(this.logLevel)) return
    this._send(
      { jsonrpc: '2.0', method: 'notifications/message', params: { level, logger: 'workspace', data, ...meta } },
      { relatedRequestId },
    )
  }

  /** 服务器→客户端请求。客户端回 error 时以 RpcError 拒绝；超时或原请求取消时通知客户端取消。 */
  request(method, params, { relatedRequestId, signal, timeoutMs = this.requestTimeoutMs } = {}) {
    if (this.closed) return Promise.reject(new AbortedError('会话已关闭'))
    if (signal?.aborted) return Promise.reject(new AbortedError(signal.reason))
    const id = ++this._nextId
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this._outstanding.delete(id)
      }
      const onAbort = () => {
        cleanup()
        this._sendCancelled(id, '原请求已取消')
        reject(new AbortedError(signal.reason))
      }
      const timer = setTimeout(() => {
        cleanup()
        this._sendCancelled(id, `等待 ${method} 响应超时`, relatedRequestId)
        reject(new RpcError(ErrorCode.RequestTimeout, `客户端 ${Math.round(timeoutMs / 1000)} 秒内没有响应 ${method}`))
      }, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      this._outstanding.set(id, {
        method,
        resolve: v => { cleanup(); resolve(v) },
        reject: e => { cleanup(); reject(e) },
      })
      this._send({ jsonrpc: '2.0', id, method, ...(params !== undefined && { params }) }, { relatedRequestId })
    })
  }

  _sendCancelled(requestId, reason, relatedRequestId) {
    this._send(
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason } },
      { relatedRequestId },
    )
  }

  /**
   * 单个请求的上下文。taskId 存在时为任务的后台上下文：消息与原请求无关，
   * 并在 _meta 中带上 related-task。
   */
  _context(id, params, signal, { taskId, onProgress } = {}) {
    const progressToken = params?._meta?.progressToken
    const relatedRequestId = taskId ? undefined : id
    const meta = taskId ? { _meta: { [RELATED_TASK_META_KEY]: { taskId } } } : undefined
    return {
      id,
      signal,
      taskId,
      progress: (progress, total, message) => {
        onProgress?.(message)
        if (progressToken === undefined || signal.aborted) return
        this._send({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken, progress, total, ...(message && { message }), ...meta },
        }, { relatedRequestId })
      },
      log: (level, data) => this._emitLog(level, data, { relatedRequestId, signal, meta }),
      request: (method, p, opts = {}) => this.request(method, p, { ...opts, relatedRequestId, signal }),
    }
  }

  // ==================== 生命周期 ====================

  _initialize(params) {
    if (this.initialized) throw new RpcError(ErrorCode.InvalidRequest, '会话已经初始化过')
    const { protocolVersion, capabilities, clientInfo } = params
    if (typeof protocolVersion !== 'string') throw new RpcError(ErrorCode.InvalidParams, 'protocolVersion 必须是字符串')
    if (capabilities !== undefined && !isObject(capabilities)) throw new RpcError(ErrorCode.InvalidParams, 'capabilities 必须是对象')
    if (clientInfo !== undefined && !isObject(clientInfo)) throw new RpcError(ErrorCode.InvalidParams, 'clientInfo 必须是对象')
    this.protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion) ? protocolVersion : LATEST_PROTOCOL_VERSION
    this.clientCapabilities = capabilities ?? {}
    this.clientInfo = clientInfo ?? null
    this.initialized = true
    const who = clientInfo?.name ? `${clientInfo.name}${clientInfo.version ? ` ${clientInfo.version}` : ''}` : '未知客户端'
    this._log(`[workspace-mcp] ${who} 已连接（${this.kind}，协议 ${this.protocolVersion}）`)
    return {
      protocolVersion: this.protocolVersion,
      capabilities: SERVER_CAPABILITIES,
      serverInfo: SERVER_INFO,
      instructions: INSTRUCTIONS,
    }
  }

  _setLevel(params) {
    if (!LOG_LEVELS.includes(params.level)) {
      throw new RpcError(ErrorCode.InvalidParams, `level 只能取 ${LOG_LEVELS.join(' / ')}`)
    }
    this.logLevel = params.level
    return {}
  }

  _subscribe(uri) {
    const parsed = parseUri(uri)
    if (!parsed) throw new RpcError(ErrorCode.ResourceNotFound, `资源不存在：${uri}`, { uri })
    this._subscriptions.set(parsed.key, uri)
    return {}
  }

  _onStoreChange({ type, note }) {
    if (!this.ready || this.closed) return
    this._notify('notifications/resources/list_changed')
    const keys = [`note://${note.id}`, ...note.tags.map(t => `note://tag/${t}`)]
    for (const key of keys) {
      const uri = this._subscriptions.get(key)
      if (uri) this._notify('notifications/resources/updated', { uri })
    }
    this._log(`[workspace-mcp] 笔记 ${note.id} ${type === 'created' ? '已创建' : '已删除'}`)
  }

  // ==================== 工具 ====================

  visibleTools() {
    return ALL_TOOLS.filter(t => {
      if (t.modes && (!t.modes.includes(this.kind) || !this._connect)) return false
      if (t.admin && !this.adminEnabled) return false
      return true
    })
  }

  _listTools(params) {
    const { page, nextCursor } = paginate(this.visibleTools().map(t => t.def), params.cursor, TOOLS_PAGE, 'tools')
    return { tools: page, ...(nextCursor && { nextCursor }) }
  }

  enableAdminTools() {
    if (this.adminEnabled) return
    this.adminEnabled = true
    this._notify('notifications/tools/list_changed')
  }

  _toolContext(rc) {
    const session = this
    return {
      store: this.store,
      signal: rc.signal,
      taskId: rc.taskId,
      delay: ms => sleep(ms * this.timeScale, rc.signal),
      progress: rc.progress,
      log: rc.log,
      request: rc.request,
      client: { capabilities: this.clientCapabilities, info: this.clientInfo },
      session: {
        get adminEnabled() { return session.adminEnabled },
        get calendarConnected() { return session.calendarConnected },
        enableAdminTools: () => session.enableAdminTools(),
      },
      connect: this._connect
        ? { begin: () => this._connect.begin(this), wait: (eid, opts) => this._connect.wait(eid, opts) }
        : null,
    }
  }

  async _callTool(params, rc) {
    const name = requireString(params, 'name')
    const tool = this.visibleTools().find(t => t.def.name === name)
    if (!tool) throw new RpcError(ErrorCode.InvalidParams, `未知的工具：${name}`)
    const args = params.arguments ?? {}
    const taskSupport = tool.def.execution?.taskSupport ?? 'forbidden'
    const taskParams = params.task

    if (taskParams !== undefined) {
      if (!isObject(taskParams)) throw new RpcError(ErrorCode.InvalidParams, 'task 必须是对象')
      if (taskSupport === 'forbidden') {
        throw new RpcError(ErrorCode.MethodNotFound, `工具 ${name} 不支持以任务方式调用`)
      }
    } else if (taskSupport === 'required') {
      throw new RpcError(ErrorCode.MethodNotFound, `工具 ${name} 只能以任务方式调用（execution.taskSupport 为 required）`)
    }

    // 2025-11-25 起参数校验失败属于工具执行错误（isError），不是协议错误
    const errors = validateArgs(tool.def.inputSchema, args)
    const invalid = errors.length ? { content: [text(`参数校验失败：${errors.join('；')}`)], isError: true } : null
    if (!invalid) {
      rc.log('info', `调用工具 ${name}：${tool.describe(args)}`)
      rc.log('debug', { tool: name, arguments: args, task: taskParams !== undefined })
    }

    if (taskParams !== undefined) {
      return this._tasks.start(taskParams, ({ taskId, signal, setStatusMessage }) => {
        if (invalid) return invalid
        const bg = this._context(rc.id, params, signal, { taskId, onProgress: setStatusMessage })
        return this._runTool(tool, args, bg)
      }, { immediateResponse: `「${tool.def.title}」已在后台开始执行，完成后可通过 tasks/result 取回结果。` })
    }
    if (invalid) return invalid
    return this._runTool(tool, args, rc)
  }

  async _runTool(tool, args, rc) {
    try {
      return await tool.run(args, this._toolContext(rc))
    } catch (err) {
      if (err instanceof RpcError || err instanceof AbortedError || rc.signal.aborted) throw err
      this._log(`[workspace-mcp] 工具 ${tool.def.name} 执行失败：${err?.stack ?? err}`)
      rc.log('error', `工具 ${tool.def.name} 执行失败：${err?.message ?? err}`)
      return { content: [text(`工具执行失败：${err?.message ?? err}`)], isError: true }
    }
  }

  // ==================== 关闭 ====================

  close(reason = '会话已关闭') {
    if (this.closed) return
    this.closed = true
    for (const { ac } of this._inflight.values()) ac.abort(reason)
    this._inflight.clear()
    for (const entry of [...this._outstanding.values()]) entry.reject(new AbortedError(reason))
    this._tasks.closeAll()
    this._unsubscribeStore()
    this._connect?.forget?.(this)
    this._transport = null
  }
}
