/**
 * MCPManager —— 按配置管理多个 MCP 服务端:连接、鉴权、断线重连、工具汇总与审批。
 *
 * ```js
 * const mcp = new MCPManager({ servers: readmeMarkdownOrJson })
 * await mcp.connectAll()            // 单个服务端失败不影响其他,状态见 mcp.status()
 * const tools = mcp.getTools()      // 形状与 defineTool 一致,可直接给 Agent
 * ```
 *
 * 也可以直接 `new Agent({ mcpServers: config })`,Agent 内部持有一个 MCPManager。
 *
 * 状态:`disabled` | `connecting` | `connected` | `auth_required` | `failed` |
 * `reconnecting` | `closed`。
 *
 * 鉴权:远程服务端默认带一个 OAuth provider(没有 token 时它什么都不做,对不需要鉴权的
 * 服务端无影响)。需要用户授权时状态变为 `auth_required`,`authorizationUrl` 给出授权页;
 * 宿主拿到回调后调 `finishAuth(name, callbackUrl)`。配置 `oauth.loopback: true`(Node)
 * 时由管理器在本机起回调监听,用户在浏览器点完"允许"即自动完成并连上。
 *
 * 审批:`approval.approve({ serverName, toolName, rawName, args, annotations })` 返回 false
 * 即拒绝该次调用;`approval.policy` 决定哪些调用要问(`'destructive'` 按 annotations:
 * 只读工具不问,没标注的按规范默认值视为可能有破坏性)。条目上的 `trust: true` /
 * `autoApprove: [...]` 豁免。
 */

import { createMCPClient, finishMcpAuth } from './index.js'
import { parseMcpConfig } from './config.js'
import { MCPAuthRequiredError, MCPConfigError } from './errors.js'
import { attachMcpToolMetadata, readMcpToolMetadata } from './metadata.js'
import { normalizeReadResourceResult } from './normalize.js'
import { MCP_AUTH_KEY_PREFIX } from './auth/storage.js'

const REMOTE_TRANSPORTS = new Set(['http', 'streamable-http', 'sse', 'auto'])

/** 资源 / 提示词元工具的名字;Agent 会把它们登记为 base tool(系统提示里提到了它们)。 */
export const MCP_RESOURCE_TOOL_NAMES = Object.freeze(['mcp_list_resources', 'mcp_read_resource', 'mcp_get_prompt'])

export class MCPManager {
  /**
   * @param {{
   *   servers?: string | object | Array<object>,   配置(见 parseMcpConfig)或已解析的 spec 数组
   *   config?: object,                             parseMcpConfig 的选项(env / inputs / resolveInput …)
   *   clientOptions?: object,                      每个 createMCPClient 的默认选项(sampling / elicitation / roots / onLog …)
   *   oauth?: {
   *     redirectUrl?: string, loopback?: boolean, callbackPort?: number,
   *     clientName?: string, clientUri?: string, clientMetadataUrl?: string, scope?: string,
   *     storage?: object, onAuthorizationUrl?: (url: string, info: { serverName: string }) => void | Promise<void>,
   *   },
   *   approval?: { policy?: 'never' | 'destructive' | 'always', approve?: Function },
   *   reconnect?: { enabled?: boolean, initialDelayMs?: number, maxDelayMs?: number, maxRetries?: number },
   *   connectTimeoutMs?: number,
   *   onToolsChanged?: (tools: object[], info: { serverName: string }) => void,
   *   onStatusChange?: (status: object) => void,
   *   createClient?: typeof createMCPClient,
   * }} [options]
   */
  constructor(options = {}) {
    this._options = options
    this._createClient = options.createClient ?? createMCPClient
    /** @type {Map<string, object>} name → entry */
    this._entries = new Map()
    this._closed = false
    this._loopback = null
    this._loopbackPromise = null
    /** 最近一次解析配置的告警(占位符、重复定义…)。 */
    this.warnings = []
    /** 额外的工具变更 / 状态变更订阅者(多个 Agent 共用一个管理器时用)。 */
    this._listeners = { toolsChanged: new Set(), statusChange: new Set() }
    if (options.servers !== undefined) this.addServers(options.servers)
  }

  // ─────────────────────────────────────────────────────────────────────
  // 配置
  // ─────────────────────────────────────────────────────────────────────

