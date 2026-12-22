import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createMemoryAuthStorage, createOAuthProvider } from './provider.js'
import { OAuthError } from './errors.js'

test('createMemoryAuthStorage: values are deep-copied on set and get', () => {
  const s = createMemoryAuthStorage()
  const value = { a: { b: 1 } }
  s.set('k', value)
  value.a.b = 2
  const out = s.get('k')
  assert.deepEqual(out, { a: { b: 1 } })
  out.a.b = 3
  assert.deepEqual(s.get('k'), { a: { b: 1 } })
  s.delete('k')
  assert.equal(s.get('k'), undefined)
  s.set('k', 1)
  s.set('k', undefined)
  assert.equal(s.get('k'), undefined)
})

test('clientMetadata: authorization_code defaults', () => {
  const p = createOAuthProvider({ redirectUrl: 'http://localhost:3000/cb', clientUri: 'https://app.example', scope: 'read' })
  assert.deepEqual(p.clientMetadata, {
    client_name: 'lll-web-agent',
    client_uri: 'https://app.example',
    redirect_uris: ['http://localhost:3000/cb'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: 'read',
  })
  assert.equal(p.grantType, 'authorization_code')
  assert.equal(p.redirectUrl, 'http://localhost:3000/cb')
  assert.equal(p.scope, 'read')
})

test('clientMetadata: client_credentials with secret', () => {
  const p = createOAuthProvider({ grantType: 'client_credentials', clientId: 'svc', clientSecret: 's' })
  assert.deepEqual(p.clientMetadata, {
    client_name: 'lll-web-agent',
    redirect_uris: [],
    grant_types: ['client_credentials'],
    response_types: [],
    token_endpoint_auth_method: 'client_secret_basic',
  })
  assert.equal(p.redirectUrl, undefined)
})

test('clientInformation: pre-registered id wins over storage; tokenEndpointAuthMethod is carried', async () => {
  const p = createOAuthProvider({ clientId: 'pre', clientSecret: 'sec', tokenEndpointAuthMethod: 'client_secret_post' })
  await p.saveClientInformation({ client_id: 'stored' })
  assert.deepEqual(await p.clientInformation(), {
    client_id: 'pre',
    client_secret: 'sec',
    token_endpoint_auth_method: 'client_secret_post',
  })
  assert.equal(p.clientMetadata.token_endpoint_auth_method, 'client_secret_post')

  const q = createOAuthProvider({})
  assert.equal(await q.clientInformation(), undefined)
  await q.saveClientInformation({ client_id: 'dyn', client_secret: 'x' })
  assert.deepEqual(await q.clientInformation(), { client_id: 'dyn', client_secret: 'x' })
})

test('storage is namespaced by storageKey and may be async', async () => {
  const backing = new Map()
  const asyncStorage = {
    get: async (k) => (backing.has(k) ? JSON.parse(backing.get(k)) : null),
    set: async (k, v) => { backing.set(k, JSON.stringify(v)) },
    delete: async (k) => { backing.delete(k) },
  }
  const a = createOAuthProvider({ storage: asyncStorage, storageKey: 'server-a' })
  const b = createOAuthProvider({ storage: asyncStorage, storageKey: 'server-b' })
  await a.saveTokens({ access_token: 'A' })
  await b.saveTokens({ access_token: 'B' })
  assert.equal((await a.tokens()).access_token, 'A')
  assert.equal((await b.tokens()).access_token, 'B')
  assert.ok(backing.has('server-a:tokens'))
  assert.ok(backing.has('server-b:tokens'))
  // 存储里的 null 视为没有
  assert.equal(await a.codeVerifier(), undefined)
})

test('invalidateCredentials: each scope clears only its own keys; unknown scope throws', async () => {
  const p = createOAuthProvider({ redirectUrl: 'http://localhost/cb' })
  const fill = async () => {
    await p.saveClientInformation({ client_id: 'c' })
    await p.saveTokens({ access_token: 't' })
    await p.saveCodeVerifier('v')
    await p.saveState('s')
    await p.saveDiscoveryState({ serverUrl: 'https://x' })
  }
  const snapshot = async () => ({
    client: await p.clientInformation(),
    tokens: await p.tokens(),
    verifier: await p.codeVerifier(),
    state: await p.expectedState(),
    discovery: await p.discoveryState(),
  })

  await fill()
  await p.invalidateCredentials('tokens')
  let s = await snapshot()
  assert.equal(s.tokens, undefined)
  assert.ok(s.client && s.verifier && s.state && s.discovery)

  await fill()
  await p.invalidateCredentials('client')
  s = await snapshot()
  assert.equal(s.client, undefined)
  assert.ok(s.tokens)

  await fill()
  await p.invalidateCredentials('verifier')
  s = await snapshot()
  assert.equal(s.verifier, undefined)
  assert.equal(s.state, undefined)
  assert.ok(s.tokens && s.client)

  await fill()
  await p.invalidateCredentials('discovery')
  s = await snapshot()
  assert.equal(s.discovery, undefined)
  assert.ok(s.tokens)

  await fill()
  await p.redirectToAuthorization(new URL('https://as.example/authorize?x=1'))
  await p.invalidateCredentials('all')
  s = await snapshot()
  assert.deepEqual(s, { client: undefined, tokens: undefined, verifier: undefined, state: undefined, discovery: undefined })
  assert.equal(p.lastAuthorizationUrl, undefined)

  await assert.rejects(p.invalidateCredentials('everything'), TypeError)
})

test('redirectToAuthorization: records the URL and calls onAuthorizationUrl with a string', async () => {
  const seen = []
  const p = createOAuthProvider({ onAuthorizationUrl: async (u) => { seen.push(u) } })
  await p.redirectToAuthorization(new URL('https://as.example/authorize?client_id=c'))
  assert.deepEqual(seen, ['https://as.example/authorize?client_id=c'])
  assert.equal(p.lastAuthorizationUrl, 'https://as.example/authorize?client_id=c')

  const silent = createOAuthProvider({})
  await silent.redirectToAuthorization(new URL('https://as.example/a'))
  assert.equal(silent.lastAuthorizationUrl, 'https://as.example/a')
})

test('state(): fresh random value each time', async () => {
  const p = createOAuthProvider({})
  const a = await p.state()
  assert.match(a, /^[A-Za-z0-9\-_]{43}$/)
  assert.notEqual(a, await p.state())
})

test('createOAuthProvider: option validation', () => {
  assert.throws(() => createOAuthProvider({ grantType: 'password' }), TypeError)
  assert.throws(() => createOAuthProvider({ storage: {} }), TypeError)
  assert.throws(() => createOAuthProvider({ clientSecret: 's' }), TypeError)
  assert.throws(() => createOAuthProvider({ onAuthorizationUrl: 'nope' }), TypeError)
  assert.equal(createOAuthProvider({ redirectUrl: new URL('http://localhost/cb') }).redirectUrl, 'http://localhost/cb')
})

test('OAuthError: copies only whitelisted scalar fields; endpoint loses its query', () => {
  const cause = new Error('ECONNREFUSED')
  const err = new OAuthError('Token request failed', {
    error: 'invalid_grant',
    errorDescription: 'expired',
    status: 400,
    endpoint: 'https://as.example/token?api_key=SECRET#frag',
    cause,
    client_secret: 'LEAK',
    headers: { Authorization: 'Bearer LEAK' },
  })
  assert.equal(err.name, 'OAuthError')
  assert.equal(err.error, 'invalid_grant')
  assert.equal(err.errorDescription, 'expired')
  assert.equal(err.status, 400)
  assert.equal(err.endpoint, 'https://as.example/token')
  assert.equal(err.cause, cause)
  assert.ok(!JSON.stringify({ ...err, message: err.message }).includes('LEAK'))
  assert.ok(err instanceof Error)

  const bare = new OAuthError('x', { error: 42, status: 'nope', cause: 'not an error' })
  assert.equal(bare.error, 'unknown_error')
  assert.equal('status' in bare, false)
  assert.equal(bare.cause, undefined)
})
