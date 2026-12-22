/**
 * 任务（tasks，协议 2025-11-25）：task 增强的 tools/call、tasks/get、tasks/result、
 * tasks/list、tasks/cancel、notifications/tasks/status，以及 taskSupport 的协商规则。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  CallToolResultSchema, CreateTaskResultSchema, TaskStatusNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { startWorkspaceServer } from '../workspace-server.js'

const RELATED_TASK = 'io.modelcontextprotocol/related-task'

let server
let client
const statusEvents = []

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时')
    await new Promise(r => setTimeout(r, 20))
  }
}

const createTask = (name, args, task = {}, extra = {}) =>
  client.request({ method: 'tools/call', params: { name, arguments: args, task } }, CreateTaskResultSchema, extra)

before(async () => {
  server = await startWorkspaceServer({ port: 0, timeScale: 0.2 })
  client = new Client({ name: 'tasks-test', version: '1.0.0' })
  client.onerror = () => {}
  client.setNotificationHandler(TaskStatusNotificationSchema, n => { statusEvents.push(n.params) })
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
  await client.listTools()
})

after(async () => {
  await client?.close()
  await server?.close()
})

test('export_report 以任务方式执行：CreateTaskResult → tasks/get → tasks/result', async () => {
  const progress = []
  const created = await createTask('export_report', { format: 'markdown', tag: '架构' }, { ttl: 30_000 }, {
    onprogress: p => progress.push(p.progress),
  })
  const { task } = created
  assert.equal(task.status, 'working')
  assert.equal(task.ttl, 30_000)
  assert.equal(task.pollInterval, 500)
  assert.ok(Date.parse(task.createdAt) && Date.parse(task.lastUpdatedAt))
  assert.match(created._meta['io.modelcontextprotocol/model-immediate-response'], /后台/)

  const polled = await client.experimental.tasks.getTask(task.taskId)
  assert.equal(polled.taskId, task.taskId)
  assert.ok(['working', 'completed'].includes(polled.status))

  // tasks/result 阻塞到任务结束，返回原本的 CallToolResult 并带上 related-task
  const result = await client.experimental.tasks.getTaskResult(task.taskId, CallToolResultSchema)
  assert.match(result.content[0].text, /# 知识库报表：架构/)
  assert.deepEqual(result._meta[RELATED_TASK], { taskId: task.taskId })

  const done = await client.experimental.tasks.getTask(task.taskId)
  assert.equal(done.status, 'completed')
  await waitFor(() => statusEvents.some(s => s.taskId === task.taskId && s.status === 'completed'))
  // 任务期间进度通知仍按原 progressToken 送达
  await waitFor(() => progress.length === 5)
  assert.deepEqual(progress, [1, 2, 3, 4, 5])
})

test('callToolStream 自动走任务（taskSupport: required 的 rebuild_index）', async () => {
  const kinds = []
  let final
  for await (const msg of client.experimental.tasks.callToolStream({ name: 'rebuild_index', arguments: {} })) {
    kinds.push(msg.type)
    if (msg.type === 'result') final = msg.result
    if (msg.type === 'error') throw msg.error
  }
  assert.equal(kinds[0], 'taskCreated')
  assert.equal(kinds.at(-1), 'result')
  assert.match(final.content[0].text, /索引已重建/)
})

test('taskSupport 协商：required 不带 task、forbidden 带 task 都返回 -32601', async () => {
  await assert.rejects(
    client.request({ method: 'tools/call', params: { name: 'rebuild_index', arguments: {} } }, CallToolResultSchema),
    err => err.code === -32601 && /任务/.test(err.message),
  )
  await assert.rejects(createTask('search_notes', { query: '发布' }), err => err.code === -32601)
  // SDK 自己也会拦住对 required 工具的普通调用
  await assert.rejects(client.callTool({ name: 'rebuild_index', arguments: {} }))
})

test('tasks/cancel：进入 cancelled、发状态通知，重复取消与取结果都报错', async () => {
  const { task } = await createTask('export_report', { format: 'csv' })
  const cancelled = await client.experimental.tasks.cancelTask(task.taskId)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal((await client.experimental.tasks.getTask(task.taskId)).status, 'cancelled')
  await waitFor(() => statusEvents.some(s => s.taskId === task.taskId && s.status === 'cancelled'))

  await assert.rejects(client.experimental.tasks.cancelTask(task.taskId), err => err.code === -32602)
  await assert.rejects(client.experimental.tasks.getTaskResult(task.taskId, CallToolResultSchema), err => err.code === -32603)
})

test('参数不合法的任务直接失败，tasks/result 返回 isError 结果', async () => {
  const { task } = await createTask('export_report', { format: 'pdf' })
  const result = await client.experimental.tasks.getTaskResult(task.taskId, CallToolResultSchema)
  assert.equal(result.isError, true)
  assert.equal((await client.experimental.tasks.getTask(task.taskId)).status, 'failed')
})

test('tasks/list 分页（每页 10 条）与未知任务', async () => {
  for (let i = 0; i < 10; i++) await createTask('rebuild_index', {})
  const first = await client.experimental.tasks.listTasks()
  assert.equal(first.tasks.length, 10)
  assert.ok(first.nextCursor)
  const second = await client.experimental.tasks.listTasks(first.nextCursor)
  assert.ok(second.tasks.length >= 1)
  const ids = new Set([...first.tasks, ...second.tasks].map(t => t.taskId))
  assert.equal(ids.size, first.tasks.length + second.tasks.length)

  await assert.rejects(client.experimental.tasks.getTask('no-such-task'), err => err.code === -32602)
  await assert.rejects(client.experimental.tasks.listTasks('bad-cursor'), err => err.code === -32602)
})

test('ttl 被夹在 [1s, 10min]，到期后任务被清理', async () => {
  const { task } = await createTask('rebuild_index', {}, { ttl: 10 })
  assert.equal(task.ttl, 1000)
  const big = await createTask('rebuild_index', {}, { ttl: 3_600_000 })
  assert.equal(big.task.ttl, 600_000)
  await client.experimental.tasks.getTaskResult(task.taskId, CallToolResultSchema)
  await new Promise(r => setTimeout(r, 1100))
  await assert.rejects(client.experimental.tasks.getTask(task.taskId), err => err.code === -32602)
})