  /**
   * 追加服务端(不连接)。同名覆盖:旧连接会被关闭。
   *
   * @param {string | object | Array<object>} input
   * @returns {string[]} 新加入的服务端名
   */
  addServers(input) {
    const specs = Array.isArray(input) && input.every((s) => s && typeof s === 'object' && s.options)
      ? input
      : (() => {
        const parsed = parseMcpConfig(input, this._options.config ?? {})
        this.warnings.push(...parsed.warnings)
        return parsed.servers
      })()
    const names = []
    for (const spec of specs) {
      const old = this._entries.get(spec.name)
      if (old) this._teardown(old, 'replaced')
      this._entries.set(spec.name, newEntry(spec))
      names.push(spec.name)
    }
    return names
  }

  async removeServer(name, { purgeCredentials = true } = {}) {
    const entry = this._entries.get(name)
    if (!entry) return false
    this._entries.delete(name)
    await this._teardown(entry, 'removed')
    if (purgeCredentials) {
      // provider 在本会话里建过就用它精确清;没有 provider(从未连接 / 重启后)
      // 就按键前缀清,前提是存储实现了 keys()。
      try { await entry.provider?.invalidateCredentials?.('all') } catch { /* 清理失败不阻断移除 */ }
      await this._deleteByPrefix(`${MCP_AUTH_KEY_PREFIX}${name}:`)
    }
    this._emitToolsChanged(entry)
    return true
  }

