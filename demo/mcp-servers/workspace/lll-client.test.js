// 本 SDK 的 MCP 客户端 ↔ 演示用"团队知识库"服务端,端到端覆盖全部协议能力。
//
// 服务端自己的测试用官方 SDK 客户端验证它合规;这里反过来,用它验证我们的客户端
// (以及 MCPManager / OAuth / 配置加载)在真实的 HTTP、SSE、stdio 上都能用。

import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

import { startWorkspaceServer } from '../workspace-server.js'
import {
  createMCPClient, MCPManager, createOAuthProvider, finishMcpAuth,
  MCPAuthRequiredError, MCPRequestError,
} from '../../../src/index.js'

const SERVER_ENTRY = fileURLToPath(new URL('../workspace-server.js', import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function byRaw(tools) {
  return Object.fromEntries(tools.map((t) => [t._mcp.rawName, t]))
}

/** 扮演用户:打开授权页,点"允许",返回回调 URL。 */
async function approveConsent(authorizationUrl) {
  const page = await fetch(authorizationUrl)
  const html = await page.text()
  const form = /<form method="post" action="([^"]+)"><input type="hidden" name="request_id" value="([^"]+)">/.exec(html)
  assert.ok(form, 'consent form should be present')
  const res = await fetch(form[1], {
    method: 'POST',
    body: new URLSearchParams({ request_id: form[2], decision: 'approve' }),
    redirect: 'manual',
  })
  assert.equal(res.status, 302)
  return res.headers.get('location')
}

/** 扮演用户:在 URL 模式征询页面上点"授权连接"。 */
async function approveCalendar(url) {
  const eid = new URL(url).searchParams.get('eid')
  const res = await fetch(new URL('/connect/calendar', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: new URL(url).origin },
    body: new URLSearchParams({ eid, decision: 'approve' }),
  })
  assert.equal(res.status, 200)
}

describe('lll client ↔ workspace server over Streamable HTTP', () => {
  let server
  let client
  const logs = []
  const elicitations = []
  const samplings = []
  const updates = []

  before(async () => {
    server = await startWorkspaceServer({ port: 0, timeScale: 0.1 })
    client = await createMCPClient({
      transport: 'http',
      url: server.url,
      name: 'ws',
      requestTimeoutMs: 10000,
      roots: [{ uri: 'file:///work/team', name: 'team' }],
      onLog: (m) => logs.push(m),
      logLevel: 'debug',
      onResourceUpdated: (u) => updates.push(u.uri),
      elicitationModes: ['form', 'url'],
      elicitation: async (req) => {
        elicitations.push(req)
        if (req.mode === 'url') {
          // 用户在浏览器里打开链接并点"授权连接"
          setTimeout(() => approveCalendar(req.url).catch(() => {}), 50)
          return { action: 'accept' }
        }
        return { action: 'accept', content: { confirm: true, visibility: 'team', extraTags: '演示' } }
      },
      sampling: Object.assign(async (params) => {
        samplings.push(params)
        if (Array.isArray(params.tools)) {
          const last = params.messages.at(-1)
          const hasResult = (Array.isArray(last.content) ? last.content : [last.content]).some((b) => b.type === 'tool_result')
          if (!hasResult) {
            return { model: 'test', role: 'assistant', stopReason: 'toolUse', content: [{ type: 'tool_use', id: 'u1', name: 'lookup_owner', input: { area: '发布' } }] }
          }
          return { model: 'test', role: 'assistant', stopReason: 'endTurn', content: { type: 'text', text: '找发布负责人。' } }
        }
        return { model: 'test', role: 'assistant', stopReason: 'endTurn', content: { type: 'text', text: '三句话总结。' } }
      }, { supportsTools: true }),
    })
  })

  after(async () => {
    await client?.close()
    await server?.close()
  })

  test('handshake: version, instructions, capabilities', () => {
    assert.equal(client.protocolVersion, '2025-11-25')
    assert.match(client.instructions, /n-001/)
    assert.ok(client.serverCapabilities.tasks)
  })

  test('tools across pages + structuredContent validated', async () => {
    const tools = byRaw(await client.listTools())
    assert.ok(tools.search_notes && tools.export_report && tools.connect_calendar)
    const text = await tools.search_notes.execute({ query: '发布' })
    assert.match(text, /n-0\d\d/)
    const raw = await client.callTool('workspace_stats', {})
    assert.equal(typeof raw.structuredContent.total, 'number')
  })

  test('embedded resource text reaches the model', async () => {
    const tools = byRaw(await client.listTools())
    const text = await tools.read_note.execute({ id: 'n-001' })
    assert.match(text, /\[mcp:resource uri=note:\/\/n-001 mimeType=text\/markdown\]\n/)
  })

  test('progress + logging', async () => {
    const seen = []
    const r = await client.callTool('export_report', { format: 'markdown' }, { onProgress: (p) => seen.push(p.progress) })
    assert.ok(r.content[0].text.length > 0)
    assert.deepEqual(seen, [1, 2, 3, 4, 5])
    await sleep(50)
    assert.ok(logs.some((l) => l.logger === 'workspace'))
  })

  test('form elicitation + resource subscription', async () => {
    await client.subscribeResource('note://tag/演示')
    const r = await client.callTool('create_note', { title: 'E2E 笔记', body: '内容', tags: ['演示'] })
    assert.ok(!r.isError, JSON.stringify(r))
    assert.equal(elicitations.at(-1).mode, 'form')
    for (let i = 0; i < 40 && updates.length === 0; i++) await sleep(25)
    assert.ok(updates.includes('note://tag/演示'))
  })

  test('sampling and sampling-with-tools', async () => {
    const s = await client.callTool('summarize_notes', { ids: ['n-001', 'n-002'] })
    assert.match(s.content[0].text, /三句话总结/)
    const t = await client.callTool('triage_question', { question: '发布出问题找谁?' })
    assert.match(t.content[0].text, /找发布负责人/)
    assert.ok(samplings.some((p) => Array.isArray(p.tools)))
  })

  test('roots and server→client ping', async () => {
    const r = await client.callTool('list_workspace_roots', {})
    assert.match(r.content[0].text, /file:\/\/\/work\/team/)
    const p = await client.callTool('ping_client', {})
    assert.ok(!p.isError)
  })

  test('URL-mode elicitation completes and the tool returns', async () => {
    const r = await client.callTool('connect_calendar', {})
    assert.ok(!r.isError, JSON.stringify(r))
    assert.ok(elicitations.some((e) => e.mode === 'url'))
  })

  test('tasks: required task tool is polled to completion', async () => {
    await client.refreshTools()
    const r = await client.callTool('rebuild_index', {})
    assert.ok(Array.isArray(r.content), JSON.stringify(r))
    const tasks = await client.listTasks()
    assert.ok(tasks.length >= 1)
  })

  test('resources, prompts, completion', async () => {
    const resources = await client.listResources()
    assert.ok(resources.some((r) => r.uri === 'workspace://readme'))
    const logo = await client.readResource('workspace://logo.png')
    assert.equal(logo.contents[0].mimeType, 'image/png')
    const prompt = await client.getPrompt('weekly_report', { team: '平台组' })
    assert.ok(prompt.messages.length > 0)
    const c = await client.complete({ type: 'ref/prompt', name: 'weekly_report' }, { name: 'team', value: '平' })
    assert.deepEqual(c.values, ['平台组'])
    await assert.rejects(client.readResource('note://n-999'), (e) => e instanceof MCPRequestError && e.code === -32002)
  })

  test('list_changed over the standalone GET stream', async () => {
    const changed = []
    const c = await createMCPClient({ transport: 'http', url: server.url, onToolsChanged: (t) => changed.push(t.length) })
    try {
      await sleep(100)
      const before = (await c.listTools()).length
      await c.callTool('enable_admin_tools', {})
      for (let i = 0; i < 40 && changed.length === 0; i++) await sleep(25)
      assert.ok(changed.length > 0)
      assert.equal(changed.at(-1), before + 1)
    } finally {
      await c.close()
    }
  })

  test('session expiry → transparent re-initialize', async () => {
    const c = await createMCPClient({ transport: 'http', url: server.url })
    try {
      await c.listTools()
      server.expireSessions()
      const r = await c.callTool('search_notes', { query: '值班' })
      assert.ok(!r.isError)
      assert.equal(c.sessionRecoveries, 1)
    } finally {
      await c.close()
    }
  })

  test('cancellation via AbortSignal', async () => {
    const ac = new AbortController()
    const p = client.callTool('export_report', { format: 'csv' }, { signal: ac.signal })
    setTimeout(() => ac.abort(), 30)
    await assert.rejects(p, (e) => e.name === 'AbortError')
  })

  test('legacy SSE transport and auto fallback', async () => {
    const sse = await createMCPClient({ transport: 'sse', url: server.sseUrl })
    try {
      assert.ok((await sse.listTools()).length > 0)
    } finally {
      await sse.close()
    }
    const auto = await createMCPClient({ transport: 'auto', url: server.url })
    try {
      assert.equal(auto.transportName, 'http')
    } finally {
      await auto.close()
    }
  })
})

describe('SSE polling mode (server closes the stream, client resumes with Last-Event-ID)', () => {
  let server
  before(async () => { server = await startWorkspaceServer({ port: 0, ssePolling: true, timeScale: 0.1 }) })
  after(async () => { await server?.close() })

  test('a long tool call completes across reconnects', async () => {
    const c = await createMCPClient({ transport: 'http', url: server.url, requestTimeoutMs: 10000 })
    try {
      const seen = []
      const r = await c.callTool('export_report', { format: 'markdown' }, { onProgress: (p) => seen.push(p.progress) })
      assert.ok(r.content[0].text.length > 0)
      assert.ok(seen.length >= 1)
    } finally {
      await c.close()
    }
  })
})

describe('OAuth against the workspace authorization server', () => {
  let server
  before(async () => {
    server = await startWorkspaceServer({ port: 0, auth: true, m2mClients: [{ clientId: 'bot', clientSecret: 's3cret' }] })
  })
  after(async () => { await server?.close() })

  test('authorization code + PKCE: auth_required → user approves → connected', async () => {
    const provider = createOAuthProvider({ redirectUrl: 'http://127.0.0.1:9/callback', scope: 'notes:read notes:write' })
    let err
    try {
      await createMCPClient({ transport: 'http', url: server.url, authProvider: provider })
    } catch (e) { err = e }
    assert.ok(err instanceof MCPAuthRequiredError, String(err))
    assert.ok(err.authorizationUrl.startsWith(server.oauth.issuer))

    const callback = await approveConsent(err.authorizationUrl)
    await finishMcpAuth({ url: server.url, authProvider: provider, callbackUrl: callback })

    const c = await createMCPClient({ transport: 'http', url: server.url, authProvider: provider })
    try {
      const r = await c.callTool('create_note', { title: 'OAuth 笔记', body: 'x' })
      assert.ok(!r.isError, JSON.stringify(r))
      // token 过期 → 自动用 refresh_token 续期,对调用方透明
      server.oauth.expireAccessTokens()
      const again = await c.callTool('search_notes', { query: 'OAuth' })
      assert.ok(!again.isError)
    } finally {
      await c.close()
    }
  })

  test('step-up: read-only token gets 403 insufficient_scope and asks for more', async () => {
    const provider = createOAuthProvider({ redirectUrl: 'http://127.0.0.1:9/callback', scope: 'notes:read' })
    const first = await createMCPClient({ transport: 'http', url: server.url, authProvider: provider }).catch((e) => e)
    await finishMcpAuth({ url: server.url, authProvider: provider, callbackUrl: await approveConsent(first.authorizationUrl) })
    const c = await createMCPClient({ transport: 'http', url: server.url, authProvider: provider })
    try {
      const err = await c.callTool('create_note', { title: 'x', body: 'y' }).catch((e) => e)
      assert.ok(err instanceof MCPAuthRequiredError, String(err))
      assert.equal(err.reason, 'insufficient_scope')
      assert.match(new URL(err.authorizationUrl).searchParams.get('scope'), /notes:write/)
      assert.equal(c.state, 'ready', 'auth failures do not close the connection')
      // 用户同意追加授权后,同一个连接继续可用
      await finishMcpAuth({ url: server.url, authProvider: provider, callbackUrl: await approveConsent(err.authorizationUrl) })
      const ok = await c.callTool('create_note', { title: '追加授权后', body: 'y' })
      assert.ok(!ok.isError)
    } finally {
      await c.close()
    }
  })

  test('client_credentials (machine to machine) via MCPManager config', async () => {
    const manager = new MCPManager({
      servers: { mcpServers: { ws: { url: server.url, oauth: { grantType: 'client_credentials', clientId: 'bot', clientSecret: 's3cret' } } } },
      reconnect: { enabled: false },
    })
    try {
      const [status] = await manager.connectAll()
      assert.equal(status.status, 'connected', status.error)
      assert.equal(status.transport, 'http')
    } finally {
      await manager.close()
    }
  })

  test('MCPManager loopback: auth_required → browser callback → connected automatically', async () => {
    let authUrl
    let latestTools = []
    const manager = new MCPManager({
      servers: { mcpServers: { ws: { url: server.url } } },
      oauth: { loopback: true, onAuthorizationUrl: (u) => { authUrl = u } },
      reconnect: { enabled: false },
      onToolsChanged: (tools) => { latestTools = tools.map((t) => t.name) },
    })
    try {
      const [status] = await manager.connectAll()
      assert.equal(status.status, 'auth_required')
      assert.equal(status.authorizationUrl, authUrl)
      // 浏览器跟随授权服务器的 302 回到本机回调监听
      const location = await approveConsent(authUrl)
      const res = await fetch(location)
      assert.equal(res.status, 200)
      for (let i = 0; i < 80 && manager.status()[0].status !== 'connected'; i++) await sleep(25)
      assert.equal(manager.status()[0].status, 'connected')
      // 授权后才连上的服务端,工具也必须经 onToolsChanged 推给宿主(Agent 靠它同步工具)。
      assert.ok(latestTools.includes('mcp__ws__search_notes'), JSON.stringify(latestTools))
    } finally {
      await manager.close()
    }
  })

  test('MCPManager loopback: two servers authorize concurrently, then step-up retries the tool', async () => {
    const urls = []
    const manager = new MCPManager({
      servers: { mcpServers: { a: { url: server.url, oauth: { scope: 'notes:read' } }, b: { url: server.url } } },
      oauth: { loopback: true, onAuthorizationUrl: (u, { serverName }) => urls.push({ u, serverName }) },
      reconnect: { enabled: false },
    })
    try {
      await manager.connectAll()
      assert.deepEqual(manager.status().map((s) => s.status), ['auth_required', 'auth_required'])
      // 用户先批 b、再批 a —— 回调按 state 路由,不会张冠李戴。
      for (const name of ['b', 'a']) {
        const { u } = urls.find((x) => x.serverName === name)
        await fetch(await approveConsent(u))
      }
      for (let i = 0; i < 80 && manager.status().some((s) => s.status !== 'connected'); i++) await sleep(25)
      assert.deepEqual(manager.status().map((s) => s.status), ['connected', 'connected'])

      // a 只有 notes:read:写工具触发追加授权,用户同意后自动重试成功。
      const create = manager.getTools().find((t) => t.name === 'mcp__a__create_note')
      const before = urls.length
      const pending = create.execute({ title: '追加授权', body: 'x' })
      for (let i = 0; i < 80 && urls.length === before; i++) await sleep(25)
      assert.equal(urls.at(-1).serverName, 'a')
      assert.match(new URL(urls.at(-1).u).searchParams.get('scope'), /notes:write/)
      assert.equal(manager.status()[0].pendingStepUp, true)
      await fetch(await approveConsent(urls.at(-1).u))
      const result = await pending
      assert.ok(typeof result === 'string' && !result.startsWith('Error'), String(result))
      assert.equal(manager.status()[0].pendingStepUp, undefined)
    } finally {
      await manager.close()
    }
  })
})

describe('stdio + config paste', () => {
  test('MCPManager from a README snippet over stdio', async () => {
    const readme = `
## 在你的客户端里配置

\`\`\`jsonc
{
  "mcpServers": {
    // 团队知识库
    "workspace": {
      "command": "node",
      "args": ["${SERVER_ENTRY.replace(/\\/g, '\\\\')}"],
      "env": { "WORKSPACE_TOKEN": "\${WS_TOKEN:-dev}" },
    },
  },
}
\`\`\`
`
    const manager = new MCPManager({ servers: readme, reconnect: { enabled: false }, clientOptions: { onStderr: () => {} } })
    try {
      const [status] = await manager.connectAll()
      assert.equal(status.status, 'connected', status.error)
      const tools = byRaw(manager.getTools())
      assert.ok(tools.search_notes)
      assert.ok(!tools.connect_calendar, 'URL elicitation tool is HTTP-only')
      const [, read] = manager.createResourceTools()
      assert.match(await read.execute({ server: 'workspace', uri: 'workspace://readme' }), /团队知识库|workspace/)
    } finally {
      await manager.close()
    }
  })
})
