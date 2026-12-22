/**
 * 鉴权模式（OAuth 2.1，依赖 workspace/oauth-server.js）：
 *   - 未带令牌访问 /mcp → 401 + WWW-Authenticate（resource_metadata）
 *   - 官方 SDK 客户端的 auth()：动态注册 → 授权页（程序化点「允许」）→ 换取令牌 → 调用工具
 *   - 只读令牌调用写工具 → 403 insufficient_scope（直接断言响应形状：SDK 1.32 的逐步提权有缺陷）
 *   - 会话绑定到 client：别的 client 拿着会话 id 也访问不到
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import { startWorkspaceServer } from '../workspace-server.js'

const READER = { clientId: 'report-bot', clientSecret: 'reader-secret', scopes: ['notes:read'] }
const WRITER = { clientId: 'sync-bot', clientSecret: 'writer-secret' }

let server

before(async () => {
  server = await startWorkspaceServer({ port: 0, auth: true, m2mClients: [READER, WRITER], timeScale: 0.2 })
})

after(async () => {
  await server?.close()
})

/** 内存版 OAuthClientProvider：授权跳转时只记下 URL，由测试扮演用户。 */
class MemoryProvider {
  constructor() {
    this.redirectUrl = 'http://127.0.0.1:9/callback'
    this.authorizationUrl = null
    this._tokens = undefined
    this._client = undefined
    this._verifier = undefined
  }

  get clientMetadata() {
    return {
      client_name: '知识库测试客户端',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }
  }

  clientInformation() { return this._client }
  saveClientInformation(info) { this._client = info }
  tokens() { return this._tokens }
  saveTokens(tokens) { this._tokens = tokens }
  redirectToAuthorization(url) { this.authorizationUrl = url }
  saveCodeVerifier(v) { this._verifier = v }
  codeVerifier() { return this._verifier }
}

/** 扮演用户：打开授权页，解析表单，点「允许」，从跳转地址里取授权码。 */
async function approve(authorizationUrl) {
  const page = await fetch(authorizationUrl)
  assert.equal(page.status, 200)
  const html = await page.text()
  const form = /<form method="post" action="([^"]+)"><input type="hidden" name="request_id" value="([^"]+)">/.exec(html)
  assert.ok(form, '授权页里应有确认表单')
  const decided = await fetch(form[1], {
    method: 'POST',
    body: new URLSearchParams({ request_id: form[2], decision: 'approve' }),
    redirect: 'manual',
  })
  assert.equal(decided.status, 302)
  const code = new URL(decided.headers.get('location')).searchParams.get('code')
  assert.ok(code)
  return code
}

async function m2mToken({ clientId, clientSecret }, scope) {
  const res = await fetch(`${server.oauth.issuer}/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
    },
    body: new URLSearchParams({ grant_type: 'client_credentials', resource: server.oauth.resourceUrl, ...(scope && { scope }) }),
  })
  assert.equal(res.status, 200)
  return (await res.json()).access_token
}

function mcpPost(body, { token, sid } = {}) {
  return fetch(server.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-11-25',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(sid && { 'Mcp-Session-Id': sid }),
    },
    body: JSON.stringify(body),
  })
}

async function rawSession(token) {
  const init = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }, { token })
  assert.equal(init.status, 200)
  const sid = init.headers.get('mcp-session-id')
  assert.equal((await mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' }, { token, sid })).status, 202)
  return sid
}

test('未带令牌：401 + WWW-Authenticate 指向受保护资源元数据', async () => {
  const res = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } } })
  assert.equal(res.status, 401)
  const challenge = res.headers.get('www-authenticate')
  assert.match(challenge, /^Bearer /)
  assert.ok(challenge.includes(`resource_metadata="${server.oauth.resourceMetadataUrl}"`))

  const meta = await fetch(server.oauth.resourceMetadataUrl)
  assert.equal(meta.status, 200)
  assert.equal((await meta.json()).resource, server.oauth.resourceUrl)

  // GET 与 DELETE 同样受保护；浏览器预检不需要令牌
  assert.equal((await fetch(server.url, { headers: { Accept: 'text/event-stream' } })).status, 401)
  const preflight = await fetch(server.url, { method: 'OPTIONS', headers: { Origin: 'http://localhost:3000', 'Access-Control-Request-Method': 'POST' } })
  assert.equal(preflight.status, 204)
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/)
})

test('SDK 客户端完整授权码流程后成功调用工具', async () => {
  const provider = new MemoryProvider()
  const first = new Client({ name: 'oauth-test', version: '1.0.0' })
  first.onerror = () => {}
  const transport = new StreamableHTTPClientTransport(new URL(server.url), { authProvider: provider })
  await assert.rejects(first.connect(transport), err => err instanceof UnauthorizedError)
  assert.ok(provider.authorizationUrl, 'SDK 应发起授权跳转')
  assert.ok(provider.clientInformation()?.client_id, '应已完成动态注册')

  const code = await approve(provider.authorizationUrl)
  await transport.finishAuth(code)
  assert.ok(provider.tokens()?.access_token)
  await first.close()

  const client = new Client({ name: 'oauth-test', version: '1.0.0' })
  client.onerror = () => {}
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { authProvider: provider }))
  const res = await client.callTool({ name: 'search_notes', arguments: { query: '入职' } })
  assert.equal(res.structuredContent.results[0].id, 'n-001')
  const progress = []
  const report = await client.callTool({ name: 'export_report', arguments: { format: 'csv' } }, undefined, { onprogress: p => progress.push(p.progress) })
  assert.match(report.content[0].text, /^id,title/)
  assert.deepEqual(progress, [1, 2, 3, 4, 5])
  await client.close()
})

test('只读令牌调用写工具：403 insufficient_scope；读工具正常', async () => {
  const token = await m2mToken(READER)
  const sid = await rawSession(token)

  const read = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workspace_stats', arguments: {} } }, { token, sid })
  assert.equal(read.status, 200)
  assert.match(await read.text(), /"total":12/)

  const write = await mcpPost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'delete_note', arguments: { id: 'n-001' } } }, { token, sid })
  assert.equal(write.status, 403)
  const challenge = write.headers.get('www-authenticate')
  assert.match(challenge, /error="insufficient_scope"/)
  assert.match(challenge, /scope="[^"]*notes:write/)
  assert.equal((await write.json()).error, 'insufficient_scope')

  // 有写权限的令牌可以删除
  const writer = await m2mToken(WRITER, 'notes:read notes:write')
  const wsid = await rawSession(writer)
  const del = await mcpPost({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'delete_note', arguments: { id: 'n-011' } } }, { token: writer, sid: wsid })
  assert.equal(del.status, 200)
  assert.match(await del.text(), /已删除笔记 n-011/)
})

test('会话绑定到 client；令牌失效后返回 401', async () => {
  const readerToken = await m2mToken(READER)
  const writerToken = await m2mToken(WRITER, 'notes:read')
  const sid = await rawSession(readerToken)
  const ping = { jsonrpc: '2.0', id: 9, method: 'ping' }
  assert.equal((await mcpPost(ping, { token: readerToken, sid })).status, 200)
  assert.equal((await mcpPost(ping, { token: writerToken, sid })).status, 404)

  server.oauth.expireAccessTokens()
  const expired = await mcpPost(ping, { token: readerToken, sid })
  assert.equal(expired.status, 401)
  assert.match(expired.headers.get('www-authenticate'), /error="invalid_token"/)
})
