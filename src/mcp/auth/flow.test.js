/**
 * 端到端:进程内 node:http 起一个 MCP 资源服务器 + 授权服务器(issuer 带路径),
 * 用真实 fetch 走完 401 → 发现 → DCR → 授权 URL → 回调 → 换码 → 刷新。
 * 服务端用 node:crypto 独立校验 PKCE,不复用被测实现。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'

import { auth, createOAuthProvider, parseAuthorizationCallback, parseWWWAuthenticate } from './index.js'

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.setEncoding('utf8')
    req.on('data', (c) => { data += c })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

function startServer() {
  const log = []
  const codes = new Map()
  const state = { base: '', registered: null, accessTokens: new Set(), refreshTokens: new Set() }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, state.base)
    const body = req.method === 'POST' ? await readBody(req) : ''
    log.push({ method: req.method, path: url.pathname, search: url.search, headers: req.headers, body })
    const base = state.base

    // MCP 资源服务器
    if (url.pathname === '/mcp') {
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
      if (!bearer || !state.accessTokens.has(bearer)) {
        res.writeHead(401, {
          'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="mcp:read"`,
        })
        return res.end()
      }
      return sendJson(res, 200, { ok: true })
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return sendJson(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [`${base}/tenant1`],
        scopes_supported: ['mcp:read', 'mcp:write'],
      })
    }

    // 授权服务器(issuer = base/tenant1)
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server/tenant1') {
      return sendJson(res, 200, {
        issuer: `${base}/tenant1`,
        authorization_endpoint: `${base}/tenant1/authorize?tenant=acme`,
        token_endpoint: `${base}/tenant1/token`,
        registration_endpoint: `${base}/tenant1/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      })
    }
    if (req.method === 'POST' && url.pathname === '/tenant1/register') {
      const meta = JSON.parse(body)
      state.registered = { ...meta, client_id: 'dyn-1', token_endpoint_auth_method: 'none' }
      return sendJson(res, 201, state.registered)
    }
    if (req.method === 'GET' && url.pathname === '/tenant1/authorize') {
      const p = url.searchParams
      const ok = p.get('response_type') === 'code'
        && p.get('client_id') === state.registered?.client_id
        && state.registered.redirect_uris.includes(p.get('redirect_uri'))
        && p.get('code_challenge_method') === 'S256'
      if (!ok) return sendJson(res, 400, { error: 'invalid_request' })
      const code = `code-${codes.size + 1}`
      codes.set(code, {
        challenge: p.get('code_challenge'),
        clientId: p.get('client_id'),
        redirectUri: p.get('redirect_uri'),
        resource: p.get('resource'),
        scope: p.get('scope'),
      })
      const back = new URL(p.get('redirect_uri'))
      back.searchParams.set('code', code)
      back.searchParams.set('state', p.get('state'))
      res.writeHead(302, { Location: back.href })
      return res.end()
    }
    if (req.method === 'POST' && url.pathname === '/tenant1/token') {
      const form = new URLSearchParams(body)
      const grant = form.get('grant_type')
      if (grant === 'authorization_code') {
        const entry = codes.get(form.get('code'))
        codes.delete(form.get('code'))
        const expected = entry && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
        const ok = entry
          && expected === entry.challenge
          && form.get('client_id') === entry.clientId
          && form.get('redirect_uri') === entry.redirectUri
          && form.get('resource') === entry.resource
        if (!ok) return sendJson(res, 400, { error: 'invalid_grant' })
        state.accessTokens.add('at-1')
        state.refreshTokens.add('rt-1')
        return sendJson(res, 200, { access_token: 'at-1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt-1', scope: entry.scope })
      }
      if (grant === 'refresh_token') {
        const ok = state.refreshTokens.has(form.get('refresh_token'))
          && form.get('client_id') === state.registered?.client_id
          && form.get('resource') === `${base}/mcp`
        if (!ok) return sendJson(res, 400, { error: 'invalid_grant' })
        state.accessTokens.add('at-2')
        // 不回 refresh_token:客户端应沿用旧的
        return sendJson(res, 200, { access_token: 'at-2', token_type: 'Bearer', expires_in: 3600 })
      }
      return sendJson(res, 400, { error: 'unsupported_grant_type' })
    }
    res.writeHead(404)
    res.end()
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      state.base = `http://127.0.0.1:${server.address().port}`
      resolve({
        base: state.base,
        log,
        close: () => new Promise((r) => {
          server.closeAllConnections?.()
          server.close(() => r())
        }),
      })
    })
  })
}

test('end-to-end: 401 → PRM → AS metadata (path-inserted) → DCR → REDIRECT → code exchange → refresh', async () => {
  const srv = await startServer()
  try {
    const serverUrl = `${srv.base}/mcp`
    const redirectUrl = 'http://127.0.0.1:1/oauth/callback'
    const seenUrls = []
    const provider = createOAuthProvider({
      redirectUrl,
      clientName: 'e2e-client',
      storageKey: 'e2e',
      onAuthorizationUrl: (u) => { seenUrls.push(u) },
    })

    // 1. 未带 token 的请求拿到 401 challenge
    const first = await fetch(serverUrl)
    assert.equal(first.status, 401)
    const ch = parseWWWAuthenticate(first.headers.get('www-authenticate'))
    assert.equal(ch.scheme, 'Bearer')

    // 2. auth() → REDIRECT
    const mark = srv.log.length
    const r1 = await auth(provider, {
      serverUrl,
      resourceMetadataUrl: ch.params.resource_metadata,
      scope: ch.params.scope,
      protocolVersion: '2025-11-25',
    })
    assert.equal(r1, 'REDIRECT')
    const discovery = srv.log.slice(mark)
    assert.deepEqual(discovery.map((e) => `${e.method} ${e.path}`), [
      'GET /.well-known/oauth-protected-resource/mcp',
      'GET /.well-known/oauth-authorization-server/tenant1',
      'POST /tenant1/register',
    ])
    assert.equal(discovery[0].headers['mcp-protocol-version'], '2025-11-25')
    assert.equal(discovery[1].headers['mcp-protocol-version'], '2025-11-25')
    const registration = JSON.parse(discovery[2].body)
    assert.equal(registration.client_name, 'e2e-client')
    assert.deepEqual(registration.redirect_uris, [redirectUrl])
    assert.deepEqual(registration.grant_types, ['authorization_code', 'refresh_token'])

    assert.equal(seenUrls.length, 1)
    assert.equal(provider.lastAuthorizationUrl, seenUrls[0])
    const authUrl = new URL(seenUrls[0])
    const p = authUrl.searchParams
    assert.equal(`${authUrl.origin}${authUrl.pathname}`, `${srv.base}/tenant1/authorize`)
    assert.equal(p.get('tenant'), 'acme')
    assert.equal(p.get('response_type'), 'code')
    assert.equal(p.get('client_id'), 'dyn-1')
    assert.equal(p.get('redirect_uri'), redirectUrl)
    assert.equal(p.get('code_challenge_method'), 'S256')
    assert.equal(
      p.get('code_challenge'),
      createHash('sha256').update(await provider.codeVerifier()).digest('base64url'),
    )
    assert.equal(p.get('state'), await provider.expectedState())
    // challenge 的 scope 是权威集合,优先于 PRM 的 scopes_supported
    assert.equal(p.get('scope'), 'mcp:read')
    assert.equal(p.get('resource'), `${srv.base}/mcp`)

    // 3. "用户"在授权页同意:授权服务器 302 回 redirect_uri
    const consent = await fetch(authUrl, { redirect: 'manual' })
    assert.equal(consent.status, 302)
    const callback = parseAuthorizationCallback(consent.headers.get('location'))
    assert.equal(callback.error, undefined)
    assert.ok(callback.code)

    // 4. 换码(带回调 state 校验)
    const before = Date.now()
    const r2 = await auth(provider, { serverUrl, authorizationCode: callback.code, state: callback.state })
    assert.equal(r2, 'AUTHORIZED')
    const tokens = await provider.tokens()
    assert.equal(tokens.access_token, 'at-1')
    assert.equal(tokens.refresh_token, 'rt-1')
    assert.equal(tokens.token_type, 'Bearer')
    assert.equal(tokens.expires_in, 3600)
    assert.ok(tokens.expires_at >= before + 3_600_000 && tokens.expires_at <= Date.now() + 3_600_000)
    // 发现结果已缓存:换码只打 token 端点
    assert.deepEqual(srv.log.slice(-1).map((e) => `${e.method} ${e.path}`), ['POST /tenant1/token'])

    const authed = await fetch(serverUrl, { headers: { Authorization: `Bearer ${tokens.access_token}` } })
    assert.equal(authed.status, 200)

    // 5. 刷新:响应不带 refresh_token,沿用旧的
    const mark2 = srv.log.length
    const r3 = await auth(provider, { serverUrl })
    assert.equal(r3, 'AUTHORIZED')
    assert.deepEqual(srv.log.slice(mark2).map((e) => `${e.method} ${e.path}`), ['POST /tenant1/token'])
    const refreshForm = Object.fromEntries(new URLSearchParams(srv.log[srv.log.length - 1].body))
    assert.deepEqual(refreshForm, {
      grant_type: 'refresh_token',
      refresh_token: 'rt-1',
      resource: `${srv.base}/mcp`,
      client_id: 'dyn-1',
    })
    const refreshed = await provider.tokens()
    assert.equal(refreshed.access_token, 'at-2')
    assert.equal(refreshed.refresh_token, 'rt-1')
    assert.equal(seenUrls.length, 1, 'refresh never opens the browser again')
  } finally {
    await srv.close()
  }
})

test('missing redirectUrl surfaces as auth-required, not a transport error', async () => {
  const srv = await startServer()
  try {
    // 没有 redirectUrl:授权码流程无法启动,宿主必须先配置回调地址。
    const provider = createOAuthProvider({ storageKey: 'no-redirect' })
    const challenge = parseWWWAuthenticate((await fetch(`${srv.base}/mcp`)).headers.get('www-authenticate'))
    await assert.rejects(
      auth(provider, {
        serverUrl: `${srv.base}/mcp`,
        resourceMetadataUrl: challenge.params.resource_metadata,
        scope: challenge.params.scope,
        protocolVersion: '2025-11-25',
      }),
      (err) => {
        assert.equal(err.name, 'MCPAuthRequiredError', 'transport must be able to tell this apart from a broken connection')
        assert.equal(err.reason, 'redirect_url_missing')
        assert.match(err.message, /redirect/i)
        return true
      },
    )
  } finally {
    await srv.close()
  }
})
