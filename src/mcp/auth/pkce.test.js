import { test } from 'node:test'
import assert from 'node:assert/strict'

import { base64UrlEncode, computeCodeChallenge, generatePkce, randomToken } from './pkce.js'

const UNRESERVED = /^[A-Za-z0-9\-._~]+$/

test('computeCodeChallenge matches the RFC 7636 Appendix B test vector', async () => {
  assert.equal(
    await computeCodeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
    'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  )
})

test('generatePkce: 64-char verifier from the unreserved set, S256 challenge without padding', async () => {
  const seen = new Set()
  for (let i = 0; i < 20; i++) {
    const { verifier, challenge, method } = await generatePkce()
    assert.equal(method, 'S256')
    assert.equal(verifier.length, 64)
    assert.match(verifier, UNRESERVED)
    assert.equal(challenge, await computeCodeChallenge(verifier))
    assert.match(challenge, /^[A-Za-z0-9\-_]{43}$/)
    seen.add(verifier)
  }
  assert.equal(seen.size, 20, 'verifiers must not repeat')
})

test('randomToken: base64url of the requested byte count', async () => {
  const t = await randomToken()
  assert.equal(t.length, 43) // 32 字节 → 43 个 base64url 字符
  assert.match(t, /^[A-Za-z0-9\-_]+$/)
  assert.equal((await randomToken(16)).length, 22)
  assert.notEqual(await randomToken(), await randomToken())
  await assert.rejects(randomToken(0), RangeError)
  await assert.rejects(randomToken(1.5), RangeError)
})

test('base64UrlEncode: no padding, url-safe alphabet', () => {
  assert.equal(base64UrlEncode(new Uint8Array([0xfb, 0xff])), '-_8')
  assert.equal(base64UrlEncode(new Uint8Array([])), '')
})
