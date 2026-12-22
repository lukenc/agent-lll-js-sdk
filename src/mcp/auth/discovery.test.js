import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  authorizationServerMetadataUrls,
  checkResourceAllowed,
  discoverAuthorizationServerMetadata,
  discoverProtectedResourceMetadata,
  protectedResourceMetadataUrls,
  resourceUrlFromServerUrl,
} from './discovery.js'
import { OAuthError } from './errors.js'
import { createFakeFetch, json, text } from './__fixtures__/fake-fetch.js'

const PRM_DOC = {
  resource: 'https://mcp.example.com/public/mcp',
  authorization_servers: ['https://auth.example.com'],
}

test('resourceUrlFromServerUrl: canonical form', () => {
  assert.equal(resourceUrlFromServerUrl('HTTPS://MCP.Example.COM/'), 'https://mcp.example.com')
  assert.equal(resourceUrlFromServerUrl('https://mcp.example.com'), 'https://mcp.example.com')
  assert.equal(resourceUrlFromServerUrl('https://mcp.example.com:443/mcp#frag'), 'https://mcp.example.com/mcp')
  assert.equal(resourceUrlFromServerUrl('https://mcp.example.com:8443'), 'https://mcp.example.com:8443')
  assert.equal(resourceUrlFromServerUrl('https://mcp.example.com/server/mcp/'), 'https://mcp.example.com/server/mcp/')
  // query 与 userinfo 不进资源标识(query 常带 API Key)
  assert.equal(resourceUrlFromServerUrl('https://u:p@mcp.example.com/mcp?api_key=k'), 'https://mcp.example.com/mcp')
  assert.equal(resourceUrlFromServerUrl(new URL('http://localhost:3000/mcp')), 'http://localhost:3000/mcp')
  assert.throws(() => resourceUrlFromServerUrl('mcp.example.com'), TypeError)
})

test('checkResourceAllowed: origin match + path-segment-aware prefix', () => {
  const ok = (requestedResource, configuredResource) => checkResourceAllowed({ requestedResource, configuredResource })
  assert.equal(ok('https://mcp.example.com/mcp', 'https://mcp.example.com/mcp'), true)
  assert.equal(ok('https://mcp.example.com/mcp', 'https://mcp.example.com'), true)
  assert.equal(ok('https://mcp.example.com/api/users', 'https://mcp.example.com/api'), true)
  assert.equal(ok('https://mcp.example.com/api/users', 'https://mcp.example.com/api/'), true)
  assert.equal(ok('https://mcp.example.com/api123', 'https://mcp.example.com/api'), false)
  assert.equal(ok('https://mcp.example.com/mcp', 'https://mcp.example.com/mcp/deeper'), false)
  assert.equal(ok('https://mcp.example.com/mcp', 'https://other.example.com/mcp'), false)
  assert.equal(ok('https://mcp.example.com/mcp', 'http://mcp.example.com/mcp'), false)
  assert.equal(ok('https://mcp.example.com/mcp', 'https://mcp.example.com:8443/mcp'), false)
  assert.equal(ok('https://MCP.example.com/mcp', 'https://mcp.EXAMPLE.com/mcp'), true)
  assert.equal(ok('https://mcp.example.com/mcp', 'not a url'), false)
})

test('protectedResourceMetadataUrls: header URL first, then path-suffixed, then root', () => {
  assert.deepEqual(protectedResourceMetadataUrls('https://mcp.example.com/public/mcp'), [
    'https://mcp.example.com/.well-known/oauth-protected-resource/public/mcp',
    'https://mcp.example.com/.well-known/oauth-protected-resource',
  ])
  assert.deepEqual(protectedResourceMetadataUrls('https://mcp.example.com/public/mcp/'), [
    'https://mcp.example.com/.well-known/oauth-protected-resource/public/mcp',
    'https://mcp.example.com/.well-known/oauth-protected-resource',
  ])
  // 服务器在根路径:只有根 well-known
  assert.deepEqual(protectedResourceMetadataUrls('https://mcp.example.com/'), [
    'https://mcp.example.com/.well-known/oauth-protected-resource',
  ])
  assert.deepEqual(
    protectedResourceMetadataUrls('https://mcp.example.com/mcp', 'https://meta.example.com/prm.json'),
    [
      'https://meta.example.com/prm.json',
      'https://mcp.example.com/.well-known/oauth-protected-resource/mcp',
      'https://mcp.example.com/.well-known/oauth-protected-resource',
    ],
  )
  // 非 http(s) 的 header 值被忽略
  assert.deepEqual(protectedResourceMetadataUrls('https://mcp.example.com/', 'javascript:alert(1)'), [
    'https://mcp.example.com/.well-known/oauth-protected-resource',
  ])
  // RFC 9728 §3.1:path-suffixed 候选保留 query
  assert.equal(
    protectedResourceMetadataUrls('https://mcp.example.com/mcp?tenant=a')[0],
    'https://mcp.example.com/.well-known/oauth-protected-resource/mcp?tenant=a',
  )
})

