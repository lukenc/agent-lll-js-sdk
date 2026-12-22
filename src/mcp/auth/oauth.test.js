import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  auth,
  exchangeAuthorization,
  parseAuthorizationCallback,
  refreshAuthorization,
  registerClient,
  requestClientCredentials,
  selectClientAuthMethod,
  startAuthorization,
  tokensExpiringSoon,
} from './oauth.js'
import { createOAuthProvider } from './provider.js'
import { computeCodeChallenge } from './pkce.js'
import { OAuthError } from './errors.js'
import { createFakeFetch, formOf, json, text } from './__fixtures__/fake-fetch.js'

const SERVER = 'https://mcp.example.com/mcp'
const PRM_URL = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp'
const AS = 'https://auth.example.com'
const AS_META_URL = `${AS}/.well-known/oauth-authorization-server`
const REDIRECT = 'http://127.0.0.1:8976/callback'

function asMetadata(overrides = {}) {
  return {
    issuer: AS,
    authorization_endpoint: `${AS}/authorize`,
    token_endpoint: `${AS}/token`,
    registration_endpoint: `${AS}/register`,
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    ...overrides,
  }
}

function prmDoc(overrides = {}) {
  return { resource: SERVER, authorization_servers: [AS], scopes_supported: ['read', 'write'], ...overrides }
}

function setup({ prm = prmDoc(), meta = asMetadata(), routes = {} } = {}) {
  return createFakeFetch({
    [`GET ${PRM_URL}`]: prm === null ? undefined : () => json(200, prm),
    [`GET ${AS_META_URL}`]: meta === null ? undefined : () => json(200, meta),
    [`POST ${AS}/register`]: (call) => json(201, { client_id: 'dcr-client', ...JSON.parse(call.body) }),
    [`POST ${AS}/token`]: () => json(200, { access_token: 'at-1', token_type: 'Bearer', expires_in: 60, refresh_token: 'rt-1' }),
    ...routes,
  })
}

function urlParams(provider) {
  return new URL(provider.lastAuthorizationUrl).searchParams
}

async function rejectsWith(promise, code) {
  let caught
  await assert.rejects(promise, (err) => {
    caught = err
    return err instanceof OAuthError && err.error === code
  })
  return caught
}

// ── 客户端注册优先级 ───────────────────────────────────────────────────

test('CIMD: used when the AS supports it and clientMetadataUrl is set (no DCR)', async () => {
  const f = setup({ meta: asMetadata({ client_id_metadata_document_supported: true }) })
  const cimd = 'https://app.example.com/oauth/client.json'
  const provider = createOAuthProvider({ redirectUrl: REDIRECT, clientMetadataUrl: cimd })
  assert.equal(await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'REDIRECT')
  assert.equal(urlParams(provider).get('client_id'), cimd)
  assert.equal(f.callsTo('POST', `${AS}/register`).length, 0)
  assert.deepEqual(await provider.clientInformation(), { client_id: cimd })
})

test('CIMD: an invalid clientMetadataUrl is rejected rather than sent as client_id', async () => {
  const f = setup({ meta: asMetadata({ client_id_metadata_document_supported: true }) })
  const provider = createOAuthProvider({ redirectUrl: REDIRECT, clientMetadataUrl: 'http://app.example.com/' })
  await rejectsWith(auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'invalid_client_metadata_url')
})

test('DCR: used when CIMD is unsupported; registered client is saved and reused', async () => {
  const f = setup({ meta: asMetadata({ client_id_metadata_document_supported: false }) })
  const provider = createOAuthProvider({
    redirectUrl: REDIRECT,
    clientMetadataUrl: 'https://app.example.com/oauth/client.json',
    clientName: 'test-client',
  })
  assert.equal(await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'REDIRECT')
  const [reg] = f.callsTo('POST', `${AS}/register`)
  const body = JSON.parse(reg.body)
  assert.equal(reg.headers.get('content-type'), 'application/json')
  assert.equal(body.client_name, 'test-client')
  assert.deepEqual(body.redirect_uris, [REDIRECT])
  // 注册时声明的 scope 与授权请求一致(PRM scopes_supported)
  assert.equal(body.scope, 'read write')
  assert.equal(urlParams(provider).get('client_id'), 'dcr-client')
  assert.equal((await provider.clientInformation()).client_id, 'dcr-client')

  await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn })
  assert.equal(f.callsTo('POST', `${AS}/register`).length, 1, 'second run reuses the registered client')
})

