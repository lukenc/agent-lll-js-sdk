/**
 * URL 模式征询（connect_calendar）：
 *   - 客户端未声明 elicitation.url → JSON-RPC 错误 -32042，data 里带授权链接；
 *     用户在页面上授权后客户端收到 notifications/elicitation/complete，重试即成功。
 *   - 客户端声明了 elicitation.url → 服务器发 elicitation/create（mode: url），
 *     用户在页面上授权后工具返回成功。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ElicitationCompleteNotificationSchema, ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { startWorkspaceServer } from '../workspace-server.js'

let server

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时')
    await new Promise(r => setTimeout(r, 20))
  }
}

/** 模拟用户：打开授权页，确认页面里有表单，再点「授权连接」或「拒绝」。 */
async function userDecides(url, decision) {
  const page = await fetch(url)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /连接工作日历/)
  const eid = new URL(url).searchParams.get('eid')
  assert.ok(html.includes(`value="${eid}"`))
  const res = await fetch(new URL('/connect/calendar', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: new URL(url).origin },
    body: new URLSearchParams({ eid, decision }),
  })
  assert.equal(res.status, 200)
  return res.text()
}

async function connectClient(elicitation, onElicit) {
  const client = new Client({ name: 'url-elicitation-test', version: '1.0.0' }, { capabilities: { elicitation } })
  client.onerror = () => {}
  const completions = []
  client.setNotificationHandler(ElicitationCompleteNotificationSchema, n => { completions.push(n.params.elicitationId) })
  if (onElicit) client.setRequestHandler(ElicitRequestSchema, onElicit)
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
  return { client, completions }
}

before(async () => {
  server = await startWorkspaceServer({ port: 0 })
})

after(async () => {
  await server?.close()
})

test('未声明 URL 征询：返回 -32042，页面授权后收到 complete 通知，重试成功', async () => {
  const { client, completions } = await connectClient({ form: {} })
  let error
  try {
    await client.callTool({ name: 'connect_calendar', arguments: {} })
  } catch (err) {
    error = err
  }
  assert.equal(error?.code, -32042)
  const [elicitation] = error.data.elicitations
  assert.equal(elicitation.mode, 'url')
  assert.ok(elicitation.elicitationId)
  assert.ok(elicitation.url.startsWith(`${server.publicUrl}/connect/calendar?eid=`))
  assert.match(elicitation.message, /日历/)

  const page = await userDecides(elicitation.url, 'approve')
  assert.match(page, /授权完成/)
  await waitFor(() => completions.includes(elicitation.elicitationId))

  const retry = await client.callTool({ name: 'connect_calendar', arguments: {} })
  assert.match(retry.content[0].text, /已经连接/)
  await client.close()
})

test('声明了 URL 征询：elicitation/create（mode: url）→ 用户授权 → 工具成功', async () => {
  const asked = []
  const { client, completions } = await connectClient({ form: {}, url: {} }, req => {
    asked.push(req.params)
    // 用户同意打开链接；稍后在浏览器里点授权
    setTimeout(() => userDecides(req.params.url, 'approve').catch(() => {}), 50)
    return { action: 'accept' }
  })
  const res = await client.callTool({ name: 'connect_calendar', arguments: {} })
  assert.ok(!res.isError)
  assert.match(res.content[0].text, /工作日历已连接/)
  assert.equal(asked.length, 1)
  assert.equal(asked[0].mode, 'url')
  assert.ok(asked[0].url.includes(asked[0].elicitationId))
  await waitFor(() => completions.includes(asked[0].elicitationId))
  await client.close()
})

test('URL 征询被拒绝、或在页面上拒绝时日历都不连接', async () => {
  const declined = await connectClient({ url: {} }, () => ({ action: 'decline' }))
  const r1 = await declined.client.callTool({ name: 'connect_calendar', arguments: {} })
  assert.match(r1.content[0].text, /拒绝了打开授权链接/)
  await declined.client.close()

  const denied = await connectClient({ url: {} }, req => {
    setTimeout(() => userDecides(req.params.url, 'deny').catch(() => {}), 50)
    return { action: 'accept' }
  })
  const r2 = await denied.client.callTool({ name: 'connect_calendar', arguments: {} })
  assert.match(r2.content[0].text, /拒绝了连接/)
  await denied.client.close()
})

test('无效的授权链接显示 404 页面', async () => {
  const res = await fetch(`${server.publicUrl}/connect/calendar?eid=nope`)
  assert.equal(res.status, 404)
  assert.match(await res.text(), /链接无效/)
})