test('authorizationServerMetadataUrls: spec order for issuer with and without path', () => {
  assert.deepEqual(authorizationServerMetadataUrls('https://auth.example.com/tenant1'), [
    'https://auth.example.com/.well-known/oauth-authorization-server/tenant1',
    'https://auth.example.com/.well-known/openid-configuration/tenant1',
    'https://auth.example.com/tenant1/.well-known/openid-configuration',
  ])
  assert.deepEqual(authorizationServerMetadataUrls('https://auth.example.com/tenant1/'), [
    'https://auth.example.com/.well-known/oauth-authorization-server/tenant1',
    'https://auth.example.com/.well-known/openid-configuration/tenant1',
    'https://auth.example.com/tenant1/.well-known/openid-configuration',
  ])
  assert.deepEqual(authorizationServerMetadataUrls('https://auth.example.com'), [
    'https://auth.example.com/.well-known/oauth-authorization-server',
    'https://auth.example.com/.well-known/openid-configuration',
  ])
  assert.deepEqual(authorizationServerMetadataUrls('https://auth.example.com/'), [
    'https://auth.example.com/.well-known/oauth-authorization-server',
    'https://auth.example.com/.well-known/openid-configuration',
  ])
})

test('discoverProtectedResourceMetadata: path-suffixed 404 falls back to root; sends MCP-Protocol-Version', async () => {
  const f = createFakeFetch({
    'GET https://mcp.example.com/.well-known/oauth-protected-resource': () => json(200, PRM_DOC),
  })
  const doc = await discoverProtectedResourceMetadata('https://mcp.example.com/public/mcp', {
    fetchFn: f.fetchFn,
    protocolVersion: '2025-11-25',
  })
  assert.deepEqual(doc, PRM_DOC)
  assert.deepEqual(f.calls.map((c) => c.url), [
    'https://mcp.example.com/.well-known/oauth-protected-resource/public/mcp',
    'https://mcp.example.com/.well-known/oauth-protected-resource',
  ])
  for (const c of f.calls) assert.equal(c.headers.get('mcp-protocol-version'), '2025-11-25')
})

test('discoverProtectedResourceMetadata: resource_metadata from the header takes precedence', async () => {
  const f = createFakeFetch({
    'GET https://meta.example.com/prm': () => json(200, PRM_DOC),
    'GET https://mcp.example.com/.well-known/oauth-protected-resource/public/mcp': () => json(200, { ...PRM_DOC, resource: 'wrong' }),
  })
  const doc = await discoverProtectedResourceMetadata('https://mcp.example.com/public/mcp', {
    fetchFn: f.fetchFn,
    resourceMetadataUrl: 'https://meta.example.com/prm',
  })
  assert.deepEqual(doc, PRM_DOC)
  assert.deepEqual(f.calls.map((c) => c.url), ['https://meta.example.com/prm'])
  // 未给 protocolVersion 就不发该头
  assert.equal(f.calls[0].headers.get('mcp-protocol-version'), null)
})

test('discoverProtectedResourceMetadata: header URL 404 → well-known candidates are still tried', async () => {
  const f = createFakeFetch({
    'GET https://mcp.example.com/.well-known/oauth-protected-resource/public/mcp': () => json(200, PRM_DOC),
  })
  const doc = await discoverProtectedResourceMetadata('https://mcp.example.com/public/mcp', {
    fetchFn: f.fetchFn,
    resourceMetadataUrl: 'https://meta.example.com/missing',
  })
  assert.deepEqual(doc, PRM_DOC)
  assert.equal(f.calls.length, 2)
})

test('discoverProtectedResourceMetadata: unusable documents are skipped; none usable → undefined', async () => {
  const f = createFakeFetch({
    // 缺 authorization_servers:无用,继续下一个
    'GET https://mcp.example.com/.well-known/oauth-protected-resource/mcp': () => json(200, { resource: 'https://mcp.example.com/mcp' }),
    // SPA 兜底:200 + HTML
    'GET https://mcp.example.com/.well-known/oauth-protected-resource': () => text(200, '<html></html>'),
  })
  const doc = await discoverProtectedResourceMetadata('https://mcp.example.com/mcp', { fetchFn: f.fetchFn })
  assert.equal(doc, undefined)
  assert.equal(f.calls.length, 2)
})

