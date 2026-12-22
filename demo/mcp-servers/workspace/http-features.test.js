/**
 * Streamable HTTP + 官方 SDK 客户端：资源（分页/模板/文本/二进制/订阅）、提示词、补全、
 * 表单征询、采样（含带工具的采样）、roots、服务器 ping、tools/list_changed、取消、会话过期。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  CreateMessageRequestSchema, ElicitRequestSchema, ListRootsRequestSchema, LoggingMessageNotificationSchema,
  ResourceListChangedNotificationSchema, ResourceUpdatedNotificationSchema, ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { startWorkspaceServer } from '../workspace-server.js'

let server
let client
const seen = { logs: [], updated: [], resourceListChanged: 0, toolListChanged: 0 }
const elicitations = []
const samplings = []
let elicitAnswer = { action: 'accept', content: { confirm: true } }

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时')
    await new Promise(r => setTimeout(r, 20))
  }
}

function samplingReply(params) {
  // 带工具的采样：第一轮要求调用 lookup_owner，拿到 tool_result 后给出结论
  if (params.tools) {
    const last = params.messages.at(-1)
    const results = Array.isArray(last.content) ? last.content.filter(c => c.type === 'tool_result') : []
    if (results.length === 0) {
      return {
        role: 'assistant',
        model: 'test-model-tools',
        stopReason: 'toolUse',
        content: [
          { type: 'text', text: '我先查一下负责人。' },
          { type: 'tool_use', id: 'call-1', name: 'lookup_owner', input: { area: '发布' } },
        ],
      }
    }
    const owner = results[0].content[0].text
    return { role: 'assistant', model: 'test-model-tools', stopReason: 'endTurn', content: { type: 'text', text: `建议联系：${owner}` } }
  }
  return {
    role: 'assistant',
    model: 'test-model-fast',
    stopReason: 'endTurn',
    content: { type: 'text', text: '第一句。第二句。第三句。' },
  }
}

before(async () => {
  server = await startWorkspaceServer({ port: 0, timeScale: 0.2 })
  client = new Client(
    { name: 'http-features-test', version: '1.0.0' },
    { capabilities: { sampling: { tools: {} }, elicitation: { form: {} }, roots: { listChanged: true } } },
  )
  client.onerror = () => {}
  client.setRequestHandler(ElicitRequestSchema, req => {
    elicitations.push(req.params)
    return elicitAnswer
  })
  client.setRequestHandler(CreateMessageRequestSchema, req => {
    samplings.push(req.params)
    return samplingReply(req.params)
  })
  client.setRequestHandler(ListRootsRequestSchema, () => ({
    roots: [
      { uri: 'file:///home/demo/notes', name: '笔记目录' },
      { uri: 'file:///home/demo/projects' },
    ],
  }))
  client.setNotificationHandler(LoggingMessageNotificationSchema, n => { seen.logs.push(n.params) })
  client.setNotificationHandler(ResourceUpdatedNotificationSchema, n => { seen.updated.push(n.params.uri) })
  client.setNotificationHandler(ResourceListChangedNotificationSchema, () => { seen.resourceListChanged++ })
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { seen.toolListChanged++ })
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
  await client.listTools()
})

after(async () => {
  await client?.close()
  await server?.close()
})

test('resources/list 每页 5 条，含说明、笔记与 PNG 标志', async () => {
  const all = []
  let cursor
  let pages = 0
  do {
    const page = await client.listResources(cursor ? { cursor } : undefined)
    assert.ok(page.resources.length <= 5)
    all.push(...page.resources)
    cursor = page.nextCursor
    pages++
  } while (cursor)
  assert.equal(pages, 3)
  assert.equal(all.length, 14)
  assert.equal(all[0].uri, 'workspace://readme')
  assert.equal(all.at(-1).uri, 'workspace://logo.png')
  const note = all.find(r => r.uri === 'note://n-001')
  assert.equal(note.title, '新人入职指南')
  assert.equal(note.mimeType, 'text/markdown')
  assert.deepEqual(note.annotations.audience, ['user', 'assistant'])
  assert.equal(typeof note.annotations.priority, 'number')
})

test('resources/templates/list 与 resources/read（文本、二进制、标签、未找到）', async () => {
  const { resourceTemplates } = await client.listResourceTemplates()
  assert.deepEqual(resourceTemplates.map(t => t.uriTemplate), ['note://{id}', 'note://tag/{tag}'])

  const note = await client.readResource({ uri: 'note://n-006' })
  assert.match(note.contents[0].text, /^# 系统架构总览/)

  const logo = await client.readResource({ uri: 'workspace://logo.png' })
  assert.equal(logo.contents[0].mimeType, 'image/png')
  const png = Buffer.from(logo.contents[0].blob, 'base64')
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  const byTag = await client.readResource({ uri: 'note://tag/值班' })
  assert.match(byTag.contents[0].text, /n-003/)
  const encoded = await client.readResource({ uri: `note://tag/${encodeURIComponent('值班')}` })
  assert.equal(encoded.contents[0].text, byTag.contents[0].text)

  await assert.rejects(client.readResource({ uri: 'note://n-404' }), err => err.code === -32002)
  await assert.rejects(client.readResource({ uri: 'file:///etc/passwd' }), err => err.code === -32002)
})

test('订阅标签资源 → create_note（表单征询接受）→ resources/updated + list_changed', async () => {
  await client.subscribeResource({ uri: 'note://tag/发布' })
  elicitations.length = 0
  elicitAnswer = { action: 'accept', content: { confirm: true, visibility: 'private', extraTags: '演示，测试' } }
  const res = await client.callTool({
    name: 'create_note',
    arguments: { title: '发布检查清单', body: '- 回归用例全部通过\n- 回滚脚本已准备', tags: ['发布'] },
  })
  assert.ok(!res.isError, res.content[0].text)
  assert.match(res.content[0].text, /n-013/)

  assert.equal(elicitations.length, 1)
  const ask = elicitations[0]
  assert.match(ask.message, /发布检查清单/)
  assert.deepEqual(Object.keys(ask.requestedSchema.properties), ['confirm', 'visibility', 'extraTags'])
  assert.deepEqual(ask.requestedSchema.required, ['confirm'])
  assert.deepEqual(ask.requestedSchema.properties.visibility.enum, ['team', 'private'])
  assert.deepEqual(ask.requestedSchema.properties.visibility.enumNames, ['全组', '仅自己'])

  await waitFor(() => seen.updated.includes('note://tag/发布') && seen.resourceListChanged > 0)
  const created = await client.readResource({ uri: 'note://n-013' })
  assert.match(created.contents[0].text, /可见范围：仅自己/)
  assert.match(created.contents[0].text, /标签：发布、演示、测试/)

  await client.unsubscribeResource({ uri: 'note://tag/发布' })
})

test('征询被拒绝时不创建笔记', async () => {
  const before = (await client.callTool({ name: 'workspace_stats', arguments: {} })).structuredContent.total
  elicitAnswer = { action: 'decline' }
  const res = await client.callTool({ name: 'create_note', arguments: { title: '不会创建', body: '正文' } })
  assert.ok(!res.isError)
  assert.match(res.content[0].text, /拒绝/)
  const after = (await client.callTool({ name: 'workspace_stats', arguments: {} })).structuredContent.total
  assert.equal(after, before)
})

test('prompts/list 与 prompts/get（嵌入资源、缺少必填参数）', async () => {
  const { prompts } = await client.listPrompts()
  assert.deepEqual(prompts.map(p => p.name), ['weekly_report', 'explain_note'])
  assert.equal(prompts[0].arguments.find(a => a.name === 'team').required, true)

  const weekly = await client.getPrompt({ name: 'weekly_report', arguments: { team: '平台组' } })
  assert.match(weekly.messages[0].content.text, /平台组/)

  const explain = await client.getPrompt({ name: 'explain_note', arguments: { id: 'n-002' } })
  assert.equal(explain.messages[0].content.type, 'resource')
  assert.equal(explain.messages[0].content.resource.uri, 'note://n-002')

  await assert.rejects(client.getPrompt({ name: 'weekly_report', arguments: {} }), err => err.code === -32602)
  await assert.rejects(client.getPrompt({ name: 'nope' }), err => err.code === -32602)
})

test('completion/complete：提示词参数与资源模板参数', async () => {
  const team = await client.complete({ ref: { type: 'ref/prompt', name: 'weekly_report' }, argument: { name: 'team', value: '平' } })
  assert.deepEqual(team.completion, { values: ['平台组'], total: 1, hasMore: false })

  const ids = await client.complete({ ref: { type: 'ref/prompt', name: 'explain_note' }, argument: { name: 'id', value: 'n-01' } })
  assert.ok(ids.completion.values.includes('n-010'))
  assert.ok(ids.completion.values.every(v => v.startsWith('n-01')))

  const byTitle = await client.complete({ ref: { type: 'ref/prompt', name: 'explain_note' }, argument: { name: 'id', value: '值班手册' } })
  assert.deepEqual(byTitle.completion.values, ['n-003'])

  const tag = await client.complete({ ref: { type: 'ref/resource', uri: 'note://tag/{tag}' }, argument: { name: 'tag', value: '发' } })
  assert.deepEqual(tag.completion.values, ['发布'])

  await assert.rejects(
    client.complete({ ref: { type: 'ref/prompt', name: 'nope' }, argument: { name: 'x', value: '' } }),
    err => err.code === -32602,
  )
})

test('summarize_notes 通过 sampling/createMessage 借用客户端模型', async () => {
  samplings.length = 0
  const res = await client.callTool({ name: 'summarize_notes', arguments: { ids: ['n-002', 'n-008'] } })
  assert.ok(!res.isError, res.content[0].text)
  assert.match(res.content[0].text, /第一句。第二句。第三句。/)
  assert.match(res.content[0].text, /test-model-fast/)
  const req = samplings[0]
  assert.match(req.messages[0].content.text, /^请用三句话总结以下笔记：/)
  assert.match(req.messages[0].content.text, /灰度发布与回滚/)
  assert.equal(req.maxTokens, 400)
  assert.deepEqual(req.modelPreferences, { hints: [{ name: 'fast' }], speedPriority: 0.8 })
  assert.match(req.systemPrompt, /知识库助手/)
})

test('triage_question：带工具的采样循环（tool_use → tool_result → 结论）', async () => {
  samplings.length = 0
  const res = await client.callTool({ name: 'triage_question', arguments: { question: '周四的发布窗口能不能延后？' } })
  assert.ok(!res.isError, res.content[0].text)
  assert.match(res.content[0].text, /建议联系：发布 的负责人是 王磊/)
  assert.equal(samplings.length, 2)
  assert.equal(samplings[0].tools[0].name, 'lookup_owner')
  assert.deepEqual(samplings[0].toolChoice, { mode: 'auto' })
  const followUp = samplings[1].messages
  assert.equal(followUp[1].role, 'assistant')
  assert.ok(followUp[1].content.some(c => c.type === 'tool_use' && c.id === 'call-1'))
  assert.equal(followUp[2].role, 'user')
  assert.ok(followUp[2].content.every(c => c.type === 'tool_result' && c.toolUseId === 'call-1'))
})

test('list_workspace_roots 发出 roots/list；roots/list_changed 被记录', async () => {
  const res = await client.callTool({ name: 'list_workspace_roots', arguments: {} })
  assert.match(res.content[0].text, /笔记目录：file:\/\/\/home\/demo\/notes/)
  assert.match(res.content[0].text, /file:\/\/\/home\/demo\/projects/)
  seen.logs.length = 0
  await client.sendRootsListChanged()
  await waitFor(() => seen.logs.some(l => /根目录列表已变化/.test(l.data)))
})

test('ping_client：服务器向客户端发 ping', async () => {
  const res = await client.callTool({ name: 'ping_client', arguments: {} })
  assert.match(res.content[0].text, /往返 [\d.]+ ms/)
})

test('enable_admin_tools → 独立 GET 流送达 tools/list_changed', async () => {
  const before = seen.toolListChanged
  await client.callTool({ name: 'enable_admin_tools', arguments: {} })
  await waitFor(() => seen.toolListChanged > before)
  const names = []
  let cursor
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined)
    names.push(...page.tools.map(t => t.name))
    cursor = page.nextCursor
  } while (cursor)
  assert.ok(names.includes('purge_archived'))
  assert.ok(names.includes('connect_calendar'))
  const purged = await client.callTool({ name: 'purge_archived', arguments: {} })
  assert.match(purged.content[0].text, /已永久删除 2 篇/)
})

test('取消：notifications/cancelled 让 export_report 停止且不再响应', async () => {
  seen.logs.length = 0
  const ac = new AbortController()
  const progress = []
  const call = client.callTool(
    { name: 'export_report', arguments: { format: 'csv' } },
    undefined,
    { signal: ac.signal, onprogress: p => { progress.push(p); if (p.progress === 1) ac.abort('不要了') } },
  )
  await assert.rejects(call)
  await waitFor(() => seen.logs.some(l => /已被客户端取消/.test(l.data)))
  assert.equal(progress.length, 1)
})

test('会话过期后请求得到 404，新会话可以重新建立', async () => {
  assert.equal(server.expireSessions(), 1)
  await assert.rejects(client.callTool({ name: 'workspace_stats', arguments: {} }), err => /404/.test(String(err.code ?? err.message)))

  const fresh = new Client({ name: 'http-features-test-2', version: '1.0.0' })
  fresh.onerror = () => {}
  await fresh.connect(new StreamableHTTPClientTransport(new URL(server.url)))
  const res = await fresh.callTool({ name: 'workspace_stats', arguments: {} })
  assert.ok(res.structuredContent.total > 0)
  await fresh.close()
})