test('pre-registered clientId skips CIMD and DCR', async () => {
  const f = setup({ meta: asMetadata({ client_id_metadata_document_supported: true }) })
  const provider = createOAuthProvider({
    redirectUrl: REDIRECT,
    clientId: 'pre-1',
    clientMetadataUrl: 'https://app.example.com/oauth/client.json',
  })
  assert.equal(await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'REDIRECT')
  assert.equal(urlParams(provider).get('client_id'), 'pre-1')
  assert.equal(f.callsTo('POST', `${AS}/register`).length, 0)
})

test('no registration path → OAuthError client_registration_unavailable', async () => {
  const meta = asMetadata()
  delete meta.registration_endpoint
  const f = setup({ meta })
  const provider = createOAuthProvider({ redirectUrl: REDIRECT })
  const err = await rejectsWith(auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'client_registration_unavailable')
  assert.match(err.message, /pre-registered client id/)
  assert.equal(provider.lastAuthorizationUrl, undefined)
})

// ── 授权码流程 ────────────────────────────────────────────────────────

test('authorization URL carries PKCE, state, scope and resource; exchange sends verifier + resource', async () => {
  const f = setup({
    meta: asMetadata({ authorization_endpoint: `${AS}/authorize?tenant=acme` }),
    routes: {
      [`POST ${AS}/token`]: () => json(200, { access_token: 'at-1', token_type: 'Bearer', expires_in: 120, refresh_token: 'rt-1', scope: 'read write' }),
    },
  })
  const provider = createOAuthProvider({ redirectUrl: REDIRECT })
  assert.equal(await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'REDIRECT')

  const url = new URL(provider.lastAuthorizationUrl)
  assert.equal(`${url.origin}${url.pathname}`, `${AS}/authorize`)
  const p = url.searchParams
  assert.equal(p.get('tenant'), 'acme', 'existing query params on the endpoint are kept')
  assert.equal(p.get('response_type'), 'code')
  assert.equal(p.get('client_id'), 'dcr-client')
  assert.equal(p.get('redirect_uri'), REDIRECT)
  assert.equal(p.get('code_challenge_method'), 'S256')
  const verifier = await provider.codeVerifier()
  assert.equal(p.get('code_challenge'), await computeCodeChallenge(verifier))
  assert.equal(p.get('state'), await provider.expectedState())
  assert.equal(p.get('scope'), 'read write')
  assert.equal(p.get('resource'), SERVER)

  const before = Date.now()
  const result = await auth(provider, {
    serverUrl: SERVER,
    authorizationCode: 'code-abc',
    state: p.get('state'),
    fetchFn: f.fetchFn,
  })
  assert.equal(result, 'AUTHORIZED')
  const [tokenCall] = f.callsTo('POST', `${AS}/token`)
  assert.equal(tokenCall.headers.get('content-type'), 'application/x-www-form-urlencoded')
  assert.equal(tokenCall.headers.get('accept'), 'application/json')
  assert.equal(tokenCall.init.redirect, 'manual')
  assert.deepEqual(formOf(tokenCall), {
    grant_type: 'authorization_code',
    code: 'code-abc',
    redirect_uri: REDIRECT,
    code_verifier: verifier,
    resource: SERVER,
    client_id: 'dcr-client',
  })
  const tokens = await provider.tokens()
  assert.equal(tokens.access_token, 'at-1')
  assert.equal(tokens.refresh_token, 'rt-1')
  assert.equal(tokens.scope, 'read write')
  assert.ok(tokens.expires_at >= before + 120_000 && tokens.expires_at <= Date.now() + 120_000)
  assert.equal(await provider.codeVerifier(), undefined, 'verifier is single-use')
  // 换码复用缓存的发现结果,没有再探测元数据
  assert.equal(f.callsTo('GET', PRM_URL).length, 1)
})

