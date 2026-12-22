/**
 * Streamable HTTP 传输细节（裸 fetch，逐条对照规范 2025-11-25）：
 * 状态码与请求头校验、JSON 与 SSE 两种响应、首个空事件、消息路由（POST 流 / 独立 GET 流）、
 * Last-Event-ID 续传、取消后不再响应、服务器→客户端请求、Origin 与 CORS、会话终止与过期。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startWorkspaceServer } from '../workspace-server.js'

let server
let nextId = 100

before(async () => {
  server = await startWorkspaceServer({ port: 0, timeScale: 0.2 })
})

after(async () => {
  await server?.close()
})

function post(body, { sid, version, headers = {}, signal } = {}) {
  return fetch(server.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sid && { 'Mcp-Session-Id': sid }),
      ...(version && { 'MCP-Protocol-Version': version }),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal,
  })
}

function get({ sid, version, lastEventId, headers = {}, signal } = {}) {
  return fetch(server.url, {
    headers: {
      Accept: 'text/event-stream',
      ...(sid && { 'Mcp-Session-Id': sid }),
      ...(version && { 'MCP-Protocol-Version': version }),
      ...(lastEventId && { 'Last-Event-ID': lastEventId }),
      ...headers,
    },
    signal,
  })
}

const request = (method, params) => ({ jsonrpc: '2.0', id: nextId++, method, ...(params && { params }) })

async function openSession(version = '2025-11-25', capabilities = {}) {
  const res = await post(request('initialize', { protocolVersion: version, capabilities, clientInfo: { name: 'raw', version: '1' } }))
  assert.equal(res.status, 200)
  const sid = res.headers.get('mcp-session-id')
  const body = await res.json()
  const negotiated = body.result.protocolVersion
  const ack = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { sid, version: negotiated })
  assert.equal(ack.status, 202)
  return { sid, version: negotiated, result: body.result }
}

/** 逐个产出 SSE 事件（含注释行之外的 id / retry / data）。 */
async function* sseEvents(res) {
  const decoder = new TextDecoder()
  let buf = ''
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const raw = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      const ev = { data: '' }
      const data = []
      let onlyComments = true
      for (const line of raw.split('\n')) {
        if (line.startsWith(':')) continue
        onlyComments = false
        const c = line.indexOf(':')
        const field = c === -1 ? line : line.slice(0, c)
        let value = c === -1 ? '' : line.slice(c + 1)
        if (value.startsWith(' ')) value = value.slice(1)
        if (field === 'id') ev.id = value
        else if (field === 'event') ev.event = value
        else if (field === 'retry') ev.retry = Number(value)
        else if (field === 'data') data.push(value)
      }
      if (onlyComments) continue
      ev.data = data.join('\n')
      ev.message = ev.data ? JSON.parse(ev.data) : null
      yield ev
    }
  }
}

async function readAll(res) {
  const events = []
  for await (const ev of sseEvents(res)) events.push(ev)
  return events
}

test('initialize：JSON 响应、会话 id、版本协商；通知回 202', async () => {
  const res = await post(request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '1' } }))
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /^application\/json/)
  const sid = res.headers.get('mcp-session-id')
  assert.match(sid, /^[\x21-\x7e]{16,}$/)
  const body = await res.json()
  assert.equal(body.result.protocolVersion, '2025-11-25')
  assert.equal(body.result.serverInfo.name, 'team-workspace')

  const old = await openSession('2024-11-05')
  assert.equal(old.version, '2024-11-05')
  const future = await openSession('2099-01-01')
  assert.equal(future.version, '2025-11-25')
})

test('请求校验：406 / 415 / 400 / 404', async () => {
  const { sid, version } = await openSession()
  const ping = request('ping')
  assert.equal((await post(ping, { sid, version, headers: { Accept: 'application/json' } })).status, 406)
  assert.equal((await post(ping, { sid, version, headers: { 'Content-Type': 'text/plain' } })).status, 415)

  const parse = await post('{oops', { sid, version })
  assert.equal(parse.status, 400)
  assert.equal((await parse.json()).error.code, -32700)
  const invalid = await post({ hello: 'world' }, { sid, version })
  assert.equal(invalid.status, 400)
  assert.equal((await invalid.json()).error.code, -32600)

  assert.equal((await post(ping)).status, 400) // 缺 Mcp-Session-Id
  assert.equal((await post(ping, { sid: 'no-such-session', version })).status, 404)
  assert.equal((await post(ping, { sid, version: '1999-01-01' })).status, 400)
  assert.equal((await post(ping, { sid })).status, 200) // 不带版本头按 2025-03-26 处理
  assert.equal((await post([ping, request('ping')], { sid, version })).status, 400) // 2025-11-25 不支持批量

  const reinit = await post(request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } }), { sid })
  assert.equal(reinit.status, 400)

  const put = await fetch(server.url, { method: 'PUT' })
  assert.equal(put.status, 405)
})

