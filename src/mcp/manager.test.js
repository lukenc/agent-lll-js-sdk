// MCPManager + Agent({ mcpServers }) —— 对上官方 SDK 写的 stdio 服务端。

import { test, describe, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

import { MCPManager } from './manager.js'
import { Agent } from '../agent.js'
import { resetBaseTools, isBaseTool } from '../tool-filter.js'
import { createMemoryAuthStorage } from './auth/storage.js'

const FIXTURE = fileURLToPath(new URL('./__fixtures__/official-server.js', import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 贴进来的 README 配置:一个能连上的,一个命令不存在的,一个禁用的。 */
const README = `
# Demo

\`\`\`json
{
  "mcpServers": {
    "official": { "command": "${process.execPath.replace(/\\/g, '\\\\')}", "args": ["${FIXTURE.replace(/\\/g, '\\\\')}"], "excludeTools": ["add_tool_later"], "autoApprove": ["echo"] },
    "broken": { "command": "definitely-not-a-real-command-xyz" },
    "off": { "command": "whatever", "disabled": true }
  }
}
\`\`\`
`

afterEach(() => resetBaseTools())

describe('MCPManager', () => {
  test('connectAll isolates failures; tools are namespaced and filtered', async () => {
    const manager = new MCPManager({ servers: README, clientOptions: { onStderr: () => {} }, reconnect: { enabled: false } })
    try {
      const status = Object.fromEntries((await manager.connectAll()).map((s) => [s.name, s]))
      assert.equal(status.official.status, 'connected')
      assert.equal(status.official.serverInfo.name, 'official-fixture')
      assert.equal(status.broken.status, 'failed')
      assert.equal(status.off.status, 'disabled')
      const names = manager.getTools().map((t) => t.name)
      assert.ok(names.includes('mcp__official__echo'))
      assert.ok(!names.includes('mcp__official__add_tool_later'), 'excludeTools applies')
      assert.match(manager.instructionsNote(), /### official\nFixture server built with the official SDK\./)
    } finally {
      await manager.close()
    }
  })

  test('approval: destructive-by-default tools are gated; autoApprove bypasses', async () => {
    const asked = []
    const manager = new MCPManager({
      servers: README,
      clientOptions: { onStderr: () => {} },
      reconnect: { enabled: false },
      approval: { approve: async (req) => { asked.push(req.rawName); return req.rawName !== 'embedded' } },
    })
    try {
      await manager.connectAll()
      const tools = Object.fromEntries(manager.getTools().map((t) => [t._mcp.rawName, t]))
      assert.equal(await tools.echo.execute({ text: 'free' }), 'free')
      assert.deepEqual(asked, [], 'autoApprove skips the prompt')
      assert.match(await tools.embedded.execute({}), /declined by the user/)
      assert.deepEqual(asked, ['embedded'])
      assert.equal(tools.embedded._mcp.serverName, 'official', 'wrapped tools keep MCP metadata')
    } finally {
      await manager.close()
    }
  })

  test('resource tools let the model browse and read resources / prompts', async () => {
    const manager = new MCPManager({ servers: README, clientOptions: { onStderr: () => {} }, reconnect: { enabled: false } })
    try {
      await manager.connectAll()
      const [list, read, prompt] = manager.createResourceTools()
      const listing = await list.execute({})
      assert.match(listing, /file:\/\/\/readme\.md/)
      assert.match(listing, /template note:\/\/\{id\}/)
      assert.match(await read.execute({ server: 'official', uri: 'note://n-2' }), /note n-2/)
      assert.match(await prompt.execute({ server: 'official' }), /greet/)
      assert.match(await prompt.execute({ server: 'official', name: 'greet', arguments: { name: 'Bo' } }), /Please greet Bo\./)
      assert.match(await read.execute({ server: 'nope', uri: 'x' }), /not connected/)
    } finally {
      await manager.close()
    }
  })

  test('MCP-27: reconnects after the server process dies', async () => {
    const statuses = []
    const manager = new MCPManager({
      servers: { mcpServers: { official: { command: process.execPath, args: [FIXTURE] } } },
      clientOptions: { onStderr: () => {} },
      reconnect: { initialDelayMs: 50, maxDelayMs: 100 },
      onStatusChange: (s) => statuses.push(s.status),
    })
    try {
      await manager.connectAll()
      const client = manager.getClient('official')
      client._transport.close() // 模拟服务端进程退出(传输主动关闭)
      for (let i = 0; i < 80; i++) {
        const current = manager.getClient('official')
        if (current && current !== client && manager.status()[0].status === 'connected') break
        await sleep(50)
      }
      assert.equal(manager.status()[0].status, 'connected')
      assert.notEqual(manager.getClient('official'), client)
      assert.ok(statuses.includes('reconnecting'))
      const echo = manager.getTools().find((t) => t._mcp.rawName === 'echo')
      assert.equal(await echo.execute({ text: 'back' }), 'back')
    } finally {
      await manager.close()
    }
  })
})

describe('Agent({ mcpServers })', () => {
  const realFetch = globalThis.fetch
  afterEach(() => { globalThis.fetch = realFetch })

  test('connects lazily, exposes tools + resource tools, injects instructions, round-trips a tool call', async () => {
    const requests = []
    let round = 0
    globalThis.fetch = async (url, init) => {
      if (!String(url).startsWith('http://llm.test')) return realFetch(url, init)
      const body = JSON.parse(init.body)
      requests.push(body)
      round++
      const message = round === 1
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'mcp__official__echo', arguments: '{"text":"pong"}' } }] }
        : { role: 'assistant', content: 'done' }
      return new Response(JSON.stringify({ choices: [{ message, finish_reason: round === 1 ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }

    const agent = new Agent({
      provider: 'openai', url: 'http://llm.test/v1/chat/completions',
      apiKey: 'k',
      model: 'm',
      mcpServers: README,
      mcp: { clientOptions: { onStderr: () => {} }, reconnect: { enabled: false } },
    })
    try {
      assert.equal(await agent.chat('hi'), 'done')
      const first = requests[0]
      const toolNames = first.tools.map((t) => t.function.name)
      assert.ok(toolNames.includes('mcp__official__echo'))
      assert.ok(toolNames.includes('mcp_read_resource'))
      assert.ok(isBaseTool('mcp_read_resource'), 'resource tools are promised in the prompt → base tools')
      const system = first.messages.find((m) => m.role === 'system').content
      assert.match(system, /Instructions from connected MCP servers/)
      assert.match(system, /mcp_list_resources/)
      const toolMsg = requests[1].messages.find((m) => m.role === 'tool')
      assert.equal(toolMsg.content, 'pong')
      // reset() 不拆配置式服务端
      agent.reset()
      assert.equal(agent.mcp.status().find((s) => s.name === 'official').status, 'connected')
    } finally {
      await agent.closeMCPClients()
    }
    assert.ok(!agent.tools.some((t) => t.name === 'mcp__official__echo'), 'closeMCPClients removes the tools')
  })

  test('sampling: true answers server sampling with the agent model', async () => {
    globalThis.fetch = async (url, init) => {
      if (!String(url).startsWith('http://llm.test')) return realFetch(url, init)
      return new Response(JSON.stringify({ model: 'm-real', choices: [{ message: { content: 'hi there' }, finish_reason: 'stop' }] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    const agent = new Agent({
      provider: 'openai', url: 'http://llm.test/v1/chat/completions', apiKey: 'k', model: 'm',
      mcpServers: { mcpServers: { official: { command: process.execPath, args: [FIXTURE] } } },
      mcp: {
        sampling: true,
        roots: ['/workspace'],
        elicitation: async () => ({ action: 'accept', content: { ok: true } }),
        clientOptions: { onStderr: () => {} },
        reconnect: { enabled: false },
      },
    })
    try {
      await agent.connectMCPServers()
      const ask = agent.tools.find((t) => t.name === 'mcp__official__ask_client')
      const out = JSON.parse(await ask.execute({}))
      assert.deepEqual(out.sampling, { model: 'm-real', text: 'hi there' })
      assert.deepEqual(out.roots, [{ uri: 'file:///workspace' }])
    } finally {
      await agent.closeMCPClients()
    }
  })

  test('MCP-22: load_mcp_server honours allowedCommands and approve()', async () => {
    const approvals = []
    const agent = new Agent({
      provider: 'openai', apiKey: 'k', model: 'm', enableDynamicMCP: true,
      dynamicMCPOpts: {
        allowedCommands: ['node'],
        approve: async (spec) => { approvals.push(spec); return spec.serverKey !== 'nope' },
      },
    })
    const load = agent.tools.find((t) => t.name === 'load_mcp_server')
    assert.match(await load.execute({ serverKey: 'x', transport: 'stdio', command: 'rm', args: ['-rf', '/'] }), /not in the allowed list/)
    assert.equal(approvals.length, 0, 'allowlist is checked before asking')
    assert.match(await load.execute({ serverKey: 'nope', transport: 'stdio', command: 'node', args: ['x.js'] }), /declined by the user/)
    assert.equal(approvals[0].command, 'node')
  })

  // ───────────────────────────────────────────────────────────────────────
  // 持久化:凭据清理 + 配置导出 / 导入
  // ───────────────────────────────────────────────────────────────────────

  const REMOTE_SPEC = (name, url = 'https://example.test/mcp') => ({
    name,
    disabled: true,
    options: { name, transport: 'http', url },
    toolFilter: {},
    approval: { trust: false, autoApprove: [] },
  })

  test('removeServer purges that server\'s stored credentials by default', async () => {
    const storage = createMemoryAuthStorage()
    const manager = new MCPManager({
      servers: [REMOTE_SPEC('remote')],
      oauth: { storage },
      reconnect: { enabled: false },
    })
    await storage.set('mcp:remote:https://example.test/mcp:tokens', { access_token: 't' })
    await storage.set('mcp:other:https://example.test/mcp:tokens', { access_token: 'u' })

    assert.equal(await manager.removeServer('remote'), true)
    assert.deepEqual(storage.keys('mcp:remote:'), [], 'removing a server must not leave its tokens behind')
    assert.equal(storage.keys('mcp:other:').length, 1, 'other servers are untouched')

    const keep = createMemoryAuthStorage()
    const manager2 = new MCPManager({
      servers: [REMOTE_SPEC('remote')],
      oauth: { storage: keep },
      reconnect: { enabled: false },
    })
    await keep.set('mcp:remote:https://example.test/mcp:tokens', { access_token: 't' })
    assert.equal(await manager2.removeServer('remote', { purgeCredentials: false }), true)
    assert.equal(keep.keys('mcp:remote:').length, 1, 'opt-out keeps the credentials')
  })

  test('pruneCredentials removes orphaned keys when the storage is enumerable', async () => {
    const storage = createMemoryAuthStorage()
    const manager = new MCPManager({ oauth: { storage } })
    manager.addServers([REMOTE_SPEC('keep', 'https://x.test/mcp')])
    await storage.set('mcp:keep:https://x.test/mcp:tokens', { access_token: 'u' })
    await storage.set('mcp:gone:https://x.test/mcp:tokens', { access_token: 't' })

    assert.deepEqual(await manager.pruneCredentials(), {
      supported: true,
      removed: ['mcp:gone:https://x.test/mcp:tokens'],
    })
    assert.equal(storage.keys('mcp:keep:').length, 1, 'configured servers survive')
  })

  test('pruneCredentials reports unsupported storage without keys()', async () => {
    const plain = { get: () => null, set: () => {}, delete: () => {} }
    const manager = new MCPManager({ oauth: { storage: plain } })
    assert.deepEqual(await manager.pruneCredentials(), { supported: false, removed: [] })
  })

  test('exportServers reconstructs a paste-able config; importServers takes it back', () => {
    const manager = new MCPManager({ servers: README, config: { env: {} }, reconnect: { enabled: false } })
    const exported = manager.exportServers({ only: ['official'] })
    assert.deepEqual(Object.keys(exported.mcpServers), ['official'])
    const entry = exported.mcpServers.official
    assert.equal(entry.command, process.execPath)
    assert.deepEqual(entry.args, [FIXTURE])
    assert.deepEqual(entry.excludeTools, ['add_tool_later'])
    assert.deepEqual(entry.autoApprove, ['echo'])
    assert.equal(entry.type, undefined, 'stdio needs no explicit transport')

    const other = new MCPManager({ config: { env: {} }, reconnect: { enabled: false } })
    assert.deepEqual(other.importServers(exported), ['official'])
    assert.deepEqual(other.exportServers({ only: ['official'] }), exported)
  })

  test('exportServers({ redact: true }) masks headers and env secrets', () => {
    const manager = new MCPManager({
      servers: { mcpServers: {
        remote: { url: 'https://x.test/mcp', headers: { Authorization: 'Bearer secret', 'X-Trace': 'ok' } },
        local: { command: 'node', env: { PATH: '/bin', API_TOKEN: 'tok' } },
      } },
      config: { env: {} },
      reconnect: { enabled: false },
    })
    const out = manager.exportServers({ redact: true }).mcpServers
    assert.equal(out.remote.headers.Authorization, '***')
    assert.equal(out.remote.headers['X-Trace'], 'ok')
    assert.equal(out.local.env.API_TOKEN, '***')
    assert.equal(out.local.env.PATH, '/bin')
    assert.equal(manager.exportServers().mcpServers.remote.headers.Authorization, 'Bearer secret', 'default export keeps the real value')
  })
})