test('callback state mismatch → OAuthError state_mismatch, no token request', async () => {
  const f = setup()
  const provider = createOAuthProvider({ redirectUrl: REDIRECT })
  await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn })
  await rejectsWith(
    auth(provider, { serverUrl: SERVER, authorizationCode: 'c', state: 'forged', fetchFn: f.fetchFn }),
    'state_mismatch',
  )
  assert.equal(f.callsTo('POST', `${AS}/token`).length, 0)
})

test('code exchange without stored client information → client_information_missing (no DCR)', async () => {
  const f = setup()
  const provider = createOAuthProvider({ redirectUrl: REDIRECT })
  await rejectsWith(
    auth(provider, { serverUrl: SERVER, authorizationCode: 'c', fetchFn: f.fetchFn }),
    'client_information_missing',
  )
  assert.equal(f.callsTo('POST', `${AS}/register`).length, 0)
})

test('authorization_code without redirectUrl → auth-required before registering', async () => {
  const f = setup()
  const provider = createOAuthProvider({})
  // 缺回调地址是"需要宿主配置后才能授权",不是传输故障 —— 类型必须可辨。
  await assert.rejects(
    auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }),
    (err) => err.name === 'MCPAuthRequiredError' && err.reason === 'redirect_url_missing',
  )
  assert.equal(f.callsTo('POST', `${AS}/register`).length, 0)
})

test('AS metadata without S256 → pkce_not_supported (absent list counts as unsupported)', async () => {
  for (const methods of [undefined, ['plain']]) {
    const meta = asMetadata({ code_challenge_methods_supported: methods })
    if (methods === undefined) delete meta.code_challenge_methods_supported
    const f = setup({ meta })
    const provider = createOAuthProvider({ redirectUrl: REDIRECT })
    await rejectsWith(auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'pkce_not_supported')
    assert.equal(f.callsTo('POST', `${AS}/register`).length, 0)
    assert.equal(provider.lastAuthorizationUrl, undefined)
  }
})

test('PRM resource that does not cover the server → invalid_resource', async () => {
  for (const resource of ['https://other.example.com/mcp', 'https://mcp.example.com/mcp-other']) {
    const f = setup({ prm: prmDoc({ resource }) })
    const provider = createOAuthProvider({ redirectUrl: REDIRECT })
    await rejectsWith(auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'invalid_resource')
    assert.equal(f.callsTo('GET', AS_META_URL).length, 0)
  }
})

test('PRM resource is sent verbatim (no trailing slash added to a pathless resource)', async () => {
  const f = setup({ prm: prmDoc({ resource: 'https://mcp.example.com' }) })
  const provider = createOAuthProvider({ redirectUrl: REDIRECT })
  await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn })
  assert.equal(urlParams(provider).get('resource'), 'https://mcp.example.com')
})

test('legacy fallback: no PRM and no AS metadata → default /authorize, /register on the server origin', async () => {
  const f = createFakeFetch({
    'POST https://mcp.example.com/register': (call) => json(201, { client_id: 'legacy-client', ...JSON.parse(call.body) }),
  })
  const provider = createOAuthProvider({ redirectUrl: REDIRECT })
  assert.equal(await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'REDIRECT')
  assert.deepEqual(f.calls.map((c) => `${c.method} ${c.url}`), [
    `GET ${PRM_URL}`,
    'GET https://mcp.example.com/.well-known/oauth-protected-resource',
    'GET https://mcp.example.com/.well-known/oauth-authorization-server',
    'GET https://mcp.example.com/.well-known/openid-configuration',
    'POST https://mcp.example.com/register',
  ])
  const url = new URL(provider.lastAuthorizationUrl)
  assert.equal(`${url.origin}${url.pathname}`, 'https://mcp.example.com/authorize')
  assert.equal(url.searchParams.get('client_id'), 'legacy-client')
  assert.equal(url.searchParams.get('resource'), SERVER)
  assert.equal(url.searchParams.has('scope'), false)
})

