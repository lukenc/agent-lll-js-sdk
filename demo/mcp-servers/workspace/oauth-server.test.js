/**
 * oauth-server.js 的本地集成测试:真实 HTTP(127.0.0.1,随机端口),以官方 MCP SDK 客户端作为互操作对照。
 *
 *   node --test demo/mcp-servers/workspace/oauth-server.test.js
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { auth, extractWWWAuthenticateParams, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import { ClientCredentialsProvider } from '@modelcontextprotocol/sdk/client/auth-extensions.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createOAuthServer } from './oauth-server.js'

const REDIRECT = 'http://127.0.0.1:53682/callback'
const BOT = { clientId: 'report-bot', clientSecret: 'bot secret+/=' }
const READER = { clientId: 'reader-bot', clientSecret: 'r3ader', scopes: ['notes:read'] }

// ── 测试脚手架 ──

async function listen(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const close = () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()) })
  return { url, close }
}

/** 授权服务器 + 一个受保护的 /mcp(返回 JSON;POST 时充当最小 JSON-RPC 端点,供 SDK 传输层连接) */
async function startStack(options = {}) {
  let oauth
  const logs = []
  const srv = await listen(async (req, res) => {
    const url = new URL(req.url, srv.url)
    if (await oauth.handle(req, res, url)) return
    if (url.pathname === '/mcp') return mcpGlue(oauth, req, res)
    res.writeHead(404).end()
  })
  oauth = createOAuthServer({ publicUrl: srv.url, log: (line) => logs.push(line), ...options })
  return { ...srv, oauth, logs, mcpUrl: `${srv.url}/mcp` }
}

async function mcpGlue(oauth, req, res) {
  const need = req.headers['x-required-scope']
  const result = oauth.authenticate(req, { requiredScopes: need ? [need] : [] })
  if (!result.ok) {
    res.writeHead(result.status, { 'Content-Type': 'application/json', ...result.headers })
    return res.end(JSON.stringify(result.body))
  }
  if (req.method === 'GET') {
    if (String(req.headers.accept).includes('text/event-stream')) return res.writeHead(405, { Allow: 'POST' }).end()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ ok: true, clientId: result.token.clientId, scopes: result.token.scopes }))
  }
  const chunks = []
  for await (const c of req) chunks.push(c)
  const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (msg.id === undefined) return res.writeHead(202).end()
  const payload = msg.method === 'initialize'
    ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'glue', version: '0.0.0' } }
    : msg.method === 'tools/list' ? { tools: [] } : {}
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: payload }))
}

