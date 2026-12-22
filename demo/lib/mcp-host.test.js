import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

import { createMcpHost, sampleMcpReadme } from './mcp-host.js'
import { parseMcpConfig } from '../../src/index.js'

const SERVER = fileURLToPath(new URL('../mcp-servers/workspace-server.js', import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitPending(host, kind) {
  for (let i = 0; i < 100; i++) {
    const p = host.pending().find((x) => x.kind === kind)
    if (p) return p
    await sleep(20)
  }
  throw new Error(`no pending ${kind}`)
}

test('elicitation and approval become pending items the page can answer', async () => {
  const events = []
  const host = createMcpHost()
  const fakeRes = { write: (line) => events.push(JSON.parse(line.slice(6)).name) }
  const detach = host.attach(fakeRes)
  host.manager.addServers({ mcpServers: { ws: { command: process.execPath, args: [SERVER] } } })
  try {
    await host.manager.connectAll()
    const tools = Object.fromEntries(host.manager.getTools().map((t) => [t._mcp.rawName, t]))

    // create_note:服务端发表单 → 页面填写
    const creating = tools.create_note.execute({ title: '宿主测试', body: 'x' })
    const form = await waitPending(host, 'elicitation')
    assert.equal(form.mode, 'form')
    assert.equal(form.serverName, 'ws')
    assert.ok(form.requestedSchema.properties.confirm)
    assert.equal(host.respond(form.id, { action: 'accept', content: { confirm: true, visibility: 'team' } }), true)
    assert.equal(host.respond(form.id, { action: 'accept' }), false, 'second answer is a no-op')
    assert.doesNotMatch(String(await creating), /^Error/)

    // delete_note:破坏性 → 页面确认;拒绝后模型收到"用户拒绝"
    const deleting = tools.delete_note.execute({ id: 'n-001' })
    const approval = await waitPending(host, 'approval')
    assert.equal(approval.rawName, 'delete_note')
    host.respond(approval.id, { approved: false })
    assert.match(await deleting, /declined by the user/)

    // 只读工具不问
    assert.doesNotMatch(String(await tools.search_notes.execute({ query: '值班' })), /declined/)
    assert.equal(host.pending().length, 0)
    assert.ok(events.includes('mcp.interaction') && events.includes('mcp.interaction.settled'))
    assert.ok(host.logs().length > 0, 'server log notifications are kept for the panel')
  } finally {
    detach()
    await host.close()
  }
})

test('sample README parses into the two demo servers', () => {
  const { servers } = parseMcpConfig(sampleMcpReadme({ workspaceUrl: 'http://127.0.0.1:3921/mcp' }), { env: {} })
  assert.deepEqual(servers.map((s) => [s.name, s.options.transport]), [['workspace', 'stdio'], ['workspace-cloud', 'auto']])
  assert.equal(servers[0].options.env.WORKSPACE_TEAM, '平台组')
})
