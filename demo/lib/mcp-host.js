/**
 * demo 服务端的 MCP 宿主层 —— 一个跨 Agent 重建存活的 MCPManager,加上把"需要用户"
 * 的事（填表、确认、授权）变成可轮询的待办，供页面渲染与回答。
 *
 * 为什么不直接把回调写进 Agent：demo 会在切策略 / 新会话时重建 Agent，MCP 连接（含
 * OAuth token）不该跟着断；而 HTTP 服务端也没法在某个请求上下文里 await 一个几分钟后
 * 才有的用户操作 —— 和 subagent 的 ask_user 一样，走命令式通道（pending + respond）。
 *
 *   const host = createMcpHost({ sampling })
 *   host.manager                      // 交给 new Agent({ mcpServers: host.manager })
 *   host.pending()                    // [{ id, kind: 'elicitation' | 'approval', serverName, ... }]
 *   host.respond(id, { approved } | { action, content })
 *   host.attach(res)                  // 把 mcp.* 事件推到一条 SSE 响应上，返回解绑函数
 */
import { MCPManager } from '../../src/index.js'

const MAX_LOGS = 100
const INTERACTION_TIMEOUT_MS = 10 * 60 * 1000

/**
 * @param {{
 *   sampling?: Function,          服务端 sampling 处理器（通常是 createLlmSamplingHandler）
 *   roots?: string[],
 *   authStorage?: object,         OAuth 凭据存储（createFileAuthStorage / localStorage / 自定义）
 *   onStderr?: (name: string, chunk: string) => void,
 *   approvalPolicy?: 'never' | 'destructive' | 'always',
 * }} [options]
 */
export function createMcpHost(options = {}) {
  /** @type {Map<string, object>} 待用户处理的交互 */
  const pending = new Map()
  /** 正在进行的聊天 SSE 响应，mcp.* 事件推给它们 */
  const streams = new Set()
  const logs = []
  let nextId = 1

  function broadcast(name, payload) {
    const line = `data: ${JSON.stringify({ type: 'telemetry', name, payload })}\n\n`
    for (const res of streams) {
      try { res.write(line) } catch { streams.delete(res) }
    }
  }

  /** 登记一个等待用户的交互；用户回答、超时或被服务端取消时 settle。 */
  function waitForUser(kind, serverName, details, signal) {
    const id = `${kind[0]}-${nextId++}`
    return new Promise((resolve) => {
      const item = { id, kind, serverName, createdAt: Date.now(), ...details }
      const finish = (value) => {
        if (!pending.has(id)) return
        pending.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        broadcast('mcp.interaction.settled', { id, kind, serverName })
        resolve(value)
      }
      const onAbort = () => finish(kind === 'approval' ? false : { action: 'cancel' })
      const timer = setTimeout(onAbort, INTERACTION_TIMEOUT_MS)
      timer.unref?.()
      signal?.addEventListener?.('abort', onAbort, { once: true })
      pending.set(id, { item, finish })
      broadcast('mcp.interaction', item)
    })
  }

  const manager = new MCPManager({
    clientOptions: {
      requestTimeoutMs: 120_000,
      roots: options.roots,
      logLevel: 'info',
      elicitationModes: ['form', 'url'],
      elicitation: (req, ctx) => waitForUser('elicitation', ctx.serverName, {
        mode: req.mode,
        message: req.message,
        requestedSchema: req.requestedSchema,
        url: req.url,
        elicitationId: req.elicitationId,
      }, ctx.signal),
      sampling: options.sampling
        ? Object.assign(async (params, ctx) => {
          broadcast('mcp.sampling', {
            serverName: ctx.serverName,
            maxTokens: params.maxTokens,
            tools: Array.isArray(params.tools) ? params.tools.map((t) => t.name) : [],
          })
          return options.sampling(params, ctx)
        }, { supportsTools: true })
        : undefined,
      onLog: (m) => {
        const entry = { at: Date.now(), serverName: m.serverName, level: m.level, logger: m.logger, data: m.data }
        logs.push(entry)
        if (logs.length > MAX_LOGS) logs.shift()
        broadcast('mcp.log', entry)
      },
      onProgress: (p) => broadcast('mcp.progress', p),
      onElicitationComplete: (p) => broadcast('mcp.elicitation.complete', p),
      onStderr: (chunk) => options.onStderr?.('mcp', chunk),
    },
    oauth: {
      clientName: 'lll-web-agent demo',
      storage: options.authStorage,
      onAuthorizationUrl: (url, { serverName }) => broadcast('mcp.auth_required', { serverName, authorizationUrl: url }),
    },
    approval: {
      policy: options.approvalPolicy ?? 'destructive',
      approve: (req, ctx) => waitForUser('approval', req.serverName, {
        toolName: req.toolName,
        rawName: req.rawName,
        title: req.title,
        args: req.args,
        annotations: req.annotations,
      }, ctx?.signal),
    },
    reconnect: { initialDelayMs: 1000, maxDelayMs: 15_000, maxRetries: 6 },
    onStatusChange: (s) => broadcast('mcp.status', { name: s.name, status: s.status, error: s.error }),
  })

  return {
    manager,
    /** OAuth 回调地址只有服务端 listen 之后才知道（端口可能被占后顺延）。 */
    setRedirectUrl(url) {
      manager._options.oauth.redirectUrl = url
    },
    pending() {
      return [...pending.values()].map((p) => p.item)
    },
    /**
     * 回答一个交互。approval: `{ approved: boolean }`；elicitation: `{ action, content? }`。
     * @returns {boolean} false = 已处理过 / 不存在
     */
    respond(id, body = {}) {
      const p = pending.get(id)
      if (!p) return false
      if (p.item.kind === 'approval') {
        p.finish(body.approved === true)
      } else {
        const action = ['accept', 'decline', 'cancel'].includes(body.action) ? body.action : 'cancel'
        p.finish(action === 'accept' && p.item.mode !== 'url' ? { action, content: body.content ?? {} } : { action })
      }
      return true
    },
    logs: () => logs.slice(),
    attach(res) {
      streams.add(res)
      return () => streams.delete(res)
    },
    async close() {
      for (const p of [...pending.values()]) p.finish(p.item.kind === 'approval' ? false : { action: 'cancel' })
      await manager.close()
    },
  }
}

/**
 * 页面上"填入示例"用的 README 片段：本地 stdio 一个，远程（OAuth）一个。
 *
 * @param {{ workspaceUrl?: string }} opts
 */
export function sampleMcpReadme({ workspaceUrl } = {}) {
  const servers = {
    workspace: {
      command: 'node',
      args: ['demo/mcp-servers/workspace-server.js'],
      env: { WORKSPACE_TEAM: '${WORKSPACE_TEAM:-平台组}' },
    },
  }
  if (workspaceUrl) servers['workspace-cloud'] = { url: workspaceUrl }
  return [
    '# 团队知识库 MCP Server',
    '',
    '把下面这段加进你的 `mcpServers`（远程那个需要登录，连接时会给出授权链接）：',
    '',
    '```json',
    JSON.stringify({ mcpServers: servers }, null, 2),
    '```',
    '',
  ].join('\n')
}