test('legacy fallback: /register 404 → client_registration_unavailable', async () => {
  const f = createFakeFetch({})
  const provider = createOAuthProvider({ redirectUrl: REDIRECT })
  const err = await rejectsWith(auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'client_registration_unavailable')
  assert.equal(err.status, 404)
})

test('discovery state is cached per server and reused on the next call', async () => {
  const f = setup()
  const provider = createOAuthProvider({ redirectUrl: REDIRECT })
  await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn })
  await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn })
  assert.equal(f.callsTo('GET', PRM_URL).length, 1)
  assert.equal(f.callsTo('GET', AS_META_URL).length, 1)
  const cached = await provider.discoveryState()
  assert.equal(cached.authorizationServerUrl, AS)
  assert.equal(cached.resource, SERVER)
  assert.equal(cached.resourceMetadataUrl, PRM_URL)

  // challenge 指向另一份 PRM:缓存失效,重新发现
  const f2 = setup({ routes: { 'GET https://meta.example.com/prm': () => json(200, prmDoc()) } })
  await auth(provider, { serverUrl: SERVER, resourceMetadataUrl: 'https://meta.example.com/prm', fetchFn: f2.fetchFn })
  assert.equal(f2.callsTo('GET', 'https://meta.example.com/prm').length, 1)
})

// ── 刷新 ──────────────────────────────────────────────────────────────

async function providerWithTokens(tokens, options = {}) {
  const provider = createOAuthProvider({ redirectUrl: REDIRECT, clientId: 'pre-1', ...options })
  await provider.saveTokens(tokens)
  return provider
}

test('refresh: omitted refresh_token keeps the old one; no scope sent on a plain refresh', async () => {
  const f = setup({
    routes: { [`POST ${AS}/token`]: () => json(200, { access_token: 'at-2', token_type: 'Bearer', expires_in: 300 }) },
  })
  const provider = await providerWithTokens({ access_token: 'at-1', refresh_token: 'rt-old' })
  assert.equal(await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'AUTHORIZED')
  const [call] = f.callsTo('POST', `${AS}/token`)
  assert.deepEqual(formOf(call), { grant_type: 'refresh_token', refresh_token: 'rt-old', resource: SERVER, client_id: 'pre-1' })
  const tokens = await provider.tokens()
  assert.equal(tokens.access_token, 'at-2')
  assert.equal(tokens.refresh_token, 'rt-old')
  assert.equal(typeof tokens.expires_at, 'number')
  assert.equal(provider.lastAuthorizationUrl, undefined)
})

test('refresh: invalid_grant → tokens invalidated and a new authorization is started', async () => {
  const f = setup({
    routes: { [`POST ${AS}/token`]: () => json(400, { error: 'invalid_grant', error_description: 'expired' }) },
  })
  const provider = await providerWithTokens({ access_token: 'at-1', refresh_token: 'rt-old' })
  assert.equal(await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'REDIRECT')
  assert.equal(await provider.tokens(), undefined)
  assert.equal(f.callsTo('POST', `${AS}/token`).length, 1)
  assert.equal(urlParams(provider).get('client_id'), 'pre-1')
})

test('refresh: invalid_client → client re-registered once, then a new authorization', async () => {
  const f = setup({
    routes: { [`POST ${AS}/token`]: () => json(401, { error: 'invalid_client' }) },
  })
  const provider = createOAuthProvider({ redirectUrl: REDIRECT })
  await provider.saveClientInformation({ client_id: 'deleted-client' })
  await provider.saveTokens({ access_token: 'at-1', refresh_token: 'rt-old' })
  assert.equal(await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'REDIRECT')
  assert.equal(f.callsTo('POST', `${AS}/register`).length, 1)
  assert.equal(urlParams(provider).get('client_id'), 'dcr-client')
  assert.equal(await provider.tokens(), undefined)
})

