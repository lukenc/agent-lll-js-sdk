// 互通回归:本 SDK 的 MCP 客户端 ↔ 官方 `@modelcontextprotocol/sdk` 服务端。
//
// 覆盖 improvements.md 的 MCP-1 ~ MCP-8 与 P2/P3 的协议能力。每条都对上**官方实现**,
// 而不是自家 mock —— 早先 53 条测试全绿,这些问题一条都没测出来。

import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

import { createMCPClient } from './index.js'
import { MCPProtocolError } from './errors.js'
import { loadOfficialSdk, buildOfficialServer } from './__fixtures__/official-server.js'

const FIXTURE = fileURLToPath(new URL('./__fixtures__/official-server.js', import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 全部客户端选项:声明 roots / sampling / elicitation 能力。 */
function clientCallbacks(log = {}) {
  return {
    roots: [{ uri: 'file:///workspace', name: 'workspace' }],
    sampling: async (params) => {
      log.sampling = params
      return { model: 'test-model', role: 'assistant', content: { type: 'text', text: 'hi there' }, stopReason: 'endTurn' }
    },
    elicitation: async (params) => {
      log.elicitation = params
      return { action: 'accept', content: { ok: true } }
    },
  }
}

function byRaw(tools) {
  return Object.fromEntries(tools.map((t) => [t._mcp.rawName, t]))
}

describe('interop over stdio (official server)', () => {
  let client
  const log = {}
  const logs = []

  before(async () => {
    client = await createMCPClient({
      transport: 'stdio',
      command: process.execPath,
      args: [FIXTURE],
      name: 'official',
      requestTimeoutMs: 10000,
      onStderr: () => {},
      onLog: (m) => logs.push(m),
      ...clientCallbacks(log),
    })
  })
  after(async () => { await client?.close() })

  test('MCP-1: answers server-initiated ping / roots / elicitation / sampling', async () => {
    const tools = byRaw(await client.listTools())
    const started = Date.now()
    const out = JSON.parse(await tools.ask_client.execute({}))
    assert.ok(Date.now() - started < 3000, 'server requests must be answered, not left to time out')
    assert.equal(out.ping, 'ok')
    assert.deepEqual(out.roots, [{ uri: 'file:///workspace', name: 'workspace' }])
    assert.deepEqual(out.elicitation, { action: 'accept', content: { ok: true } })
    assert.deepEqual(out.sampling, { model: 'test-model', text: 'hi there' })
    assert.equal(log.elicitation.mode, 'form')
    assert.equal(log.sampling.maxTokens, 20)
  })

  test('MCP-2: inbound notifications/cancelled aborts the inbound handler, not our own request', async () => {
    let aborted = false
    const c = await createMCPClient({
      transport: 'stdio',
      command: process.execPath,
      args: [FIXTURE],
      requestTimeoutMs: 10000,
      onStderr: () => {},
      elicitation: (_params, { signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { aborted = true; resolve({ action: 'cancel' }) })
      }),
    })
    try {
      const tools = byRaw(await c.listTools())
      // 同时让一个自己的请求在途:取消通知不得误伤它。
      const slow = tools.slow.execute({ steps: 3, delayMs: 100 })
      assert.equal(await tools.abandon_elicitation.execute({}), 'abandoned')
      assert.equal(await slow, 'done after 3 steps')
      await sleep(50)
      assert.equal(aborted, true, 'the elicitation handler should see the abort')
    } finally {
      await c.close()
    }
  })

  test('MCP-5: embedded resource text and resource_link reach the model', async () => {
    const tools = byRaw(await client.listTools())
    const text = await tools.embedded.execute({})
    assert.match(text, /\[mcp:resource uri=file:\/\/\/a\/config\.yaml mimeType=text\/yaml\]\nport: 8080/)
    assert.match(text, /\[mcp:resource_link uri=file:\/\/\/a\/other\.md name=other\.md mimeType=text\/markdown\]\nAnother file/)
  })

  test('MCP-13: progress notifications reach the caller', async () => {
    const seen = []
    const result = await client.callTool('slow', { steps: 3, delayMs: 30 }, { onProgress: (p) => seen.push(p) })
    assert.equal(result.content[0].text, 'done after 3 steps')
    assert.deepEqual(seen.map((p) => p.progress), [1, 2, 3])
    assert.equal(seen[2].message, 'step 3')
  })

  test('MCP-13: progress resets the timeout for long tools', async () => {
    const c = await createMCPClient({
      transport: 'stdio', command: process.execPath, args: [FIXTURE], onStderr: () => {}, requestTimeoutMs: 400,
    })
    try {
      // 总时长 ~1s,远超 400ms 单次超时;每 200ms 一次进度 → 不应超时。
      const r = await c.callTool('slow', { steps: 5, delayMs: 200 })
      assert.equal(r.content[0].text, 'done after 5 steps')
    } finally {
      await c.close()
    }
  })

  test('MCP-14: logging/setLevel + notifications/message', async () => {
    await client.setLoggingLevel('debug')
    const tools = byRaw(await client.listTools())
    await tools.log_something.execute({})
    await sleep(50)
    const hit = logs.find((m) => m.logger === 'fixture')
    assert.ok(hit, 'log notification should be delivered')
    assert.equal(hit.level, 'warning')
    assert.equal(hit.serverName, 'official')
  })

  test('MCP-15: ping', async () => {
    const ms = await client.ping()
    assert.equal(typeof ms, 'number')
  })

  test('MCP-16: resources list / templates / read', async () => {
    const resources = await client.listResources()
    assert.ok(resources.some((r) => r.uri === 'file:///readme.md'))
    const templates = await client.listResourceTemplates()
    assert.ok(templates.some((t) => t.uriTemplate === 'note://{id}'))
    const read = await client.readResource('note://n-1')
    assert.equal(read.contents[0].text, 'note n-1')
  })

  test('MCP-17: prompts + completion', async () => {
    const prompts = await client.listPrompts()
    assert.ok(prompts.some((p) => p.name === 'greet'))
    const got = await client.getPrompt('greet', { name: 'Ada' })
    assert.equal(got.messages[0].content.text, 'Please greet Ada.')
    const completion = await client.complete({ type: 'ref/resource', uri: 'note://{id}' }, { name: 'id', value: 'n-' })
    assert.deepEqual(completion.values, ['n-1', 'n-2'])
  })

  test('MCP-18: structuredContent validated against outputSchema', async () => {
    const tools = byRaw(await client.listTools())
    assert.equal(await tools.structured.execute({}), '{"total":2,"names":["a","b"]}')
  })

  test('MCP-19: server info and negotiated version recorded', () => {
    assert.equal(client.protocolVersion, '2025-11-25')
    assert.equal(client.instructions, 'Fixture server built with the official SDK.')
    assert.equal(client.serverInfo.name, 'official-fixture')
  })
})

describe('stdio environment and shutdown', () => {
  test('MCP-4: env adds to the inherited environment instead of replacing it', async () => {
    // 用 PATH 查找的 `node`:env 若整体替换,PATH 丢失 → ENOENT。
    const c = await createMCPClient({
      transport: 'stdio',
      command: 'node',
      args: [FIXTURE],
      env: { SOME_TOKEN: 'x' },
      onStderr: () => {},
      requestTimeoutMs: 10000,
    })
    assert.equal(c.state, 'ready')
    await c.close()
  })

  test('MCP-6: close() escalates to SIGKILL when the server ignores SIGTERM', async () => {
    // 一个忽略 SIGTERM、stdin 关了也不退的最小服务端。
    const script = `
      process.on('SIGTERM', () => {})
      process.stdin.on('data', (d) => {
        for (const line of String(d).split('\\n').filter(Boolean)) {
          const m = JSON.parse(line)
          if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'stubborn', version: '1' } } }) + '\\n')
        }
      })
      setInterval(() => {}, 1000)`
    const c = await createMCPClient({
      transport: 'stdio', command: process.execPath, args: ['-e', script],
      closeGraceMs: 100, killGraceMs: 100, onStderr: () => {},
    })
    const started = Date.now()
    await c.close()
    assert.ok(Date.now() - started < 3000, 'close() must return')
  })
})

describe('interop over HTTP (official Streamable HTTP + SSE servers)', () => {
  let sdk
  let httpServer
  let baseUrl
  let StreamableHTTPServerTransport
  let SSEServerTransport
  const streamable = new Map()
  const sse = new Map()

  before(async () => {
    sdk = await loadOfficialSdk()
    ;({ StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js'))
    ;({ SSEServerTransport } = await import('@modelcontextprotocol/sdk/server/sse.js'))
    httpServer = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://x')
      if (u.pathname === '/sse' && req.method === 'GET') {
        const t = new SSEServerTransport('/messages', res)
        sse.set(t.sessionId, t)
        await buildOfficialServer(sdk).connect(t)
        return
      }
      if (u.pathname === '/messages' && req.method === 'POST') {
        const t = sse.get(u.searchParams.get('sessionId'))
        if (!t) { res.writeHead(404).end(); return }
        await t.handlePostMessage(req, res)
        return
      }
      if (u.pathname === '/mcp') {
        const sid = req.headers['mcp-session-id']
        if (sid && streamable.has(sid)) { await streamable.get(sid).handleRequest(req, res); return }
        if (sid) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }))
          return
        }
        if (req.method !== 'POST') { res.writeHead(400).end(); return }
        const t = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => streamable.set(id, t),
        })
        await buildOfficialServer(sdk).connect(t)
        await t.handleRequest(req, res)
        return
      }
      res.writeHead(404).end()
    })
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r))
    baseUrl = `http://127.0.0.1:${httpServer.address().port}`
  })

  after(async () => {
    for (const t of streamable.values()) await t.close().catch(() => {})
    for (const t of sse.values()) await t.close().catch(() => {})
    httpServer.closeAllConnections?.()
    await new Promise((r) => httpServer.close(r))
  })

  test('MCP-3: legacy SSE waits for the endpoint event (official SSEServerTransport)', async () => {
    const c = await createMCPClient({ transport: 'sse', url: `${baseUrl}/sse`, requestTimeoutMs: 5000 })
    try {
      const tools = byRaw(await c.listTools())
      assert.equal(await tools.echo.execute({ text: 'via sse' }), 'via sse')
    } finally {
      await c.close()
    }
  })

  test('MCP-1 over Streamable HTTP: server requests ride the POST response stream', async () => {
    const log = {}
    const c = await createMCPClient({ transport: 'http', url: `${baseUrl}/mcp`, requestTimeoutMs: 5000, ...clientCallbacks(log) })
    try {
      const out = JSON.parse(await byRaw(await c.listTools()).ask_client.execute({}))
      assert.equal(out.ping, 'ok')
      assert.equal(out.sampling.text, 'hi there')
    } finally {
      await c.close()
    }
  })

  test('MCP-7: list_changed sent outside any request arrives on the standalone GET stream', async () => {
    const changes = []
    const c = await createMCPClient({
      transport: 'http', url: `${baseUrl}/mcp`, requestTimeoutMs: 5000,
      onToolsChanged: (tools) => changes.push(tools.map((t) => t._mcp.rawName)),
    })
    try {
      await sleep(100) // 让独立流先建立
      await byRaw(await c.listTools()).add_tool_later.execute({})
      for (let i = 0; i < 40 && changes.length === 0; i++) await sleep(50)
      assert.ok(changes.length > 0, 'onToolsChanged should fire')
      assert.ok(changes.at(-1).includes('late_tool'))
    } finally {
      await c.close()
    }
  })

  test('MCP-8: session 404 triggers re-initialize and the call succeeds', async () => {
    const c = await createMCPClient({ transport: 'http', url: `${baseUrl}/mcp`, requestTimeoutMs: 5000 })
    try {
      const tools = byRaw(await c.listTools())
      for (const t of streamable.values()) await t.close().catch(() => {})
      streamable.clear()
      assert.equal(await tools.echo.execute({ text: 'after expiry' }), 'after expiry')
      assert.equal(c.state, 'ready')
      assert.equal(c.sessionRecoveries, 1)
    } finally {
      await c.close()
    }
  })

  test('MCP-12: transport "auto" picks Streamable HTTP when available', async () => {
    const c = await createMCPClient({ transport: 'auto', url: `${baseUrl}/mcp`, requestTimeoutMs: 5000 })
    try {
      assert.equal(c.transportName, 'http')
      assert.equal(await byRaw(await c.listTools()).echo.execute({ text: 'x' }), 'x')
    } finally {
      await c.close()
    }
  })

  test('MCP-12: transport "auto" falls back to legacy SSE on 4xx', async () => {
    // /sse 对 POST 回 404 → 回退到 GET /sse 的传统传输。
    const c = await createMCPClient({ transport: 'auto', url: `${baseUrl}/sse`, requestTimeoutMs: 5000 })
    try {
      assert.equal(c.transportName, 'sse')
      assert.equal(await byRaw(await c.listTools()).echo.execute({ text: 'y' }), 'y')
    } finally {
      await c.close()
    }
  })
})

describe('protocol version negotiation (MCP-19)', () => {
  test('rejects a server answering with an unsupported version', async () => {
    const script = `
      process.stdin.on('data', (d) => {
        for (const line of String(d).split('\\n').filter(Boolean)) {
          const m = JSON.parse(line)
          if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '1999-01-01', capabilities: {}, serverInfo: { name: 'old', version: '1' } } }) + '\\n')
        }
      })`
    await assert.rejects(
      createMCPClient({ transport: 'stdio', command: process.execPath, args: ['-e', script], onStderr: () => {} }),
      (err) => err instanceof MCPProtocolError && err.kind === 'protocol_version_mismatch',
    )
  })
})

// 保证 fixture 能独立以 stdio 方式启动(examples / 手工排查会这样用)。
test('fixture starts standalone over stdio', async () => {
  const child = spawn(process.execPath, [FIXTURE], { stdio: ['pipe', 'pipe', 'ignore'] })
  const line = await new Promise((resolve, reject) => {
    child.stdout.once('data', (d) => resolve(String(d)))
    child.once('error', reject)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n')
  })
  child.kill()
  assert.match(line, /"protocolVersion":"2025-11-25"/)
})