/** SDK 的 OAuthClientProvider,纯内存 */
class MemoryProvider {
  constructor({ redirectUrl = REDIRECT, name = '测试客户端', authMethod = 'none' } = {}) {
    this._redirectUrl = redirectUrl
    this._name = name
    this._authMethod = authMethod
  }
  get redirectUrl() { return this._redirectUrl }
  get clientMetadata() {
    return {
      client_name: this._name,
      redirect_uris: [this._redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: this._authMethod,
    }
  }
  state() { this.lastState = randomBytes(8).toString('hex'); return this.lastState }
  clientInformation() { return this._client }
  saveClientInformation(info) { this._client = info }
  tokens() { return this._tokens }
  saveTokens(tokens) { this._tokens = tokens }
  redirectToAuthorization(url) { this.authorizationUrl = url }
  saveCodeVerifier(v) { this._verifier = v }
  codeVerifier() { return this._verifier }
  invalidateCredentials(scope) {
    if (scope === 'all' || scope === 'client') this._client = undefined
    if (scope === 'all' || scope === 'tokens') this._tokens = undefined
    if (scope === 'all' || scope === 'verifier') this._verifier = undefined
  }
}

const CONSENT_FORM_RE = /<form method="post" action="([^"]+)"><input type="hidden" name="request_id" value="([^"]+)"><button type="submit" name="decision" value="approve">允许<\/button><button type="submit" name="decision" value="deny">拒绝<\/button><\/form>/

async function readConsent(authorizationUrl) {
  const res = await fetch(authorizationUrl, { redirect: 'manual' })
  const html = await res.text()
  assert.equal(res.status, 200, html)
  const m = html.match(CONSENT_FORM_RE)
  assert.ok(m, 'consent form must use the agreed markup')
  return { html, res, action: m[1], requestId: m[2] }
}

async function submitDecision(action, requestId, decision) {
  return fetch(action, { method: 'POST', body: new URLSearchParams({ request_id: requestId, decision }), redirect: 'manual' })
}

/** 模拟用户在授权页上点按钮,返回跳回客户端的 URL */
async function decide(authorizationUrl, decision = 'approve') {
  const { action, requestId } = await readConsent(authorizationUrl)
  const res = await submitDecision(action, requestId, decision)
  assert.equal(res.status, 302)
  return new URL(res.headers.get('location'))
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

function authorizeUrl(stack, opts) {
  const p = {
    response_type: 'code',
    redirect_uri: REDIRECT,
    code_challenge_method: 'S256',
    resource: stack.oauth.resourceUrl,
    state: 'xyz',
    ...opts,
  }
  const u = new URL(`${stack.oauth.issuer}/authorize`)
  for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== null) u.searchParams.set(k, v)
  return u
}

async function getCode(stack, { client_id, ...opts }) {
  const { verifier, challenge } = pkce()
  const location = await decide(authorizeUrl(stack, { client_id, code_challenge: challenge, ...opts }))
  assert.equal(location.searchParams.get('error'), null, location.href)
  return { code: location.searchParams.get('code'), verifier, location }
}

async function registerClient(stack, meta, raw) {
  const res = await fetch(`${stack.oauth.issuer}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw ?? JSON.stringify(meta),
  })
  return { status: res.status, headers: res.headers, body: await res.json() }
}

async function publicClient(stack, meta = {}) {
  const r = await registerClient(stack, { client_name: '测试客户端', redirect_uris: [REDIRECT], ...meta })
  assert.equal(r.status, 201)
  return r.body.client_id
}

async function tokenRequest(stack, params, headers = {}) {
  const res = await fetch(`${stack.oauth.issuer}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(params),
  })
  return { status: res.status, headers: res.headers, body: await res.json() }
}

async function exchangeCode(stack, clientId, { code, verifier }, extra = {}) {
  return tokenRequest(stack, {
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
    client_id: clientId,
    resource: stack.oauth.resourceUrl,
    ...extra,
  })
}

async function codeTokens(stack, clientId, opts = {}) {
  const r = await exchangeCode(stack, clientId, await getCode(stack, { client_id: clientId, ...opts }))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body
}

const formEncode = (s) => new URLSearchParams({ x: s }).toString().slice(2)
function basicHeader(id, secret, { encode = true } = {}) {
  const e = encode ? formEncode : (s) => s
  return { Authorization: `Basic ${Buffer.from(`${e(id)}:${e(secret)}`).toString('base64')}` }
}

async function clientCredentials(stack, { scope, client = BOT } = {}) {
  const params = { grant_type: 'client_credentials', resource: stack.oauth.resourceUrl }
  if (scope) params.scope = scope
  const r = await tokenRequest(stack, params, basicHeader(client.clientId, client.clientSecret))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.access_token
}

async function callMcp(stack, token, requiredScope) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  if (requiredScope) headers['x-required-scope'] = requiredScope
  const res = await fetch(stack.mcpUrl, { headers })
  return { status: res.status, www: res.headers.get('www-authenticate'), body: await res.json(), res }
}

// ── 测试 ──