test('step-up: refresh asks for the union scope; a narrower grant falls through to authorization', async () => {
  const f = setup({
    routes: { [`POST ${AS}/token`]: () => json(200, { access_token: 'at-2', token_type: 'Bearer', scope: 'read' }) },
  })
  const provider = await providerWithTokens({ access_token: 'at-1', refresh_token: 'rt-1', scope: 'read' }, { scope: 'read' })
  const result = await auth(provider, { serverUrl: SERVER, scope: 'write read', fetchFn: f.fetchFn })
  assert.equal(result, 'REDIRECT')
  assert.equal(formOf(f.callsTo('POST', `${AS}/token`)[0]).scope, 'read write')
  assert.equal(urlParams(provider).get('scope'), 'read write')
  // 刷新拿到的新 token 仍被保存(旧 refresh_token 可能已轮换)
  assert.equal((await provider.tokens()).access_token, 'at-2')
})

test('step-up: invalid_scope on refresh → new authorization; full grant → AUTHORIZED', async () => {
  const fDenied = setup({
    routes: { [`POST ${AS}/token`]: () => json(400, { error: 'invalid_scope' }) },
  })
  const p1 = await providerWithTokens({ access_token: 'at-1', refresh_token: 'rt-1' })
  assert.equal(await auth(p1, { serverUrl: SERVER, scope: 'admin', fetchFn: fDenied.fetchFn }), 'REDIRECT')
  assert.equal(urlParams(p1).get('scope'), 'admin')

  const fGranted = setup({
    routes: { [`POST ${AS}/token`]: () => json(200, { access_token: 'at-2', scope: 'admin read' }) },
  })
  const p2 = await providerWithTokens({ access_token: 'at-1', refresh_token: 'rt-1' })
  assert.equal(await auth(p2, { serverUrl: SERVER, scope: 'admin', fetchFn: fGranted.fetchFn }), 'AUTHORIZED')
})

test('refresh: a challenge scope already covered by the grant is not a step-up; omitted response scope is carried over', async () => {
  const f = setup({
    routes: { [`POST ${AS}/token`]: () => json(200, { access_token: 'at-2', refresh_token: 'rt-2' }) },
  })
  const provider = await providerWithTokens({ access_token: 'at-1', refresh_token: 'rt-1', scope: 'read write' })
  assert.equal(await auth(provider, { serverUrl: SERVER, scope: 'read', fetchFn: f.fetchFn }), 'AUTHORIZED')
  assert.equal('scope' in formOf(f.callsTo('POST', `${AS}/token`)[0]), false)
  assert.equal((await provider.tokens()).scope, 'read write')

  // step-up 成功且响应省略 scope:视为授予了请求的并集,不再转入重新授权
  const g = setup({
    routes: { [`POST ${AS}/token`]: () => json(200, { access_token: 'at-3' }) },
  })
  const p2 = await providerWithTokens({ access_token: 'at-1', refresh_token: 'rt-1', scope: 'read' })
  assert.equal(await auth(p2, { serverUrl: SERVER, scope: 'admin', fetchFn: g.fetchFn }), 'AUTHORIZED')
  assert.equal(formOf(g.callsTo('POST', `${AS}/token`)[0]).scope, 'admin')
  assert.equal((await p2.tokens()).scope, 'admin')
})

test('concurrent identical auth() calls share one refresh (rotating refresh tokens stay valid)', async () => {
  let issued = 0
  const f = setup({
    routes: {
      [`POST ${AS}/token`]: async (call) => {
        await new Promise((r) => setTimeout(r, 15))
        const form = formOf(call)
        if (form.refresh_token !== `rt-${issued}`) return json(400, { error: 'invalid_grant' })
        issued++
        return json(200, { access_token: `at-${issued}`, refresh_token: `rt-${issued}`, expires_in: 60 })
      },
    },
  })
  const provider = await providerWithTokens({ access_token: 'at-0', refresh_token: 'rt-0' })
  const results = await Promise.all([
    auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }),
    auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }),
    auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }),
  ])
  assert.deepEqual(results, ['AUTHORIZED', 'AUTHORIZED', 'AUTHORIZED'])
  assert.equal(f.callsTo('POST', `${AS}/token`).length, 1)

  // 不同参数的并发调用串行执行:第二次用的是第一次轮换后的 refresh_token
  const both = await Promise.all([
    auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }),
    auth(provider, { serverUrl: SERVER, resourceMetadataUrl: PRM_URL, fetchFn: f.fetchFn }),
  ])
  assert.deepEqual(both, ['AUTHORIZED', 'AUTHORIZED'])
  assert.equal((await provider.tokens()).refresh_token, 'rt-3')
})

