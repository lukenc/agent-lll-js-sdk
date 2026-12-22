/**
 * SSE 轮询模式（服务器主动断开、客户端带 Last-Event-ID 轮询，2025-11-25）与
 * 旧版 HTTP+SSE 传输（2024-11-05），都用官方 SDK 客户端驱动。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { ElicitRequestSchema, LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { startWorkspaceServer } from '../workspace-server.js'

let polling
let plain

before(async () => {
  ;[polling, plain] = await Promise.all([
    startWorkspaceServer({ port: 0, ssePolling: true, timeScale: 0.2 }),
    startWorkspaceServer({ port: 0, timeScale: 0.2 }),
  ])
})

after(async () => {
  await Promise.all([polling?.close(), plain?.close()])
})

test('轮询模式：POST 的 SSE 流只带一个带 id 与 retry 的空事件就断开', async () => {
  const init = await fetch(polling.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }),
  })
  const sid = init.headers.get('mcp-session-id')
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': '2025-11-25' }
  await fetch(polling.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
  const res = await fetch(polling.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workspace_stats', arguments: {} } }),
  })
  const body = await res.text()
  assert.match(body, /^id: p\d+_\d+\nretry: 500\ndata: \n\n$/)

  // 带着这个 id 来取，拿到日志与最终响应
  const lastEventId = /^id: (\S+)/.exec(body)[1]
  const resumed = await fetch(polling.url, { headers: { ...headers, Accept: 'text/event-stream', 'Last-Event-ID': lastEventId } })
  const text = await resumed.text()
  assert.match(text, /"method":"notifications\/message"/)
  assert.match(text, /"id":2,"result"/)
})

test('轮询模式：SDK 客户端靠 Last-Event-ID 重连完成工具调用（含进度与征询）', async () => {
  const client = new Client({ name: 'polling-test', version: '1.0.0' }, { capabilities: { elicitation: {} } })
  client.onerror = () => {}
  const asked = []
  client.setRequestHandler(ElicitRequestSchema, async req => {
    asked.push(req.params.message)
    // 用户想了一会儿：期间客户端的轮询拿不到新事件，服务器要挂住连接而不是空手断开
    await new Promise(r => setTimeout(r, 1200))
    return { action: 'accept', content: { confirm: true } }
  })
  await client.connect(new StreamableHTTPClientTransport(new URL(polling.url)))

  const progress = []
  const report = await client.callTool(
    { name: 'export_report', arguments: { format: 'csv', tag: '规范' } },
    undefined,
    { onprogress: p => progress.push(p.progress) },
  )
  assert.match(report.content[0].text, /n-010,数据库变更规范/)
  assert.deepEqual(progress, [1, 2, 3, 4, 5])

  const created = await client.callTool({ name: 'create_note', arguments: { title: '轮询下新建', body: '正文', tags: ['演示'] } })
  assert.match(created.content[0].text, /已创建笔记 n-013/)
  assert.equal(asked.length, 1)
  await client.close()
})

test('旧版 HTTP+SSE：endpoint 事件、初始化、工具调用、服务器日志', async () => {
  const client = new Client({ name: 'legacy-sse-test', version: '1.0.0' })
  client.onerror = () => {}
  const logs = []
  client.setNotificationHandler(LoggingMessageNotificationSchema, n => { logs.push(n.params.data) })
  await client.connect(new SSEClientTransport(new URL(plain.sseUrl)))
  assert.equal(client.getServerVersion().name, 'team-workspace')

  const { tools } = await client.listTools()
  assert.equal(tools.length, 8)
  const res = await client.callTool({ name: 'search_notes', arguments: { query: '值班', tag: '值班' } })
  assert.ok(res.structuredContent.results.some(r => r.id === 'n-003'))
  assert.ok(logs.some(l => /search_notes/.test(l)))
  assert.equal(plain.stats().sseSessions, 1)
  await client.close()
  // 关闭 SSE 连接后会话随之清理
  const start = Date.now()
  while (plain.stats().sseSessions !== 0 && Date.now() - start < 2000) await new Promise(r => setTimeout(r, 20))
  assert.equal(plain.stats().sseSessions, 0)
})

test('旧版 SSE 的 GET 首个事件是 endpoint', async () => {
  const ac = new AbortController()
  const res = await fetch(plain.sseUrl, { headers: { Accept: 'text/event-stream' }, signal: ac.signal })
  const reader = res.body.getReader()
  const { value } = await reader.read()
  ac.abort()
  assert.match(new TextDecoder().decode(value), /^event: endpoint\ndata: \/messages\?sessionId=[\w-]+\n\n/)
})