describe('oauth-server', () => {
  let stack
  before(async () => { stack = await startStack({ m2mClients: [BOT, READER] }) })
  after(() => stack.close())

  test('官方 SDK auth():路径插入发现 → 动态注册 → PKCE 授权 → 换令牌 → 刷新', async () => {
    const provider = new MemoryProvider()
    const serverUrl = stack.mcpUrl
    assert.equal(await auth(provider, { serverUrl }), 'REDIRECT')

    const authUrl = provider.authorizationUrl
    assert.equal(authUrl.origin + authUrl.pathname, `${stack.oauth.issuer}/authorize`)
    assert.equal(authUrl.searchParams.get('resource'), stack.oauth.resourceUrl)
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(provider.clientInformation().token_endpoint_auth_method, 'none')

    const location = await decide(authUrl)
    assert.equal(location.origin + location.pathname, REDIRECT)
    assert.equal(location.searchParams.get('state'), provider.lastState)

    assert.equal(await auth(provider, { serverUrl, authorizationCode: location.searchParams.get('code') }), 'AUTHORIZED')
    const tokens = provider.tokens()
    assert.equal(tokens.token_type, 'Bearer')
    assert.equal(tokens.scope, 'notes:read notes:write') // 无挑战时 SDK 请求 scopes_supported 全集
    assert.ok(tokens.refresh_token)

    const ok = await callMcp(stack, tokens.access_token, 'notes:write')
    assert.equal(ok.status, 200)
    assert.equal(ok.body.clientId, provider.clientInformation().client_id)

    // 已有 refresh_token 时 SDK 走刷新;服务端轮换两枚令牌
    assert.equal(await auth(provider, { serverUrl }), 'AUTHORIZED')
    assert.notEqual(provider.tokens().access_token, tokens.access_token)
    assert.notEqual(provider.tokens().refresh_token, tokens.refresh_token)
    assert.equal((await callMcp(stack, provider.tokens().access_token)).status, 200)
  })

  test('官方 SDK 传输层:401 挑战 → 按挑战 scope 最小授权 → finishAuth → 连接成功', async () => {
    const provider = new MemoryProvider({ name: '传输层客户端' })
    const url = new URL(stack.mcpUrl)
    const first = new Client({ name: 'oauth-test', version: '0.0.0' })
    await assert.rejects(first.connect(new StreamableHTTPClientTransport(url, { authProvider: provider })), UnauthorizedError)

    const authUrl = provider.authorizationUrl
    assert.equal(authUrl.searchParams.get('scope'), 'notes:read') // 来自 WWW-Authenticate 的 scope
    const code = (await decide(authUrl)).searchParams.get('code')

    const transport = new StreamableHTTPClientTransport(url, { authProvider: provider })
    await transport.finishAuth(code)
    assert.equal(provider.tokens().scope, 'notes:read')
    const client = new Client({ name: 'oauth-test', version: '0.0.0' })
    await client.connect(transport)
    assert.deepEqual((await client.listTools()).tools, [])
    await client.close()
  })

  test('401 挑战头、受众绑定、insufficient_scope 403', async () => {
    const none = await callMcp(stack)
    assert.equal(none.status, 401)
    assert.equal(none.www, `Bearer resource_metadata="${stack.oauth.resourceMetadataUrl}", scope="notes:read"`)
    const parsed = extractWWWAuthenticateParams(none.res)
    assert.equal(String(parsed.resourceMetadataUrl), stack.oauth.resourceMetadataUrl)
    assert.equal(parsed.scope, 'notes:read')
    assert.equal(parsed.error, undefined)

    const bogus = await callMcp(stack, 'not-a-real-token')
    assert.equal(bogus.status, 401)
    assert.equal(bogus.www, `Bearer error="invalid_token", resource_metadata="${stack.oauth.resourceMetadataUrl}", scope="notes:read"`)
    assert.equal(bogus.body.error, 'invalid_token')

    // 受众绑定:另一个资源服务器签发的令牌,本资源不接受;反之亦然
    const stack2 = await startStack({ m2mClients: [BOT] })
    try {
      const foreign = await clientCredentials(stack2)
      assert.equal((await callMcp(stack2, foreign)).status, 200)
      const cross = await callMcp(stack, foreign)
      assert.equal(cross.status, 401)
      assert.match(cross.www, /^Bearer error="invalid_token"/)
      assert.equal((await callMcp(stack2, await clientCredentials(stack))).status, 401)
      // 也不会为别的资源签发令牌
      const wrong = await tokenRequest(stack, { grant_type: 'client_credentials', resource: stack2.oauth.resourceUrl },
        basicHeader(BOT.clientId, BOT.clientSecret))
      assert.equal(wrong.status, 400)
      assert.equal(wrong.body.error, 'invalid_target')
    } finally {
      await stack2.close()
    }

    // scheme/host 大小写不同的同一资源标识视为同一受众
    const upper = await tokenRequest(stack, { grant_type: 'client_credentials', resource: stack.oauth.resourceUrl.replace('http://', 'HTTP://') },
      basicHeader(BOT.clientId, BOT.clientSecret))
    assert.equal(upper.status, 200)
    assert.equal((await callMcp(stack, upper.body.access_token)).status, 200)

    const readOnly = await clientCredentials(stack, { scope: 'notes:read' })
    const denied = await callMcp(stack, readOnly, 'notes:write')
    assert.equal(denied.status, 403)
    assert.equal(denied.www,
      `Bearer error="insufficient_scope", scope="notes:read notes:write", resource_metadata="${stack.oauth.resourceMetadataUrl}"`)
    const p = extractWWWAuthenticateParams(denied.res)
    assert.equal(p.error, 'insufficient_scope')
    assert.equal(p.scope, 'notes:read notes:write')

    const direct = stack.oauth.authenticate({ headers: { authorization: `Bearer ${readOnly}` } }, { requiredScopes: ['notes:read'] })
    assert.equal(direct.ok, true)
    assert.equal(direct.token.clientId, BOT.clientId)
    assert.deepEqual(direct.token.scopes, ['notes:read'])
    assert.equal(direct.token.resource, stack.oauth.resourceUrl)
    assert.ok(direct.token.expiresAt > Date.now())
  })

  test('client_credentials:basic / post 认证、错误密钥、scope 限制、SDK ClientCredentialsProvider', async () => {
    const resource = stack.oauth.resourceUrl
    const basic = await tokenRequest(stack, { grant_type: 'client_credentials', resource, scope: 'notes:read' },
      basicHeader(BOT.clientId, BOT.clientSecret))
    assert.equal(basic.status, 200)
    assert.equal(basic.body.token_type, 'Bearer')
    assert.equal(basic.body.scope, 'notes:read')
    assert.equal(basic.body.expires_in, 3600)
    assert.equal(basic.body.refresh_token, undefined)
    assert.equal(basic.headers.get('cache-control'), 'no-store')

    // 未做表单编码的 Basic 凭据也接受
    const raw = await tokenRequest(stack, { grant_type: 'client_credentials', resource },
      basicHeader(BOT.clientId, BOT.clientSecret, { encode: false }))
    assert.equal(raw.status, 200)

    const post = await tokenRequest(stack, { grant_type: 'client_credentials', resource, client_id: BOT.clientId, client_secret: BOT.clientSecret })
    assert.equal(post.status, 200)
    assert.equal(post.body.scope, 'notes:read notes:write') // 不带 scope → 该客户端允许的全部

    const badBasic = await tokenRequest(stack, { grant_type: 'client_credentials', resource }, basicHeader(BOT.clientId, 'wrong'))
    assert.equal(badBasic.status, 401)
    assert.equal(badBasic.body.error, 'invalid_client')
    assert.match(badBasic.headers.get('www-authenticate'), /^Basic /)

    const badPost = await tokenRequest(stack, { grant_type: 'client_credentials', resource, client_id: BOT.clientId, client_secret: 'wrong' })
    assert.equal(badPost.status, 401)
    assert.equal(badPost.body.error, 'invalid_client')
    assert.equal(badPost.headers.get('www-authenticate'), null)

    const unknown = await tokenRequest(stack, { grant_type: 'client_credentials', resource }, basicHeader('ghost', 'x'))
    assert.equal(unknown.status, 401)

    const tooWide = await tokenRequest(stack, { grant_type: 'client_credentials', resource, scope: 'notes:write' },
      basicHeader(READER.clientId, READER.clientSecret))
    assert.equal(tooWide.body.error, 'invalid_scope')

    const noResource = await tokenRequest(stack, { grant_type: 'client_credentials' }, basicHeader(BOT.clientId, BOT.clientSecret))
    assert.equal(noResource.body.error, 'invalid_request')

    const twoMethods = await tokenRequest(stack, { grant_type: 'client_credentials', resource, client_secret: BOT.clientSecret },
      basicHeader(BOT.clientId, BOT.clientSecret))
    assert.equal(twoMethods.body.error, 'invalid_request')

    const unsupported = await tokenRequest(stack, { grant_type: 'password', resource }, basicHeader(BOT.clientId, BOT.clientSecret))
    assert.equal(unsupported.body.error, 'unsupported_grant_type')

    // 公共客户端不能走 client_credentials
    const pub = await publicClient(stack)
    const pubCc = await tokenRequest(stack, { grant_type: 'client_credentials', resource, client_id: pub })
    assert.equal(pubCc.status, 400)
    assert.equal(pubCc.body.error, 'unauthorized_client')

    // 动态注册的机密客户端
    const reg = await registerClient(stack, {
      client_name: 'cron', grant_types: ['client_credentials'], token_endpoint_auth_method: 'client_secret_post', scope: 'notes:read',
    })
    assert.equal(reg.status, 201)
    assert.ok(reg.body.client_secret)
    assert.deepEqual(reg.body.redirect_uris, [])
    const dcr = await tokenRequest(stack, { grant_type: 'client_credentials', resource, client_id: reg.body.client_id, client_secret: reg.body.client_secret })
    assert.equal(dcr.body.scope, 'notes:read')
    const dcrWide = await tokenRequest(stack, {
      grant_type: 'client_credentials', resource, scope: 'notes:write', client_id: reg.body.client_id, client_secret: reg.body.client_secret,
    })
    assert.equal(dcrWide.body.error, 'invalid_scope')
    assert.equal((await registerClient(stack, { grant_types: ['client_credentials'] })).body.error, 'invalid_client_metadata')

    // 官方 SDK 的 client_credentials provider(Basic,原文拼接凭据)
    const provider = new ClientCredentialsProvider({
      clientId: BOT.clientId, clientSecret: BOT.clientSecret, expectedIssuer: stack.oauth.issuer, scope: 'notes:write',
    })
    assert.equal(await auth(provider, { serverUrl: stack.mcpUrl }), 'AUTHORIZED')
    assert.equal(provider.tokens().scope, 'notes:write')
    assert.equal((await callMcp(stack, provider.tokens().access_token, 'notes:write')).status, 200)
  })

  test('PKCE 不符、授权码重放、resource / redirect_uri / 客户端不符', async () => {
    const clientId = await publicClient(stack)

    const a = await getCode(stack, { client_id: clientId })
    const badPkce = await exchangeCode(stack, clientId, { code: a.code, verifier: pkce().verifier })
    assert.equal(badPkce.status, 400)
    assert.equal(badPkce.body.error, 'invalid_grant')
    // 出示过一次的授权码即作废
    assert.equal((await exchangeCode(stack, clientId, a)).body.error, 'invalid_grant')

    const b = await getCode(stack, { client_id: clientId })
    const first = await exchangeCode(stack, clientId, b)
    assert.equal(first.status, 200)
    assert.equal((await callMcp(stack, first.body.access_token)).status, 200)
    const replay = await exchangeCode(stack, clientId, b)
    assert.equal(replay.status, 400)
    assert.equal(replay.body.error, 'invalid_grant')
    // 重放会撤销这枚授权码已换出的令牌
    assert.equal((await callMcp(stack, first.body.access_token)).status, 401)
    assert.equal((await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: first.body.refresh_token, client_id: clientId })).body.error, 'invalid_grant')

    const c = await getCode(stack, { client_id: clientId })
    const wrongResource = await exchangeCode(stack, clientId, c, { resource: 'http://127.0.0.1:9/elsewhere' })
    assert.equal(wrongResource.status, 400)
    assert.equal(wrongResource.body.error, 'invalid_target')

    const d = await getCode(stack, { client_id: clientId })
    assert.equal((await exchangeCode(stack, clientId, d, { redirect_uri: 'http://127.0.0.1:53682/other' })).body.error, 'invalid_grant')

    const otherClient = await publicClient(stack)
    const e = await getCode(stack, { client_id: clientId })
    assert.equal((await exchangeCode(stack, otherClient, e)).body.error, 'invalid_grant')

    const f = await getCode(stack, { client_id: clientId })
    assert.equal((await exchangeCode(stack, clientId, { code: f.code, verifier: '' })).body.error, 'invalid_request')

    const json = await fetch(`${stack.oauth.issuer}/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code' }),
    })
    assert.equal(json.status, 400)
    assert.equal((await json.json()).error, 'invalid_request')
  })

  test('授权端点:不可信的 client / redirect_uri 只显示页面,其余错误带 state 跳回', async () => {
    const clientId = await publicClient(stack)
    const { challenge } = pkce()
    const go = (opts) => fetch(authorizeUrl(stack, { client_id: clientId, code_challenge: challenge, ...opts }), { redirect: 'manual' })
    const errorOf = (res) => {
      assert.equal(res.status, 302)
      const loc = new URL(res.headers.get('location'))
      assert.equal(loc.origin + loc.pathname, REDIRECT)
      assert.equal(loc.searchParams.get('state'), 'xyz')
      assert.equal(loc.searchParams.get('code'), null)
      return loc.searchParams.get('error')
    }

    for (const opts of [{ client_id: 'nope' }, { redirect_uri: 'https://evil.example/cb' }, { client_id: null }]) {
      const res = await go(opts)
      assert.equal(res.status, 400)
      assert.equal(res.headers.get('location'), null)
      assert.match(res.headers.get('content-type'), /text\/html/)
      await res.text()
    }

    assert.equal(errorOf(await go({ code_challenge: null })), 'invalid_request')
    assert.equal(errorOf(await go({ code_challenge_method: 'plain' })), 'invalid_request')
    assert.equal(errorOf(await go({ response_type: 'token' })), 'unsupported_response_type')
    assert.equal(errorOf(await go({ resource: null })), 'invalid_request')
    assert.equal(errorOf(await go({ resource: 'https://other.example/mcp' })), 'invalid_target')
    assert.equal(errorOf(await go({ scope: 'notes:read admin' })), 'invalid_scope')

    // 不带 scope → defaultScope
    const { requestId, action, html, res: pageRes } = await readConsent(authorizeUrl(stack, { client_id: clientId, code_challenge: challenge, scope: null }))
    assert.match(html, /查看知识库中的笔记/)
    assert.doesNotMatch(html, /创建、修改和删除/)
    assert.match(html, /127\.0\.0\.1:53682/) // 回调主机名必须醒目展示
    assert.match(html, /本机地址/) // 只登记了本机回调 → 额外提示
    assert.equal(pageRes.headers.get('x-frame-options'), 'DENY')
    assert.equal(action, `${stack.oauth.issuer}/authorize/decision`)

    // request_id 只能用一次
    const approved = await submitDecision(action, requestId, 'approve')
    assert.equal(approved.status, 302)
    const again = await submitDecision(action, requestId, 'approve')
    assert.equal(again.status, 400)
    await again.text()

    const denied = await decide(authorizeUrl(stack, { client_id: clientId, code_challenge: challenge, state: 's-deny' }), 'deny')
    assert.equal(denied.searchParams.get('error'), 'access_denied')
    assert.equal(denied.searchParams.get('state'), 's-deny')
    assert.equal(denied.searchParams.get('code'), null)

    // 应用名称要转义
    const evil = await publicClient(stack, { client_name: '<script>alert(1)</script>' })
    const page = await readConsent(authorizeUrl(stack, { client_id: evil, code_challenge: challenge }))
    assert.doesNotMatch(page.html, /<script>alert/)
    assert.match(page.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  })

  test('动态注册:回显元数据、校验回调地址与认证方式;机密客户端走授权码', async () => {
    const ok = await registerClient(stack, {
      client_name: '桌面客户端',
      redirect_uris: [REDIRECT, 'https://app.example.com/cb', 'cursor://anysphere.cursor/oauth/callback'],
      client_uri: 'https://app.example.com',
      scope: 'notes:read notes:write',
    })
    assert.equal(ok.status, 201)
    assert.equal(typeof ok.body.client_id, 'string')
    assert.equal(typeof ok.body.client_id_issued_at, 'number')
    assert.equal(ok.body.client_secret, undefined)
    assert.equal(ok.body.token_endpoint_auth_method, 'none')
    assert.deepEqual(ok.body.grant_types, ['authorization_code', 'refresh_token'])
    assert.deepEqual(ok.body.response_types, ['code'])
    assert.equal(ok.body.client_uri, 'https://app.example.com')
    assert.equal(ok.body.scope, 'notes:read notes:write')
    assert.equal(ok.headers.get('cache-control'), 'no-store')

    const cases = [
      [{ client_name: 'x' }, 'invalid_redirect_uri'],
      [{ redirect_uris: ['http://evil.example/cb'] }, 'invalid_redirect_uri'],
      [{ redirect_uris: ['javascript:alert(1)'] }, 'invalid_redirect_uri'],
      [{ redirect_uris: [`${REDIRECT}#frag`] }, 'invalid_redirect_uri'],
      [{ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'private_key_jwt' }, 'invalid_client_metadata'],
      [{ redirect_uris: [REDIRECT], grant_types: ['implicit'] }, 'invalid_client_metadata'],
    ]
    for (const [meta, error] of cases) {
      const r = await registerClient(stack, meta)
      assert.equal(r.status, 400, JSON.stringify(meta))
      assert.equal(r.body.error, error, JSON.stringify(meta))
    }
    assert.equal((await registerClient(stack, null, '{not json')).body.error, 'invalid_client_metadata')

    // 机密客户端:SDK 按注册结果选 client_secret_basic
    const provider = new MemoryProvider({ authMethod: 'client_secret_basic' })
    assert.equal(await auth(provider, { serverUrl: stack.mcpUrl }), 'REDIRECT')
    assert.ok(provider.clientInformation().client_secret)
    const code = (await decide(provider.authorizationUrl)).searchParams.get('code')
    assert.equal(await auth(provider, { serverUrl: stack.mcpUrl, authorizationCode: code }), 'AUTHORIZED')
    assert.equal((await callMcp(stack, provider.tokens().access_token)).status, 200)
    // 机密客户端不带密钥 → invalid_client
    const noSecret = await tokenRequest(stack, {
      grant_type: 'refresh_token', refresh_token: provider.tokens().refresh_token, client_id: provider.clientInformation().client_id,
    })
    assert.equal(noSecret.status, 401)
    assert.equal(noSecret.body.error, 'invalid_client')
  })

  test('well-known 元数据、CORS 预检、其余 well-known 一律 404', async () => {
    const origin = 'http://localhost:5173'
    const paths = ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server/oauth']
    for (const path of paths) {
      const pre = await fetch(stack.url + path, {
        method: 'OPTIONS',
        headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'mcp-protocol-version' },
      })
      assert.equal(pre.status, 204, path)
      assert.equal(pre.headers.get('access-control-allow-origin'), origin)
      assert.match(pre.headers.get('access-control-allow-methods'), /GET.*POST.*OPTIONS/)
      for (const h of ['Authorization', 'Content-Type', 'MCP-Protocol-Version']) {
        assert.match(pre.headers.get('access-control-allow-headers'), new RegExp(h))
      }
      assert.match(pre.headers.get('vary'), /Origin/)

      const get = await fetch(stack.url + path, { headers: { Origin: origin } })
      assert.equal(get.status, 200)
      assert.equal(get.headers.get('access-control-allow-origin'), origin)
      assert.match(get.headers.get('vary'), /Origin/)
      await get.json()
    }

    const prm = await (await fetch(stack.oauth.resourceMetadataUrl)).json()
    assert.deepEqual(prm, {
      resource: stack.oauth.resourceUrl,
      authorization_servers: [stack.oauth.issuer],
      scopes_supported: ['notes:read', 'notes:write'],
      bearer_methods_supported: ['header'],
      resource_name: '团队知识库 MCP',
    })
    const as = await (await fetch(`${stack.url}/.well-known/oauth-authorization-server/oauth`)).json()
    assert.equal(as.issuer, stack.oauth.issuer)
    assert.equal(as.authorization_endpoint, `${stack.oauth.issuer}/authorize`)
    assert.equal(as.token_endpoint, `${stack.oauth.issuer}/token`)
    assert.equal(as.registration_endpoint, `${stack.oauth.issuer}/register`)
    assert.deepEqual(as.code_challenge_methods_supported, ['S256'])
    assert.deepEqual(as.grant_types_supported, ['authorization_code', 'refresh_token', 'client_credentials'])
    assert.deepEqual(as.token_endpoint_auth_methods_supported, ['none', 'client_secret_basic', 'client_secret_post'])
    assert.equal(as.client_id_metadata_document_supported, true)

    // 其他回环写法也放行;非回环来源不给 CORS
    const v6 = await fetch(stack.oauth.resourceMetadataUrl, { headers: { Origin: 'http://[::1]:8080' } })
    assert.equal(v6.headers.get('access-control-allow-origin'), 'http://[::1]:8080')
    await v6.text()
    const foreign = await fetch(stack.oauth.resourceMetadataUrl, { headers: { Origin: 'https://evil.example' } })
    assert.equal(foreign.headers.get('access-control-allow-origin'), null)
    await foreign.text()

    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration',
      '/.well-known/openid-configuration/oauth', '/oauth/.well-known/openid-configuration']) {
      const r = await fetch(stack.url + path)
      assert.equal(r.status, 404, path)
      await r.text()
    }

    // 令牌端点:预检 + 错误响应也带 CORS,浏览器才能读到错误
    const tokenPre = await fetch(`${stack.oauth.issuer}/token`, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' } })
    assert.equal(tokenPre.status, 204)
    assert.equal(tokenPre.headers.get('access-control-allow-origin'), origin)
    const tokenErr = await tokenRequest(stack, { grant_type: 'client_credentials' }, { Origin: origin })
    assert.equal(tokenErr.headers.get('access-control-allow-origin'), origin)

    // 与 OAuth 无关的路径交还给调用方
    const passthrough = await fetch(`${stack.url}/somewhere-else`)
    assert.equal(passthrough.status, 404)
    await passthrough.text()
  })

  test('日志不含密钥、令牌、授权码', () => {
    assert.ok(stack.logs.length > 10)
    const joined = stack.logs.join('\n')
    assert.doesNotMatch(joined, /[A-Za-z0-9_-]{40,}/) // 令牌 / 授权码 / 密钥都是 43 字符
    assert.ok(!joined.includes(BOT.clientSecret) && !joined.includes(READER.clientSecret))
  })
})

