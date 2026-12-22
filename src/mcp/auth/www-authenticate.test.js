import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseAuthChallenges, parseWWWAuthenticate } from './www-authenticate.js'

test('parseWWWAuthenticate: null / empty / non-string input → null', () => {
  assert.equal(parseWWWAuthenticate(null), null)
  assert.equal(parseWWWAuthenticate(undefined), null)
  assert.equal(parseWWWAuthenticate(''), null)
  assert.equal(parseWWWAuthenticate('   '), null)
  assert.equal(parseWWWAuthenticate(42), null)
  assert.equal(parseWWWAuthenticate(' , , '), null)
})

test('parseWWWAuthenticate: quoted and unquoted params, names lowercased', () => {
  const ch = parseWWWAuthenticate(
    'Bearer Realm="mcp", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", ' +
    'SCOPE="files:read files:write", error=insufficient_scope',
  )
  assert.equal(ch.scheme, 'Bearer')
  assert.deepEqual(ch.params, {
    realm: 'mcp',
    resource_metadata: 'https://mcp.example.com/.well-known/oauth-protected-resource',
    scope: 'files:read files:write',
    error: 'insufficient_scope',
  })
})

test('parseWWWAuthenticate: backslash escapes and commas inside quotes', () => {
  const ch = parseWWWAuthenticate(
    'Bearer error_description="say \\"hi\\", then \\\\ leave", realm="a,b"',
  )
  assert.equal(ch.params.error_description, 'say "hi", then \\ leave')
  assert.equal(ch.params.realm, 'a,b')
})

test('parseWWWAuthenticate: case-insensitive scheme is normalized to Bearer', () => {
  assert.equal(parseWWWAuthenticate('bearer realm="x"').scheme, 'Bearer')
  assert.equal(parseWWWAuthenticate('BEARER').scheme, 'Bearer')
  assert.deepEqual(parseWWWAuthenticate('BEARER').params, {})
})

test('parseWWWAuthenticate: multiple challenges — Bearer is picked, else the first', () => {
  const header = 'Basic realm="legacy, with comma", Bearer resource_metadata="https://a.example/prm", scope="x"'
  const ch = parseWWWAuthenticate(header)
  assert.equal(ch.scheme, 'Bearer')
  assert.deepEqual(ch.params, { resource_metadata: 'https://a.example/prm', scope: 'x' })

  const all = parseAuthChallenges(header)
  assert.equal(all.length, 2)
  assert.equal(all[0].scheme, 'Basic')
  assert.equal(all[0].params.realm, 'legacy, with comma')

  const noBearer = parseWWWAuthenticate('Digest realm="d", nonce="n", Basic realm="b"')
  assert.equal(noBearer.scheme, 'Digest')
  assert.deepEqual(noBearer.params, { realm: 'd', nonce: 'n' })
})

test('parseWWWAuthenticate: array of header values (multiple header lines)', () => {
  const ch = parseWWWAuthenticate(['Basic realm="b"', 'Bearer scope="s"'])
  assert.equal(ch.scheme, 'Bearer')
  assert.equal(ch.params.scope, 's')
})

test('parseWWWAuthenticate: extra whitespace, BWS around "=", tabs and line folds', () => {
  const ch = parseWWWAuthenticate('  Bearer   realm = "r" ,\t scope =  "a b"  ,  error=invalid_token  ')
  assert.deepEqual(ch.params, { realm: 'r', scope: 'a b', error: 'invalid_token' })
})

test('parseWWWAuthenticate: unquoted URL value (non-compliant but seen in the wild)', () => {
  const ch = parseWWWAuthenticate('Bearer resource_metadata=https://mcp.example.com/.well-known/oauth-protected-resource/mcp, scope=read')
  assert.equal(ch.params.resource_metadata, 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp')
  assert.equal(ch.params.scope, 'read')
})

test('parseWWWAuthenticate: token68 credentials are recognized and not mistaken for params', () => {
  const all = parseAuthChallenges('Negotiate YIIBhgYGKwYBBQUCoIIBejCCAXag==, Bearer realm="r"')
  assert.equal(all[0].scheme, 'Negotiate')
  assert.equal(all[0].token68, 'YIIBhgYGKwYBBQUCoIIBejCCAXag==')
  assert.deepEqual(all[0].params, {})
  assert.equal(all[1].scheme, 'Bearer')
  assert.equal(all[1].params.realm, 'r')
})

test('parseWWWAuthenticate: duplicate param keeps the first value; unterminated quote is tolerated', () => {
  assert.equal(parseWWWAuthenticate('Bearer scope="a", scope="b"').params.scope, 'a')
  assert.equal(parseWWWAuthenticate('Bearer realm="unterminated').params.realm, 'unterminated')
})