test('简单请求回 JSON；tools/call 回 SSE：首个空事件 → 相关日志 → 响应 → 关流', async () => {
  const { sid, version } = await openSession()
  const list = await post(request('resources/templates/list'), { sid, version })
  assert.match(list.headers.get('content-type'), /^application\/json/)
  assert.equal(list.headers.get('mcp-session-id'), sid)

  const call = request('tools/call', { name: 'workspace_stats', arguments: {} })
  const res = await post(call, { sid, version })
  assert.match(res.headers.get('content-type'), /^text\/event-stream/)
  const events = await readAll(res)
  assert.equal(events[0].data, '')
  assert.ok(events[0].id)
  assert.equal(events[1].message.method, 'notifications/message')
  const last = events.at(-1)
  assert.equal(last.message.id, call.id)
  assert.equal(last.message.result.structuredContent.archived, 2)
  const ids = events.map(e => e.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids.every(id => /^p\d+_\d+$/.test(id)))
})

test('2025-06-18 会话不发首个空事件', async () => {
  const { sid, version } = await openSession('2025-06-18')
  const events = await readAll(await post(request('tools/call', { name: 'workspace_stats', arguments: {} }), { sid, version }))
  assert.ok(events.every(e => e.message))
})

test('独立 GET 流：406 / 409；与请求无关的通知走 GET 流而不是 POST 流', async () => {
  const { sid, version } = await openSession()
  assert.equal((await get({ sid, version, headers: { Accept: 'application/json' } })).status, 406)
  const ac = new AbortController()
  const stream = await get({ sid, version, signal: ac.signal })
  assert.equal(stream.status, 200)
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/)
  assert.equal((await get({ sid, version })).status, 409)

  const standalone = []
  const reading = (async () => {
    try {
      for await (const ev of sseEvents(stream)) {
        standalone.push(ev)
        if (ev.message?.method === 'notifications/tools/list_changed') break
      }
    } catch { /* 主动断开 */ }
  })()
  const postEvents = await readAll(await post(request('tools/call', { name: 'enable_admin_tools', arguments: {} }), { sid, version }))
  await reading
  ac.abort()
  assert.ok(standalone.some(e => e.message?.method === 'notifications/tools/list_changed'))
  assert.ok(standalone.every(e => !e.id || e.id.startsWith('g_')))
  assert.ok(!postEvents.some(e => e.message?.method === 'notifications/tools/list_changed'))
})

test('断线续传：GET + Last-Event-ID 只回放同一条流之后的事件，并继续直到响应', async () => {
  const { sid, version } = await openSession()
  const call = request('tools/call', { name: 'export_report', arguments: { format: 'csv' }, _meta: { progressToken: 'resume-1' } })
  const ac = new AbortController()
  const res = await post(call, { sid, version, signal: ac.signal })
  let lastId
  const firstHalf = []
  try {
    for await (const ev of sseEvents(res)) {
      lastId = ev.id
      if (ev.message?.method === 'notifications/progress') {
        firstHalf.push(ev.message.params.progress)
        if (ev.message.params.progress === 1) break
      }
    }
  } finally {
    ac.abort()
  }
  assert.deepEqual(firstHalf, [1])

  // 立刻续传：先回放错过的，再接着收实时事件，最后是响应
  const resumed = await readAll(await get({ sid, version, lastEventId: lastId }))
  const progress = resumed.filter(e => e.message?.method === 'notifications/progress').map(e => e.message.params.progress)
  assert.deepEqual(progress, [2, 3, 4, 5])
  const final = resumed.at(-1)
  assert.equal(final.message.id, call.id)
  assert.match(final.message.result.content[0].text, /^id,title,tags/)
  assert.ok(resumed.every(e => e.id.startsWith(lastId.split('_')[0] + '_')))

  // 流已结束、没有可回放的消息 → 405；格式错误 → 400
  assert.equal((await get({ sid, version, lastEventId: final.id })).status, 405)
  assert.equal((await get({ sid, version, lastEventId: 'p999_1' })).status, 405)
  assert.equal((await get({ sid, version, lastEventId: 'garbage' })).status, 400)
})

test('断线后任务跑完再续传：一次性回放全部剩余事件', async () => {
  const { sid, version } = await openSession()
  const call = request('tools/call', { name: 'export_report', arguments: { format: 'markdown' }, _meta: { progressToken: 7 } })
  const ac = new AbortController()
  const res = await post(call, { sid, version, signal: ac.signal })
  let primingId
  try {
    for await (const ev of sseEvents(res)) {
      primingId = ev.id
      break
    }
  } finally {
    ac.abort()
  }
  await new Promise(r => setTimeout(r, 800))
  const resumed = await readAll(await get({ sid, version, lastEventId: primingId }))
  const progress = resumed.filter(e => e.message?.method === 'notifications/progress').map(e => e.message.params.progress)
  assert.deepEqual(progress, [1, 2, 3, 4, 5])
  assert.equal(resumed.at(-1).message.id, call.id)
})