describe('refresh_token 轮换与管理接口', () => {
  let stack
  before(async () => { stack = await startStack() })
  after(() => stack.close())

  test('轮换、收窄 scope、expireAccessTokens、重放撤销整组、revokeAll', async () => {
    const clientId = await publicClient(stack)
    const refresh = (rt, extra = {}) => tokenRequest(stack, {
      grant_type: 'refresh_token', refresh_token: rt, client_id: clientId, resource: stack.oauth.resourceUrl, ...extra,
    })
    const t1 = await codeTokens(stack, clientId, { scope: 'notes:read notes:write' })
    assert.ok(t1.refresh_token)

    const t2 = await refresh(t1.refresh_token, { scope: 'notes:read' })
    assert.equal(t2.status, 200)
    assert.equal(t2.body.scope, 'notes:read')
    assert.notEqual(t2.body.refresh_token, t1.refresh_token)
    // 新刷新令牌保留原授权范围
    const t3 = await refresh(t2.body.refresh_token)
    assert.equal(t3.body.scope, 'notes:read notes:write')
    // 失败的刷新不消耗令牌
    assert.equal((await refresh(t3.body.refresh_token, { scope: 'notes:admin' })).body.error, 'invalid_scope')
    assert.equal((await refresh(t3.body.refresh_token, { resource: 'http://127.0.0.1:9/mcp' })).body.error, 'invalid_target')
    const other = await publicClient(stack)
    assert.equal((await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: t3.body.refresh_token, client_id: other })).body.error, 'invalid_grant')

    stack.oauth.expireAccessTokens()
    const expired = await callMcp(stack, t3.body.access_token)
    assert.equal(expired.status, 401)
    assert.match(expired.www, /^Bearer error="invalid_token"/)
    assert.match(expired.body.error_description, /expired/)
    assert.equal(stack.oauth.stats().accessTokens, 0)
    assert.equal(stack.oauth.stats().refreshTokens, 1)

    const t4 = await refresh(t3.body.refresh_token)
    assert.equal(t4.status, 200)
    assert.equal((await callMcp(stack, t4.body.access_token)).status, 200)

    // 旧令牌被重放:invalid_grant,并撤销整组(含刚换出的 t4)
    const replay = await refresh(t1.refresh_token)
    assert.equal(replay.status, 400)
    assert.equal(replay.body.error, 'invalid_grant')
    assert.equal((await callMcp(stack, t4.body.access_token)).status, 401)
    assert.equal((await refresh(t4.body.refresh_token)).body.error, 'invalid_grant')

    const t5 = await codeTokens(stack, clientId)
    assert.equal(t5.scope, 'notes:read')
    assert.equal((await callMcp(stack, t5.access_token)).status, 200)
    const before = stack.oauth.stats()
    assert.equal(before.accessTokens, 1)
    assert.equal(before.refreshTokens, 1)
    assert.equal(before.clients, 2)
    stack.oauth.revokeAll()
    assert.equal((await callMcp(stack, t5.access_token)).status, 401)
    assert.equal((await refresh(t5.refresh_token)).body.error, 'invalid_grant')
    assert.deepEqual(stack.oauth.stats(), { clients: 2, accessTokens: 0, refreshTokens: 0, codes: 0 })
  })
})

