/**
 * stdio 传输：用官方 SDK 的 StdioClientTransport 拉起子进程，验证握手、分页、
 * 结构化输出、嵌入资源、进度通知、日志级别与 tools/list_changed。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  LoggingMessageNotificationSchema, ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js'

const SERVER = fileURLToPath(new URL('../workspace-server.js', import.meta.url))

let client
let transport
const logs = []
const toolListChanges = []

before(async () => {
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER, '--time-scale', '0.2'],
    stderr: 'pipe',
  })
  client = new Client({ name: 'stdio-test', version: '1.0.0' })
  client.setNotificationHandler(LoggingMessageNotificationSchema, n => { logs.push(n.params) })
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { toolListChanges.push(Date.now()) })
  await client.connect(transport)
})

after(async () => {
  await client?.close()
})

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时')
    await new Promise(r => setTimeout(r, 20))
  }
}

test('initialize：版本、serverInfo、instructions、能力', () => {
  const info = client.getServerVersion()
  assert.equal(info.name, 'team-workspace')
  assert.equal(info.title, '团队知识库')
  assert.equal(info.version, '1.0.0')
  assert.match(client.getInstructions(), /n-001/)
  const caps = client.getServerCapabilities()
  assert.deepEqual(caps.tools, { listChanged: true })
  assert.deepEqual(caps.resources, { subscribe: true, listChanged: true })
  assert.deepEqual(caps.tasks.requests, { tools: { call: {} } })
  assert.ok(caps.completions && caps.logging && caps.prompts)
})

test('tools/list 分页：每页 8 个，stdio 模式没有 connect_calendar', async () => {
  const first = await client.listTools()
  assert.equal(first.tools.length, 8)
  assert.ok(first.nextCursor)
  const second = await client.listTools({ cursor: first.nextCursor })
  assert.equal(second.nextCursor, undefined)
  const names = [...first.tools, ...second.tools].map(t => t.name)
  assert.equal(names.length, 13)
  assert.ok(!names.includes('connect_calendar'))
  assert.ok(!names.includes('purge_archived'))
  const exportTool = first.tools.find(t => t.name === 'export_report')
  assert.deepEqual(exportTool.execution, { taskSupport: 'optional' })
  const search = first.tools.find(t => t.name === 'search_notes')
  assert.equal(search.annotations.readOnlyHint, true)
  assert.ok(search.outputSchema)

  await assert.rejects(client.listTools({ cursor: 'not-a-cursor' }), err => err.code === -32602)
})

test('search_notes 返回 structuredContent（SDK 按 outputSchema 校验）', async () => {
  const res = await client.callTool({ name: 'search_notes', arguments: { query: '发布', limit: 3 } })
  assert.ok(!res.isError)
  assert.ok(res.structuredContent.total >= 2)
  assert.equal(res.structuredContent.results.length, 3)
  assert.equal(res.structuredContent.results[0].id, 'n-002')
  assert.deepEqual(JSON.parse(res.content[0].text), res.structuredContent)
})

test('read_note 返回嵌入资源；未知编号是 isError 结果而非协议错误', async () => {
  const res = await client.callTool({ name: 'read_note', arguments: { id: 'n-003' } })
  const embedded = res.content.find(c => c.type === 'resource')
  assert.equal(embedded.resource.uri, 'note://n-003')
  assert.equal(embedded.resource.mimeType, 'text/markdown')
  assert.match(embedded.resource.text, /^# 值班手册/)

  const missing = await client.callTool({ name: 'read_note', arguments: { id: 'n-999' } })
  assert.equal(missing.isError, true)

  const invalid = await client.callTool({ name: 'read_note', arguments: {} })
  assert.equal(invalid.isError, true)
  assert.match(invalid.content[0].text, /缺少必填参数 id/)
})

test('export_report 发送 5 次递增的进度通知', async () => {
  const progress = []
  const res = await client.callTool(
    { name: 'export_report', arguments: { format: 'markdown', tag: '值班' } },
    undefined,
    { onprogress: p => progress.push(p) },
  )
  assert.match(res.content[0].text, /# 知识库报表：值班/)
  // The official client dispatches notifications asynchronously. The JSON-RPC response can
  // resolve callTool() while the final, already-received progress handler is still queued.
  await waitFor(() => progress.length === 5)
  assert.deepEqual(progress.map(p => p.progress), [1, 2, 3, 4, 5])
  assert.ok(progress.every(p => p.total === 5 && p.message))
})

test('logging/setLevel 控制 notifications/message', async () => {
  logs.length = 0
  await client.setLoggingLevel('debug')
  await client.callTool({ name: 'workspace_stats', arguments: {} })
  await waitFor(() => logs.some(l => l.level === 'debug'))
  assert.ok(logs.some(l => l.level === 'info' && l.logger === 'workspace' && /workspace_stats/.test(l.data)))

  logs.length = 0
  await client.setLoggingLevel('error')
  await client.callTool({ name: 'workspace_stats', arguments: {} })
  await new Promise(r => setTimeout(r, 100))
  assert.equal(logs.length, 0)
  await client.setLoggingLevel('info')

  await assert.rejects(client.setLoggingLevel('verbose'), err => err.code === -32602)
})

test('enable_admin_tools 触发 tools/list_changed，purge_archived 出现', async () => {
  const res = await client.callTool({ name: 'enable_admin_tools', arguments: {} })
  assert.ok(!res.isError)
  await waitFor(() => toolListChanges.length > 0)
  const all = []
  let cursor
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined)
    all.push(...page.tools)
    cursor = page.nextCursor
  } while (cursor)
  assert.ok(all.some(t => t.name === 'purge_archived' && t.annotations.destructiveHint === true))
})

test('未知方法 -32601，ping 正常', async () => {
  await client.ping()
  await assert.rejects(
    client.request({ method: 'nope/nothing', params: {} }, LoggingMessageNotificationSchema),
    err => err.code === -32601,
  )
})