test('discoverProtectedResourceMetadata: 4xx other than 404 continues, 5xx throws', async () => {
  const f401 = createFakeFetch({
    'GET https://mcp.example.com/.well-known/oauth-protected-resource/mcp': () => text(401, 'no'),
    'GET https://mcp.example.com/.well-known/oauth-protected-resource': () => json(200, PRM_DOC),
  })
  assert.deepEqual(
    await discoverProtectedResourceMetadata('https://mcp.example.com/mcp', { fetchFn: f401.fetchFn }),
    PRM_DOC,
  )

  const f500 = createFakeFetch({
    'GET https://mcp.example.com/.well-known/oauth-protected-resource/mcp?api_key=SECRET': () => text(503, 'down'),
  })
  await assert.rejects(
    discoverProtectedResourceMetadata('https://mcp.example.com/mcp?api_key=SECRET', { fetchFn: f500.fetchFn }),
    (err) => {
      assert.ok(err instanceof OAuthError)
      assert.equal(err.error, 'metadata_discovery_failed')
      assert.equal(err.status, 503)
      assert.ok(!err.message.includes('SECRET'))
      assert.ok(!err.endpoint.includes('SECRET'))
      return true
    },
  )
})

test('discoverProtectedResourceMetadata: all candidates unreachable → network_error', async () => {
  const fetchFn = async () => { throw new TypeError('fetch failed') }
  await assert.rejects(
    discoverProtectedResourceMetadata('https://mcp.example.com/mcp', { fetchFn }),
    (err) => err instanceof OAuthError && err.error === 'network_error',
  )
})

test('discoverAuthorizationServerMetadata: tries the spec order until one answers', async () => {
  const meta = { issuer: 'https://auth.example.com/tenant1', authorization_endpoint: 'https://auth.example.com/tenant1/authorize' }
  const f = createFakeFetch({
    'GET https://auth.example.com/tenant1/.well-known/openid-configuration': () => json(200, meta),
  })
  const doc = await discoverAuthorizationServerMetadata('https://auth.example.com/tenant1', {
    fetchFn: f.fetchFn,
    protocolVersion: '2025-11-25',
  })
  assert.deepEqual(doc, meta)
  assert.deepEqual(f.calls.map((c) => c.url), authorizationServerMetadataUrls('https://auth.example.com/tenant1'))
  assert.equal(f.calls[0].headers.get('mcp-protocol-version'), '2025-11-25')
  assert.equal(f.calls[0].headers.get('accept'), 'application/json')
})

test('discoverAuthorizationServerMetadata: nothing found → undefined', async () => {
  const f = createFakeFetch({})
  assert.equal(await discoverAuthorizationServerMetadata('https://auth.example.com', { fetchFn: f.fetchFn }), undefined)
  assert.equal(f.calls.length, 2)
})

test('discoverAuthorizationServerMetadata: a network error on one URL moves on; all failing throws', async () => {
  const meta = { issuer: 'https://auth.example.com', token_endpoint: 'https://auth.example.com/token' }
  let n = 0
  const partial = async (url) => {
    n++
    if (url.endsWith('/oauth-authorization-server')) throw new TypeError('fetch failed')
    return json(200, meta)
  }
  assert.deepEqual(await discoverAuthorizationServerMetadata('https://auth.example.com', { fetchFn: partial }), meta)
  assert.equal(n, 2)

  const down = async () => { throw new TypeError('fetch failed') }
  await assert.rejects(
    discoverAuthorizationServerMetadata('https://auth.example.com', { fetchFn: down }),
    (err) => err instanceof OAuthError && err.error === 'network_error' && err.cause instanceof Error,
  )
})

test('discovery: a CORS-style failure is retried once without the MCP-Protocol-Version header', async () => {
  const seen = []
  const fetchFn = async (url, init) => {
    const h = new Headers(init.headers)
    seen.push(h.get('mcp-protocol-version'))
    if (h.has('mcp-protocol-version')) throw new TypeError('Failed to fetch')
    return json(200, { issuer: 'https://auth.example.com', token_endpoint: 'https://auth.example.com/token' })
  }
  const doc = await discoverAuthorizationServerMetadata('https://auth.example.com', { fetchFn, protocolVersion: '2025-11-25' })
  assert.equal(doc.issuer, 'https://auth.example.com')
  assert.deepEqual(seen, ['2025-11-25', null])
})

test('discovery: a timeout surfaces immediately as OAuthError timeout', async () => {
  const fetchFn = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
  })
  // AbortSignal.timeout 的计时器是 unref 的;替身 fetch 不占 socket,得自己撑住事件循环。
  const keepAlive = setTimeout(() => {}, 5000)
  const started = Date.now()
  try {
    await assert.rejects(
      discoverAuthorizationServerMetadata('https://auth.example.com', { fetchFn, timeoutMs: 30 }),
      (err) => err instanceof OAuthError && err.error === 'timeout',
    )
  } finally {
    clearTimeout(keepAlive)
  }
  assert.ok(Date.now() - started < 1000)
})