describe('Client ID Metadata Document', () => {
  let docs
  let stack
  let strict
  const docMap = new Map()
  let hits = 0

  before(async () => {
    docs = await listen((req, res) => {
      hits++
      const doc = docMap.get(req.url)
      if (!doc) return res.writeHead(404).end()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(doc))
    })
    docMap.set('/client.json', {
      client_id: `${docs.url}/client.json`,
      client_name: '示例 MCP 客户端',
      redirect_uris: ['http://127.0.0.1/callback'],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    })
    docMap.set('/impostor.json', {
      client_id: `${docs.url}/someone-else.json`,
      client_name: '冒名客户端',
      redirect_uris: [REDIRECT],
    })
    stack = await startStack({ allowInsecureCimd: true })
    strict = await startStack()
  })
  after(async () => { await stack.close(); await strict.close(); await docs.close() })

  test('URL 作 client_id:抓取元数据 → 授权页 → 换令牌 → 访问 /mcp(本机回调端口可变)', async () => {
    const clientId = `${docs.url}/client.json`
    const redirectUri = 'http://127.0.0.1:61234/callback'
    const { verifier, challenge } = pkce()
    const consent = await readConsent(authorizeUrl(stack, { client_id: clientId, code_challenge: challenge, redirect_uri: redirectUri }))
    assert.match(consent.html, /示例 MCP 客户端/)
    assert.match(consent.html, new RegExp(new URL(docs.url).host.replace(/\./g, '\\.'))) // 元数据文档所在主机
    const res = await submitDecision(consent.action, consent.requestId, 'approve')
    const location = new URL(res.headers.get('location'))
    assert.equal(location.origin + location.pathname, redirectUri)

    const token = await tokenRequest(stack, {
      grant_type: 'authorization_code',
      code: location.searchParams.get('code'),
      code_verifier: verifier,
      redirect_uri: redirectUri,
      client_id: clientId,
      resource: stack.oauth.resourceUrl,
    })
    assert.equal(token.status, 200, JSON.stringify(token.body))
    const mcp = await callMcp(stack, token.body.access_token)
    assert.equal(mcp.status, 200)
    assert.equal(mcp.body.clientId, clientId)
    assert.equal(hits, 1) // 授权与换令牌共用缓存
    assert.equal(stack.oauth.stats().clients, 1)
  })

  test('文档里的 client_id 与 URL 不符、回调未登记、非 https、CIMD 客户端出示密钥 → 拒绝', async () => {
    const { challenge } = pkce()
    const impostor = `${docs.url}/impostor.json`
    const page = await fetch(authorizeUrl(stack, { client_id: impostor, code_challenge: challenge }), { redirect: 'manual' })
    assert.equal(page.status, 400)
    assert.equal(page.headers.get('location'), null)
    assert.match(await page.text(), /invalid_client/)
    const token = await tokenRequest(stack, { grant_type: 'authorization_code', code: 'x', code_verifier: pkce().verifier, client_id: impostor })
    assert.equal(token.status, 401)
    assert.equal(token.body.error, 'invalid_client')

    const good = `${docs.url}/client.json`
    const wrongRedirect = await fetch(authorizeUrl(stack, { client_id: good, code_challenge: challenge, redirect_uri: 'http://127.0.0.1:61234/elsewhere' }), { redirect: 'manual' })
    assert.equal(wrongRedirect.status, 400)
    await wrongRedirect.text()

    const missing = await fetch(authorizeUrl(stack, { client_id: `${docs.url}/missing.json`, code_challenge: challenge }), { redirect: 'manual' })
    assert.equal(missing.status, 400)
    await missing.text()

    // 默认只接受 https 的元数据 URL
    const insecure = await fetch(authorizeUrl(strict, { client_id: good, code_challenge: challenge }), { redirect: 'manual' })
    assert.equal(insecure.status, 400)
    assert.match(await insecure.text(), /https/)

    const withSecret = await tokenRequest(stack, { grant_type: 'authorization_code', code: 'x', code_verifier: pkce().verifier, client_id: good, client_secret: 'nope' })
    assert.equal(withSecret.status, 401)
    assert.equal(withSecret.body.error, 'invalid_client')
  })
})