  /**
   * 清掉一个服务端的全部已存凭据(登出 / 卸载)。不要求它仍在配置里 ——
   * 只要存储支持 `keys(prefix)` 就能清;否则只能作用于本会话里建过 provider 的服务端。
   *
   * @param {string} name
   * @returns {Promise<boolean>} 是否真的具备清理能力(而不是"本来就没有")
   */
  async purgeCredentials(name) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('purgeCredentials: name must be a non-empty string')
    }
    const entry = this._entries.get(name)
    let supported = false
    if (entry?.provider) {
      await entry.provider.invalidateCredentials?.('all')
      supported = true
    }
    const deleted = await this._deleteByPrefix(`${MCP_AUTH_KEY_PREFIX}${name}:`)
    if (deleted !== null) supported = true
    return supported
  }

  /**
   * 清掉"配置里已经没有、存储里还留着"的孤儿凭据(换过 url、手工改过配置、
   * 或服务端被直接删掉而没走 removeServer 的情况)。
   *
   * 需要存储实现 `keys(prefix)`;没有它时返回 `{ supported: false }`,
   * 不会假装清过。
   *
   * @returns {Promise<{ supported: boolean, removed: string[] }>}
   */
  async pruneCredentials() {
    const storage = this._getStorage()
    if (!storage || typeof storage.keys !== 'function') return { supported: false, removed: [] }
    const keys = await storage.keys(MCP_AUTH_KEY_PREFIX)
    const live = [...this._entries.keys()].map((n) => `${MCP_AUTH_KEY_PREFIX}${n}:`)
    const removed = keys.filter((k) => !live.some((p) => k.startsWith(p)))
    for (const k of removed) await storage.delete(k)
    return { supported: true, removed }
  }

  /** 当前配置能否按前缀清理(取决于存储是否实现了 keys)。 */
  _getStorage() {
    return this._sharedStorage ?? this._options.oauth?.storage ?? null
  }

  /** @returns {Promise<string[] | null>} null = 存储不支持枚举 */
  async _deleteByPrefix(prefix) {
    const storage = this._getStorage()
    if (!storage || typeof storage.keys !== 'function') return null
    const keys = await storage.keys(prefix)
    for (const k of keys) await storage.delete(k)
    return keys
  }

  /**
   * 导出当前服务端配置,可直接写进宿主的设置文件,也可原样再交给 `importServers`。
   *
   * 变量占位符在解析时已经展开,导出的是实际值(含 env / headers 里的凭据)——
   * 要写日志或给用户看时传 `redact: true`。
   *
   * @param {{ only?: string | string[], redact?: boolean }} [options]
   * @returns {{ mcpServers: Record<string, object> }}
   */
  exportServers({ only, redact = false } = {}) {
    const wanted = only === undefined ? null : new Set(Array.isArray(only) ? only : [only])
    const mcpServers = {}
    for (const [name, entry] of this._entries) {
      if (wanted && !wanted.has(name)) continue
      mcpServers[name] = exportServerSpec(entry.spec, redact)
    }
    return { mcpServers }
  }

  /** `exportServers()` 的逆操作(等价于 addServers,同名覆盖)。 */
  importServers(input) {
    return this.addServers(input)
  }

  /** 服务端名列表(含 disabled)。 */
  get serverNames() {
    return [...this._entries.keys()]
  }

  /** 每个服务端的状态快照(可序列化,不含任何密钥)。 */
  status() {
    return [...this._entries.values()].map((e) => ({
      name: e.spec.name,
      transport: e.client?.transportName ?? e.spec.options.transport,
      status: e.status,
      error: e.error ?? undefined,
      authorizationUrl: e.authorizationUrl ?? e.stepUpUrl ?? undefined,
      pendingStepUp: e.stepUpUrl ? true : undefined,
      toolCount: e.tools.length,
      serverInfo: e.client?.serverInfo ?? undefined,
      protocolVersion: e.client?.protocolVersion ?? undefined,
      capabilities: e.client?.serverCapabilities ?? undefined,
      instructions: e.client?.instructions ?? undefined,
      reconnectAttempts: e.reconnectAttempts,
    }))
  }

  getClient(name) {
    return this._entries.get(name)?.client ?? null
  }

  // ─────────────────────────────────────────────────────────────────────
  // 连接
  // ─────────────────────────────────────────────────────────────────────

  /** 并行连接全部未禁用的服务端;单个失败只记在它自己的状态里。 */
  async connectAll() {
    await Promise.all([...this._entries.values()]
      .filter((e) => !e.spec.disabled && e.status !== 'connected')
      .map((e) => this._connect(e).catch(() => {})))
    return this.status()
  }

  /** 连接(或重连)一个服务端;失败时抛错,状态同步更新。 */
  async connect(name) {
    const entry = this._entries.get(name)
    if (!entry) throw new MCPConfigError(`unknown MCP server "${name}"`, { serverName: name, reason: 'unknown_server' })
    await this._connect(entry)
    return this.status().find((s) => s.name === name)
  }

  async disconnect(name) {
    const entry = this._entries.get(name)
    if (!entry) return
    await this._teardown(entry, 'closed')
    this._emitToolsChanged(entry)
  }

  async _connect(entry) {
    if (this._closed) return
    if (entry.connecting) return entry.connecting
    entry.connecting = (async () => {
      this._cancelReconnect(entry)
      const previous = entry.client
      entry.client = null
      if (previous) await previous.close().catch(() => {})

      this._setStatus(entry, entry.reconnectAttempts > 0 ? 'reconnecting' : 'connecting')
      const generation = ++entry.generation
      let client
      // 超时要真的中止握手(stdio 子进程 / 在途 fetch),不能只是不等它。
      const controller = new AbortController()
      try {
        const options = await this._clientOptionsFor(entry)
        options.signal = controller.signal
        client = await withTimeout(this._createClient(options), this._options.connectTimeoutMs ?? 30000, entry.spec.name, controller)
      } catch (err) {
        if (generation !== entry.generation) return
        this._onConnectError(entry, err)
        throw err
      }
      if (generation !== entry.generation || this._closed) {
        await client.close().catch(() => {})
        return
      }
      entry.client = client
      try {
        await this._syncTools(entry)
      } catch (err) {
        entry.client = null
        await client.close().catch(() => {})
        this._onConnectError(entry, err)
        throw err
      }
      entry.error = null
      entry.authorizationUrl = null
      entry.reconnectAttempts = 0
      this._setStatus(entry, 'connected')
      // _syncTools 时状态还不是 connected,getTools() 不含它;连上之后必须再通知一次,
      // 否则授权 / 重连后才连上的服务端,工具永远到不了 Agent。
      this._emitToolsChanged(entry)
    })().finally(() => {
      entry.connecting = null
    })
    return entry.connecting
  }

  _onConnectError(entry, err) {
    entry.tools = []
    if (err instanceof MCPAuthRequiredError || err?.name === 'MCPAuthRequiredError') {
      entry.error = err.message
      entry.authorizationUrl = err.authorizationUrl ?? entry.provider?.lastAuthorizationUrl ?? null
      this._setStatus(entry, 'auth_required')
      return
    }
    entry.error = String(err?.message ?? err)
    this._setStatus(entry, 'failed')
    if (entry.reconnectAttempts > 0) this._scheduleReconnect(entry)
  }

  async _clientOptionsFor(entry) {
    const spec = entry.spec
    const base = { ...(this._options.clientOptions ?? {}) }
    const options = {
      ...base,
      ...spec.options,
      onToolsChanged: () => {
        if (entry.client) this._syncTools(entry).catch(() => {})
      },
      onClose: (reason) => this._onClientClosed(entry, reason),
    }
    // 宿主的回调也要收到(管理器只是多挂一层)。
    if (typeof base.onClose === 'function') {
      const own = options.onClose
      options.onClose = (reason) => { own(reason); try { base.onClose(reason, { serverName: spec.name }) } catch { /* ignore */ } }
    }
    if (REMOTE_TRANSPORTS.has(spec.options.transport) && !options.authProvider && this._options.oauth !== false) {
      entry.provider ??= await this._createProvider(entry)
      options.authProvider = entry.provider
    }
    return options
  }

  async _createProvider(entry) {
    const { createOAuthProvider, createMemoryAuthStorage } = await import('./auth/index.js')
    const global = this._options.oauth ?? {}
    const own = entry.spec.oauth ?? {}
    let redirectUrl = own.redirectUrl ?? global.redirectUrl
    if (!redirectUrl && (global.loopback || own.callbackPort || global.callbackPort) && isNode()) {
      const cb = await this._ensureLoopback(own.callbackPort ?? global.callbackPort)
      redirectUrl = cb.redirectUrl
    }
    this._sharedStorage ??= global.storage ?? createMemoryAuthStorage()
    const onAuthorizationUrl = global.onAuthorizationUrl
    return createOAuthProvider({
      redirectUrl,
      clientName: global.clientName ?? 'lll-web-agent',
      clientUri: global.clientUri,
      clientMetadataUrl: own.clientMetadataUrl ?? global.clientMetadataUrl,
      scope: own.scope ?? global.scope,
      clientId: own.clientId,
      clientSecret: own.clientSecret,
      grantType: own.grantType,
      tokenEndpointAuthMethod: own.tokenEndpointAuthMethod,
      storage: this._sharedStorage,
      storageKey: `mcp:${entry.spec.name}:${entry.spec.options.url ?? ''}`,
      onAuthorizationUrl: onAuthorizationUrl
        ? (url) => onAuthorizationUrl(url, { serverName: entry.spec.name })
        : undefined,
    })
  }

  async _ensureLoopback(port) {
    if (this._loopback) return this._loopback
    this._loopbackPromise ??= import('./auth-callback.js')
      .then(({ createLoopbackOAuthCallback }) => createLoopbackOAuthCallback({ port }))
      .then((cb) => {
        this._loopback = cb
        this._routeLoopbackCallbacks()
        return cb
      })
    return this._loopbackPromise
  }

  /**
   * 回环模式:所有服务端共用一个回调监听。按 `state` 把回调交给发起授权的那个服务端 ——
   * 几个服务端同时等授权时,先到的回调不一定是先发起的那个。
   */
  async _routeLoopbackCallbacks() {
    const loopback = this._loopback
    while (!this._closed && this._loopback === loopback) {
      let url
      try {
        url = await loopback.waitForCallback({ timeoutMs: 24 * 60 * 60 * 1000 })
      } catch {
        if (this._closed || this._loopback !== loopback) return
        continue
      }
      this.handleAuthorizationCallback(url).catch((err) => {
        if (!this._closed && err?.reason !== 'unknown_state') console.warn('[mcp] authorization callback failed:', err?.message ?? err)
      })
    }
  }

  /**
   * 处理一次授权回调(宿主自己的回调页 / 回环监听都走这里):按 `state` 找到发起授权的
   * 服务端,换 token;首次授权会连上,追加授权则唤醒等待中的工具调用。
   * 多个服务端共用一个 redirect_uri 时不需要宿主自己区分是谁的回调。
   *
   * @param {string} callbackUrl  完整回调 URL(或 query 串)
   * @returns {Promise<object>} 该服务端的状态
   */
  async handleAuthorizationCallback(callbackUrl) {
    let params
    try {
      params = new URL(callbackUrl, 'http://callback.invalid').searchParams
    } catch {
      params = new URLSearchParams(String(callbackUrl).replace(/^[^?]*\?/, ''))
    }
    const state = params.get('state')
    let target = null
    for (const entry of this._entries.values()) {
      const expected = await entry.provider?.expectedState?.()
      if (expected && expected === state) { target = entry; break }
    }
    if (!target) {
      throw new MCPConfigError('no MCP server is waiting for this authorization callback', { reason: 'unknown_state' })
    }
    if (target.callbackWaiter) {
      target.callbackWaiter(callbackUrl)
      return this.status().find((s) => s.name === target.spec.name)
    }
    try {
      return await this.finishAuth(target.spec.name, callbackUrl)
    } catch (err) {
      target.error = String(err?.message ?? err)
      this._setStatus(target, 'auth_required')
      throw err
    }
  }

  /** 等某个服务端的回调(追加授权用);超时 / 取消时 reject。 */
  _waitEntryCallback(entry, { timeoutMs, signal } = {}) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        if (entry.callbackWaiter === done) entry.callbackWaiter = null
      }
      const done = (url) => { cleanup(); resolve(url) }
      const onAbort = () => {
        cleanup()
        const err = new Error('aborted')
        err.name = 'AbortError'
        reject(err)
      }
      const timer = setTimeout(() => { cleanup(); reject(new Error('timed out waiting for authorization')) }, timeoutMs ?? 5 * 60 * 1000)
      signal?.addEventListener?.('abort', onAbort, { once: true })
      entry.callbackWaiter = done
    })
  }


  /**
   * 用户完成浏览器授权后调用:用回调 URL(或 code)换 token,然后重连。
   *
   * @param {string} name
   * @param {string} callbackUrlOrCode  完整回调 URL / query 串 / 裸 code
   */
  async finishAuth(name, callbackUrlOrCode, { reconnect } = {}) {
    const entry = this._entries.get(name)
    if (!entry) throw new MCPConfigError(`unknown MCP server "${name}"`, { serverName: name, reason: 'unknown_server' })
    if (!entry.provider) throw new MCPConfigError(`MCP server "${name}" has no OAuth provider`, { serverName: name, reason: 'no_oauth' })
    const looksLikeCallback = /[?&=]/.test(callbackUrlOrCode) || /^https?:/i.test(callbackUrlOrCode)
    await finishMcpAuth({
      url: entry.spec.options.url,
      authProvider: entry.provider,
      ...(looksLikeCallback ? { callbackUrl: callbackUrlOrCode } : { authorizationCode: callbackUrlOrCode }),
      fetch: entry.spec.options.fetch,
    })
    entry.stepUpUrl = null
    // 追加授权(连接还活着)只需要新 token,不必重连;首次授权才需要连上。
    const shouldReconnect = reconnect ?? !(entry.status === 'connected' && entry.client)
    if (shouldReconnect) await this._connect(entry)
    return this.status().find((s) => s.name === name)
  }

  /** 清掉某个服务端保存的 OAuth 凭据(登出),并断开。 */
  async logout(name) {
    const entry = this._entries.get(name)
    if (!entry) return
    await entry.provider?.invalidateCredentials?.('all')
    await this.disconnect(name)
  }

  // ─────────────────────────────────────────────────────────────────────
  // 断线重连
  // ─────────────────────────────────────────────────────────────────────

  _onClientClosed(entry, reason) {
    if (this._closed || entry.status === 'closed' || this._entries.get(entry.spec.name) !== entry) return
    entry.client = null
    entry.tools = []
    entry.error = `connection lost${reason?.kind ? ` (${reason.kind})` : ''}`
    this._setStatus(entry, 'failed')
    this._emitToolsChanged(entry)
    this._scheduleReconnect(entry)
  }

  _scheduleReconnect(entry) {
    const cfg = { enabled: true, initialDelayMs: 1000, maxDelayMs: 30000, maxRetries: 8, ...(this._options.reconnect ?? {}) }
    if (!cfg.enabled || this._closed || entry.reconnectTimer) return
    if (entry.reconnectAttempts >= cfg.maxRetries) return
    const delay = Math.min(cfg.initialDelayMs * Math.pow(2, entry.reconnectAttempts), cfg.maxDelayMs)
    entry.reconnectAttempts++
    this._setStatus(entry, 'reconnecting')
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null
      this._connect(entry).catch(() => { /* _onConnectError 已排下一次 */ })
    }, delay)
    entry.reconnectTimer.unref?.()
  }

  _cancelReconnect(entry) {
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer)
      entry.reconnectTimer = null
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // 工具
  // ─────────────────────────────────────────────────────────────────────

  async _syncTools(entry) {
    const client = entry.client
    if (!client) return
    const raw = await client.listTools()
    if (entry.client !== client) return
    const { include, exclude } = entry.spec.toolFilter ?? {}
    const kept = raw
      .filter((t) => {
        const rawName = t._mcp?.rawName ?? t.name
        if (include && include.length > 0 && !include.includes(rawName)) return false
        if (exclude && exclude.includes(rawName)) return false
        return true
      })
    entry.rawTools = kept
    entry.tools = kept.map((t) => this._wrapTool(entry, t))
    if (entry.status === 'connected') this._emitToolsChanged(entry)
  }

  /**
   * 全部已连接服务端的工具(已按配置筛选)。默认套着审批 / 追加授权;
   * `{ approval: false }` 给出未包装的原始工具(宿主自己在别处把关时用,如 demo 的浏览器代理)。
   */
  getTools({ approval = true } = {}) {
    const out = []
    for (const e of this._entries.values()) {
      if (e.status === 'connected') out.push(...(approval ? e.tools : e.rawTools))
    }
    return out
  }

  _emitToolsChanged(entry) {
    const tools = this.getTools()
    const info = { serverName: entry.spec.name }
    for (const cb of [this._options.onToolsChanged, ...this._listeners.toolsChanged]) {
      if (typeof cb !== 'function') continue
      try { cb(tools, info) } catch (err) {
        console.warn('[mcp] onToolsChanged threw:', err?.message ?? err)
      }
    }
  }

  /**
   * 订阅事件:`'toolsChanged'`(tools, { serverName })、`'statusChange'`(status)。
   * 返回取消订阅函数。
   */
  on(event, fn) {
    const set = this._listeners[event]
    if (!set) throw new TypeError(`MCPManager.on: unknown event "${event}"`)
    set.add(fn)
    return () => set.delete(fn)
  }

  _needsApproval(entry, tool) {
    const approval = this._options.approval
    if (!approval || typeof approval.approve !== 'function') return false
    if (entry.spec.approval?.trust) return false
    const meta = readMcpToolMetadata(tool)
    if (entry.spec.approval?.autoApprove?.includes(meta.rawName)) return false
    const policy = approval.policy ?? 'destructive'
    if (policy === 'never') return false
    if (policy === 'always') return true
    const a = meta.annotations ?? {}
    // 规范默认值:readOnlyHint=false、destructiveHint=true。
    if (a.readOnlyHint === true) return false
    return a.destructiveHint !== false
  }

  /**
   * 给工具套一层:按策略先问审批;遇到追加授权(403 insufficient_scope)时,
   * 回环模式下等用户在浏览器里同意后自动重试一次,否则把授权页记进状态再抛。
   */
  _wrapTool(entry, tool) {
    const needsApproval = this._needsApproval(entry, tool)
    const meta = readMcpToolMetadata(tool)
    const approve = this._options.approval?.approve
    const wrapped = {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      execute: async (args, ctx) => {
        if (needsApproval) {
          let ok
          try {
            ok = await approve({
              serverName: entry.spec.name,
              toolName: tool.name,
              rawName: meta.rawName,
              title: meta.title,
              args,
              annotations: meta.annotations ?? {},
            }, ctx)
          } catch (err) {
            return `Tool call "${tool.name}" could not be approved: ${err?.message ?? err}`
          }
          if (ok === false) return `Tool call "${tool.name}" was declined by the user. Do not retry it unless the user asks.`
        }
        try {
          return await tool.execute(args, ctx)
        } catch (err) {
          if (!(err instanceof MCPAuthRequiredError)) throw err
          entry.stepUpUrl = err.authorizationUrl ?? null
          this._setStatus(entry, entry.status)
          if (!this._loopback || !err.authorizationUrl) throw err
          const callbackUrl = await this._waitEntryCallback(entry, {
            timeoutMs: this._options.oauth?.stepUpTimeoutMs ?? 5 * 60 * 1000,
            signal: ctx?.signal,
          })
          await this.finishAuth(entry.spec.name, callbackUrl, { reconnect: false })
          return tool.execute(args, ctx)
        }
      },
    }
    return attachMcpToolMetadata(wrapped, tool)
  }

  /**
   * 给模型用的资源 / 提示词元工具。只在至少一个服务端声明了对应能力时才有意义,
   * 但工具本身始终可调(没有服务端支持时返回说明)。
   *
   * @returns {object[]}
   */
  createResourceTools() {
    const manager = this
    const serverEnum = () => [...this._entries.values()].filter((e) => e.status === 'connected').map((e) => e.spec.name)
    return [
      {
        name: 'mcp_list_resources',
        description: 'List the resources (documents, files, data) exposed by connected MCP servers, including URI templates. Optionally filter by server name.',
        parameters: {
          type: 'object',
          properties: { server: { type: 'string', description: 'MCP server name; omit to list all servers' } },
        },
        async execute(args) {
          const names = args?.server ? [args.server] : serverEnum()
          const sections = []
          for (const name of names) {
            const client = manager.getClient(name)
            if (!client) { sections.push(`## ${name}\n(not connected)`); continue }
            if (!client.serverCapabilities?.resources) { sections.push(`## ${name}\n(no resources)`); continue }
            const [resources, templates] = await Promise.all([
              client.listResources().catch((e) => { throw e }),
              client.listResourceTemplates().catch(() => []),
            ])
            const lines = resources.slice(0, 200).map((r) => `- ${r.uri}${r.title || r.name ? ` — ${r.title ?? r.name}` : ''}${r.mimeType ? ` (${r.mimeType})` : ''}${r.description ? `: ${r.description}` : ''}`)
            if (resources.length > 200) lines.push(`… ${resources.length - 200} more`)
            for (const t of templates) lines.push(`- template ${t.uriTemplate}${t.title || t.name ? ` — ${t.title ?? t.name}` : ''}${t.description ? `: ${t.description}` : ''}`)
            sections.push(`## ${name}\n${lines.join('\n') || '(empty)'}`)
          }
          return sections.join('\n\n') || 'No MCP servers are connected.'
        },
      },
      {
        name: 'mcp_read_resource',
        description: 'Read one resource from an MCP server by URI (as listed by mcp_list_resources, or a URI built from a template).',
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', description: 'MCP server name' },
            uri: { type: 'string', description: 'Resource URI' },
          },
          required: ['server', 'uri'],
        },
        async execute(args, ctx) {
          const client = manager.getClient(args?.server)
          if (!client) return `Error: MCP server "${args?.server}" is not connected. Connected servers: ${serverEnum().join(', ') || '(none)'}`
          const result = await client.readResource(args.uri, { signal: ctx?.signal })
          return normalizeReadResourceResult(result) || '(empty resource)'
        },
      },
      {
        name: 'mcp_get_prompt',
        description: 'Fetch a prompt template from an MCP server, filled with arguments. Omit "name" to list the available prompts of the server.',
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', description: 'MCP server name' },
            name: { type: 'string', description: 'Prompt name; omit to list prompts' },
            arguments: { type: 'object', description: 'Prompt arguments (string values)', additionalProperties: { type: 'string' } },
          },
          required: ['server'],
        },
        async execute(args, ctx) {
          const client = manager.getClient(args?.server)
          if (!client) return `Error: MCP server "${args?.server}" is not connected.`
          if (!client.serverCapabilities?.prompts) return `MCP server "${args.server}" has no prompts.`
          if (!args.name) {
            const prompts = await client.listPrompts({ signal: ctx?.signal })
            return prompts.map((p) => `- ${p.name}${p.description ? `: ${p.description}` : ''}${p.arguments?.length ? ` (args: ${p.arguments.map((a) => `${a.name}${a.required ? '*' : ''}`).join(', ')})` : ''}`).join('\n') || '(no prompts)'
          }
          const got = await client.getPrompt(args.name, args.arguments ?? {}, { signal: ctx?.signal })
          return got.messages.map((m) => {
            const blocks = Array.isArray(m.content) ? m.content : [m.content]
            const text = blocks.map((b) => normalizePromptBlock(b)).join('\n')
            return `[${m.role}]\n${text}`
          }).join('\n\n')
        },
      },
    ]
  }

  /**
   * 给系统提示用的说明:每个已连接服务端的 `instructions`(规范:服务端借它告诉模型
   * 怎么用自己的工具)。单个服务端截到 `maxChars`。
   */
  instructionsNote({ maxChars = 2000, resourceTools = false } = {}) {
    const parts = []
    const seen = new Set()
    for (const e of this._entries.values()) {
      if (e.status !== 'connected' || !e.client) continue
      // 同一段 instructions 被多个服务端返回时只列一次(本地 stdio 与远端常常是同一个服务)。
      const text = typeof e.client.instructions === 'string' ? e.client.instructions.trim() : ''
      if (text && seen.has(text)) continue
      if (text) seen.add(text)
      if (!text) continue
      const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
      parts.push(`### ${e.spec.name}\n${clipped}`)
    }
    const hasResources = resourceTools && [...this._entries.values()].some((e) => e.status === 'connected' && (e.client?.serverCapabilities?.resources || e.client?.serverCapabilities?.prompts))
    if (parts.length === 0 && !hasResources) return ''
    let note = ''
    if (parts.length > 0) note += `Instructions from connected MCP servers (tools from server "x" are named mcp__x__<tool>):\n\n${parts.join('\n\n')}`
    if (hasResources) {
      note += `${note ? '\n\n' : ''}MCP servers also expose resources and prompts: use mcp_list_resources / mcp_read_resource to browse and read them, and mcp_get_prompt for prompt templates.`
    }
    return note
  }

  // ─────────────────────────────────────────────────────────────────────
  // 关闭
  // ─────────────────────────────────────────────────────────────────────

  async close() {
    this._closed = true
    await Promise.all([...this._entries.values()].map((e) => this._teardown(e, 'closed')))
    if (this._loopback) await this._loopback.close().catch(() => {})
    this._loopback = null
  }

  async _teardown(entry, status) {
    this._cancelReconnect(entry)
    entry.generation++
    const client = entry.client
    entry.client = null
    entry.tools = []
    entry.rawTools = []
    entry.status = status
    if (client) await client.close().catch(() => {})
  }

  _setStatus(entry, status) {
    entry.status = status
    const snapshot = this.status().find((s) => s.name === entry.spec.name)
    for (const cb of [this._options.onStatusChange, ...this._listeners.statusChange]) {
      if (typeof cb !== 'function') continue
      try { cb(snapshot) } catch { /* ignore */ }
    }
  }
}