test('取消：notifications/cancelled 之后流结束且没有响应', async () => {
  const { sid, version } = await openSession()
  const call = request('tools/call', { name: 'export_report', arguments: { format: 'csv' }, _meta: { progressToken: 'c' } })
  const res = await post(call, { sid, version })
  const events = []
  for await (const ev of sseEvents(res)) {
    events.push(ev)
    if (ev.message?.method === 'notifications/progress') {
      const ack = await post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: call.id, reason: '用户取消' } }, { sid, version })
      assert.equal(ack.status, 202)
    }
  }
  assert.ok(!events.some(e => e.message?.id === call.id))
  assert.ok(events.filter(e => e.message?.method === 'notifications/progress').length < 5)
})

test('服务器→客户端请求走 POST 流，客户端用新的 POST 回复（202）', async () => {
  const { sid, version } = await openSession('2025-11-25', { roots: {} })
  const call = request('tools/call', { name: 'list_workspace_roots', arguments: {} })
  const res = await post(call, { sid, version })
  let result
  for await (const ev of sseEvents(res)) {
    const msg = ev.message
    if (msg?.method === 'roots/list') {
      assert.ok(msg.id !== undefined)
      const ack = await post({ jsonrpc: '2.0', id: msg.id, result: { roots: [{ uri: 'file:///srv/wiki', name: 'wiki' }] } }, { sid, version })
      assert.equal(ack.status, 202)
    }
    if (msg?.id === call.id) result = msg.result
  }
  assert.match(result.content[0].text, /wiki：file:\/\/\/srv\/wiki/)

  // 客户端回 error 时工具给出 isError 结果
  const call2 = request('tools/call', { name: 'list_workspace_roots', arguments: {} })
  let result2
  for await (const ev of sseEvents(await post(call2, { sid, version }))) {
    if (ev.message?.method === 'roots/list') {
      await post({ jsonrpc: '2.0', id: ev.message.id, error: { code: -32603, message: '不给看' } }, { sid, version })
    }
    if (ev.message?.id === call2.id) result2 = ev.message.result
  }
  assert.equal(result2.isError, true)
  assert.match(result2.content[0].text, /不给看/)
})

test('Origin 校验与 CORS', async () => {
  const evil = await fetch(server.url, { method: 'POST', headers: { Origin: 'http://evil.example' } })
  assert.equal(evil.status, 403)

  const preflight = await fetch(server.url, {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST' },
  })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5173')
  assert.match(preflight.headers.get('access-control-allow-headers'), /Mcp-Session-Id/)
  assert.match(preflight.headers.get('access-control-allow-headers'), /Last-Event-ID/)
  assert.match(preflight.headers.get('access-control-allow-methods'), /DELETE/)

  const res = await post(request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'web', version: '1' } }), {
    headers: { Origin: 'http://127.0.0.1:8080' },
  })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8080')
  assert.match(res.headers.get('access-control-expose-headers'), /Mcp-Session-Id/)
  assert.match(res.headers.get('vary'), /Origin/)
})

test('DELETE 终止会话；管理端点让所有会话过期；healthz', async () => {
  const a = await openSession()
  const del = await fetch(server.url, { method: 'DELETE', headers: { 'Mcp-Session-Id': a.sid, 'MCP-Protocol-Version': a.version } })
  assert.equal(del.status, 200)
  assert.equal((await post(request('ping'), a)).status, 404)
  assert.equal((await fetch(server.url, { method: 'DELETE', headers: { 'Mcp-Session-Id': a.sid } })).status, 404)

  const b = await openSession()
  const expire = await fetch(`${server.publicUrl}/admin/expire-sessions`, { method: 'POST' })
  assert.equal(expire.status, 200)
  assert.ok((await expire.json()).expired >= 1)
  assert.equal((await post(request('ping'), b)).status, 404)

  const health = await fetch(`${server.publicUrl}/healthz`)
  assert.equal(health.status, 200)
  assert.equal((await health.json()).ok, true)
})

test('旧版 SSE 的 /messages：缺 sessionId 400，未知会话 404', async () => {
  const headers = { 'Content-Type': 'application/json' }
  const body = JSON.stringify(request('ping'))
  assert.equal((await fetch(`${server.publicUrl}/messages`, { method: 'POST', headers, body })).status, 400)
  assert.equal((await fetch(`${server.publicUrl}/messages?sessionId=nope`, { method: 'POST', headers, body })).status, 404)
})