test('构造参数校验', () => {
  assert.throws(() => createOAuthServer({ publicUrl: 'http://127.0.0.1:3921/base' }), TypeError)
  assert.throws(() => createOAuthServer({ publicUrl: 'not a url' }), TypeError)
  assert.throws(() => createOAuthServer({ publicUrl: 'http://127.0.0.1:1', defaultScope: 'admin' }), TypeError)
  assert.throws(() => createOAuthServer({ publicUrl: 'http://127.0.0.1:1', m2mClients: [{ clientId: 'x' }] }), TypeError)
  assert.throws(() => createOAuthServer({ publicUrl: 'http://127.0.0.1:1', defaultScope: 'notes:read admin' }), TypeError)
  // 多个默认 scope:401 挑战里原样给出
  const multi = createOAuthServer({ publicUrl: 'http://127.0.0.1:1', defaultScope: 'notes:read notes:write' })
  assert.match(multi.authenticate({ headers: {} }).headers['WWW-Authenticate'], /scope="notes:read notes:write"$/)
  const o = createOAuthServer({ publicUrl: 'http://127.0.0.1:3921/' })
  assert.equal(o.resourceUrl, 'http://127.0.0.1:3921/mcp')
  assert.equal(o.issuer, 'http://127.0.0.1:3921/oauth')
  assert.equal(o.resourceMetadataUrl, 'http://127.0.0.1:3921/.well-known/oauth-protected-resource/mcp')
})