function newEntry(spec) {
  return {
    spec,
    status: spec.disabled ? 'disabled' : 'idle',
    client: null,
    provider: null,
    tools: [],
    rawTools: [],
    error: null,
    authorizationUrl: null,
    reconnectAttempts: 0,
    reconnectTimer: null,
    generation: 0,
    connecting: null,
    callbackWaiter: null,
    stepUpUrl: null,
  }
}

function normalizePromptBlock(block) {
  if (!block || typeof block !== 'object') return ''
  if (block.type === 'text') return block.text ?? ''
  if (block.type === 'resource') {
    const r = block.resource ?? {}
    return typeof r.text === 'string' ? `[resource ${r.uri ?? ''}]\n${r.text}` : `[resource ${r.uri ?? ''}]`
  }
  return `[${block.type}]`
}

function withTimeout(promise, ms, name, controller) {
  if (!(ms > 0)) return promise
  let timer
  return Promise.race([
    promise,
    new Promise((_r, reject) => {
      timer = setTimeout(() => {
        try { controller?.abort() } catch { /* ignore */ }
        reject(new Error(`connecting to MCP server "${name}" timed out after ${ms}ms`))
      }, ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

function isNode() {
  return typeof process !== 'undefined' && Boolean(process.versions?.node)
}

// ─────────────────────────────────────────────────────────────────────────────
// 配置导出(exportServers)
// ─────────────────────────────────────────────────────────────────────────────

/** env / headers 里这些名字按凭据处理,`redact: true` 时打码。 */
const SECRET_NAME = /(token|key|secret|password|passwd|credential|authorization|cookie)/i

function redactMap(map) {
  const out = {}
  for (const [k, v] of Object.entries(map)) out[k] = SECRET_NAME.test(k) ? '***' : v
  return out
}

/**
 * 把内部 spec 还原成 `parseMcpConfig` 能重新吃下的条目写法。
 * 导出的是"实际生效的值"——占位符在解析时已经展开,不会带 `${...}` 回去。
 */
function exportServerSpec(spec, redact) {
  const o = spec.options ?? {}
  const out = {}
  if (o.transport === 'stdio') {
    out.command = o.command
    if (Array.isArray(o.args) && o.args.length > 0) out.args = o.args.slice()
    if (o.env && Object.keys(o.env).length > 0) out.env = redact ? redactMap(o.env) : { ...o.env }
    if (o.cwd) out.cwd = o.cwd
    if (o.inheritEnv === false) out.inheritEnv = false
  } else {
    out.url = o.url
    if (o.transport && o.transport !== 'auto') out.type = o.transport
    if (o.headers && Object.keys(o.headers).length > 0) out.headers = redact ? redactMap(o.headers) : { ...o.headers }
  }
  if (typeof o.requestTimeoutMs === 'number') out.timeout = o.requestTimeoutMs
  if (spec.toolFilter?.include?.length) out.includeTools = spec.toolFilter.include.slice()
  if (spec.toolFilter?.exclude?.length) out.excludeTools = spec.toolFilter.exclude.slice()
  if (spec.approval?.trust) out.trust = true
  if (spec.approval?.autoApprove?.length) out.autoApprove = spec.approval.autoApprove.slice()
  if (spec.oauth) out.oauth = { ...spec.oauth }
  if (spec.disabled) out.disabled = true
  return out
}