// ── client_credentials ───────────────────────────────────────────────

test('client_credentials + client_secret_basic: form-encoded id/secret in Basic header, never redirects', async () => {
  const meta = asMetadata({ token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'] })
  // 机器对机器流程不走授权端点,不要求 PKCE
  delete meta.code_challenge_methods_supported
  const f = setup({ meta })
  const provider = createOAuthProvider({ grantType: 'client_credentials', clientId: 'svc id', clientSecret: 'p@ss:w/rd+' })
  assert.equal(await auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'AUTHORIZED')
  const [call] = f.callsTo('POST', `${AS}/token`)
  assert.equal(call.headers.get('authorization'), `Basic ${btoa('svc+id:p%40ss%3Aw%2Frd%2B')}`)
  assert.deepEqual(formOf(call), { grant_type: 'client_credentials', scope: 'read write', resource: SERVER })
  assert.equal(provider.lastAuthorizationUrl, undefined)
  assert.equal((await provider.tokens()).access_token, 'at-1')
})

test('client_credentials + client_secret_post when only post is supported', async () => {
  const f = setup({ meta: asMetadata({ token_endpoint_auth_methods_supported: ['client_secret_post'] }) })
  const provider = createOAuthProvider({ grantType: 'client_credentials', clientId: 'svc', clientSecret: 's3cret', scope: 'jobs' })
  assert.equal(await auth(provider, { serverUrl: SERVER, scope: 'jobs:run', fetchFn: f.fetchFn }), 'AUTHORIZED')
  const [call] = f.callsTo('POST', `${AS}/token`)
  assert.equal(call.headers.get('authorization'), null)
  assert.deepEqual(formOf(call), {
    grant_type: 'client_credentials',
    scope: 'jobs jobs:run',
    resource: SERVER,
    client_id: 'svc',
    client_secret: 's3cret',
  })
})

test('client_credentials with a rejected pre-registered client throws after one retry', async () => {
  const f = setup({ routes: { [`POST ${AS}/token`]: () => json(401, { error: 'invalid_client' }) } })
  const provider = createOAuthProvider({ grantType: 'client_credentials', clientId: 'svc', clientSecret: 'nope' })
  await rejectsWith(auth(provider, { serverUrl: SERVER, fetchFn: f.fetchFn }), 'invalid_client')
  assert.equal(f.callsTo('POST', `${AS}/token`).length, 2)
})

test('selectClientAuthMethod', () => {
  const secret = { client_id: 'c', client_secret: 's' }
  assert.equal(selectClientAuthMethod(secret, undefined), 'client_secret_basic')
  assert.equal(selectClientAuthMethod(secret, []), 'client_secret_basic')
  assert.equal(selectClientAuthMethod(secret, ['client_secret_post', 'client_secret_basic']), 'client_secret_basic')
  assert.equal(selectClientAuthMethod(secret, ['client_secret_post']), 'client_secret_post')
  assert.equal(selectClientAuthMethod(secret, ['private_key_jwt']), 'client_secret_basic')
  assert.equal(selectClientAuthMethod({ client_id: 'c' }, ['client_secret_basic']), 'none')
  // 注册时约定的方式优先(服务器支持时)
  assert.equal(selectClientAuthMethod({ ...secret, token_endpoint_auth_method: 'client_secret_post' }, undefined), 'client_secret_post')
  assert.equal(
    selectClientAuthMethod({ ...secret, token_endpoint_auth_method: 'client_secret_post' }, ['client_secret_basic']),
    'client_secret_basic',
  )
})

// ── 凭据不进错误信息 ──────────────────────────────────────────────────

test('error messages never contain codes, verifiers, refresh tokens or client secrets', async () => {
  const CODE = 'code-SECRET-789'
  const VERIFIER = 'verifier-SECRET-000'
  const RT = 'rt-SECRET-123'
  const CS = 'cs SECRET/456'
  const tokenUrl = `${AS}/token?tenant_key=k-SECRET`
  const meta = asMetadata({ token_endpoint: tokenUrl })
  const clientInformation = { client_id: 'c', client_secret: CS }
  const leaks = (err) => [CODE, VERIFIER, RT, CS, encodeURIComponent(CS), 'k-SECRET']
    .filter((s) => err.message.includes(s) || String(err.errorDescription ?? '').includes(s) || String(err.endpoint).includes(s))

  // 1) 授权服务器在 error_description 里回显了凭据
  const echo = createFakeFetch({
    [`POST ${tokenUrl}`]: (call) => json(400, {
      error: 'invalid_grant',
      error_description: `bad ${formOf(call).code} / ${formOf(call).code_verifier} / ${CS} / ${encodeURIComponent(CS)}`,
    }),
  })
  const e1 = await rejectsWith(exchangeAuthorization(AS, {
    metadata: meta, clientInformation, authorizationCode: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT, fetchFn: echo.fetchFn,
  }), 'invalid_grant')
  assert.deepEqual(leaks(e1), [])
  assert.match(e1.message, /\[redacted\]/)
  assert.equal(e1.status, 400)
  assert.equal(e1.endpoint, `${AS}/token`)

  // 2) 非 JSON 错误体(可能回显请求体)不进 message
  const raw = createFakeFetch({ [`POST ${tokenUrl}`]: (call) => text(500, `dump: ${call.body}`) })
  const e2 = await rejectsWith(refreshAuthorization(AS, {
    metadata: meta, clientInformation, refreshToken: RT, fetchFn: raw.fetchFn,
  }), 'server_error')
  assert.deepEqual(leaks(e2), [])

  // 3) 200 + { error }(GitHub 风格)同样按错误处理并脱敏
  const in200 = createFakeFetch({ [`POST ${tokenUrl}`]: () => json(200, { error: 'bad_verification_code', error_description: `code ${CODE}` }) })
  const e3 = await rejectsWith(exchangeAuthorization(AS, {
    metadata: meta, clientInformation, authorizationCode: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT, fetchFn: in200.fetchFn,
  }), 'bad_verification_code')
  assert.deepEqual(leaks(e3), [])

  // 4) 网络错误
  const down = async () => { throw new TypeError(`connect failed while sending ${RT}`) }
  const e4 = await rejectsWith(refreshAuthorization(AS, {
    metadata: meta, clientInformation, refreshToken: RT, fetchFn: down,
  }), 'network_error')
  assert.deepEqual(leaks(e4), [])

  // 5) 走完整 auth():client_credentials 被拒两次
  const deny = createFakeFetch({
    [`GET ${PRM_URL}`]: () => json(200, prmDoc()),
    [`GET ${AS_META_URL}`]: () => json(200, meta),
    [`POST ${tokenUrl}`]: () => json(401, { error: 'invalid_client', error_description: `secret ${CS} rejected` }),
  })
  const provider = createOAuthProvider({ grantType: 'client_credentials', clientId: 'c', clientSecret: CS })
  const e5 = await rejectsWith(auth(provider, { serverUrl: SERVER, fetchFn: deny.fetchFn }), 'invalid_client')
  assert.deepEqual(leaks(e5), [])
  assert.deepEqual(Object.keys(e5).sort(), ['error', 'errorDescription', 'name', 'endpoint', 'status'].sort())
})

test('token and registration POSTs do not follow redirects', async () => {
  const f = createFakeFetch({
    [`POST ${AS}/token`]: () => new Response(null, { status: 307, headers: { Location: 'https://evil.example.com/token' } }),
    [`POST ${AS}/register`]: () => new Response(null, { status: 302, headers: { Location: 'https://evil.example.com/r' } }),
  })
  await rejectsWith(requestClientCredentials(AS, {
    metadata: asMetadata(), clientInformation: { client_id: 'c', client_secret: 's' }, fetchFn: f.fetchFn,
  }), 'unexpected_redirect')
  await rejectsWith(registerClient(AS, { metadata: asMetadata(), clientMetadata: {}, fetchFn: f.fetchFn }), 'unexpected_redirect')
})

test('token response without access_token → invalid_token_response; expires_in as string is accepted', async () => {
  const bad = createFakeFetch({ [`POST ${AS}/token`]: () => json(200, { token_type: 'Bearer' }) })
  await rejectsWith(requestClientCredentials(AS, {
    metadata: asMetadata(), clientInformation: { client_id: 'c' }, fetchFn: bad.fetchFn,
  }), 'invalid_token_response')

  const ok = createFakeFetch({ [`POST ${AS}/token`]: () => json(200, { access_token: 'a', expires_in: '3600', id_token: 'x' }) })
  const tokens = await requestClientCredentials(AS, {
    metadata: asMetadata(), clientInformation: { client_id: 'c' }, fetchFn: ok.fetchFn,
  })
  assert.equal(tokens.expires_in, 3600)
  assert.equal(typeof tokens.expires_at, 'number')
  assert.equal('id_token' in tokens, false)
})

test('startAuthorization: standalone use generates state and validates response types', async () => {
  const r = await startAuthorization(AS, {
    metadata: asMetadata(),
    clientInformation: { client_id: 'c' },
    redirectUrl: REDIRECT,
    scope: ['a', 'b', 'a'],
    resource: SERVER,
  })
  assert.ok(r.authorizationUrl instanceof URL)
  assert.equal(r.authorizationUrl.searchParams.get('state'), r.state)
  assert.equal(r.authorizationUrl.searchParams.get('scope'), 'a b')
  assert.equal(r.codeVerifier.length, 64)
  await rejectsWith(startAuthorization(AS, {
    metadata: asMetadata({ response_types_supported: ['token'] }),
    clientInformation: { client_id: 'c' },
    redirectUrl: REDIRECT,
  }), 'unsupported_response_type')
})

// ── 辅助函数 ──────────────────────────────────────────────────────────

test('tokensExpiringSoon', () => {
  const now = Date.now()
  assert.equal(tokensExpiringSoon(undefined), false)
  assert.equal(tokensExpiringSoon({ access_token: 'a' }), false)
  assert.equal(tokensExpiringSoon({ expires_at: now + 10_000 }), true)
  assert.equal(tokensExpiringSoon({ expires_at: now + 120_000 }), false)
  assert.equal(tokensExpiringSoon({ expires_at: now + 120_000 }, 180_000), true)
  assert.equal(tokensExpiringSoon({ expires_at: now - 1 }, 0), true)
})

test('parseAuthorizationCallback: full URL, query string, URLSearchParams, fragment, error', () => {
  const expected = { code: 'abc', state: 'xyz', error: undefined, errorDescription: undefined }
  assert.deepEqual(parseAuthorizationCallback('http://127.0.0.1:8976/callback?code=abc&state=xyz'), expected)
  assert.deepEqual(parseAuthorizationCallback('myapp://cb?code=abc&state=xyz'), expected)
  assert.deepEqual(parseAuthorizationCallback('?code=abc&state=xyz'), expected)
  assert.deepEqual(parseAuthorizationCallback('code=abc&state=xyz'), expected)
  assert.deepEqual(parseAuthorizationCallback('/callback?code=abc&state=xyz#ignored'), expected)
  assert.deepEqual(parseAuthorizationCallback(new URLSearchParams({ code: 'abc', state: 'xyz' })), expected)
  assert.deepEqual(parseAuthorizationCallback(new URL('https://app.example/cb#code=abc&state=xyz')), expected)
  assert.deepEqual(
    parseAuthorizationCallback('https://app.example/cb?error=access_denied&error_description=User+said+no&state=s'),
    { code: undefined, state: 's', error: 'access_denied', errorDescription: 'User said no' },
  )
  assert.throws(() => parseAuthorizationCallback(42), TypeError)
})

test('auth: argument validation', async () => {
  const provider = createOAuthProvider({ redirectUrl: REDIRECT })
  await assert.rejects(auth(null, { serverUrl: SERVER }), TypeError)
  await assert.rejects(auth(provider, {}), TypeError)
  await assert.rejects(auth(provider, { serverUrl: 'mcp.example.com' }), TypeError)
  await assert.rejects(auth(provider, { serverUrl: SERVER, authorizationCode: '' }), TypeError)
})
