import test from 'node:test'
import assert from 'node:assert/strict'

import {
  sha256Hex,
  stableJsonSha256,
  stableJsonStringify,
} from './stable-json.js'

test('stableJsonStringify sorts object keys recursively and preserves array order', () => {
  const value = {
    z: { 2: 'two', 10: 'ten', a: true },
    a: [{ y: 2, x: 1 }, 'last', 'first'],
  }
  const snapshot = structuredClone(value)

  assert.equal(
    stableJsonStringify(value),
    '{"a":[{"x":1,"y":2},"last","first"],"z":{"10":"ten","2":"two","a":true}}',
  )
  assert.deepEqual(value, snapshot)
})

test('stableJsonStringify follows JSON value semantics', () => {
  const value = {
    finite: 1.25,
    ignored: undefined,
    nested: [undefined, Number.NaN, Infinity, -Infinity, null, false],
    date: new Date('2020-01-02T03:04:05.000Z'),
  }
  const serialized = stableJsonStringify(value)

  assert.deepEqual(JSON.parse(serialized), JSON.parse(JSON.stringify(value)))
  assert.equal(stableJsonStringify(undefined), undefined)
  assert.throws(() => stableJsonStringify(1n), TypeError)

  const circular = {}
  circular.self = circular
  assert.throws(() => stableJsonStringify(circular), TypeError)
})

test('sha256Hex hashes UTF-8 text and byte views using cross-runtime WebCrypto', async () => {
  const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'

  assert.equal(await sha256Hex('abc'), expected)
  assert.equal(await sha256Hex(new TextEncoder().encode('abc')), expected)
  await assert.rejects(() => sha256Hex({}), TypeError)
})

test('sha256Hex dynamically loads Node WebCrypto when no global is available', async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  if (descriptor && !descriptor.configurable) {
    t.skip('globalThis.crypto is not configurable in this Node runtime')
    return
  }

  try {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: undefined,
    })
    assert.equal(
      await sha256Hex('abc'),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor)
    else delete globalThis.crypto
  }
})

test('stableJsonSha256 is independent of object insertion order', async () => {
  const first = { beta: [3, 2, 1], alpha: { y: false, x: null } }
  const second = { alpha: { x: null, y: false }, beta: [3, 2, 1] }

  assert.equal(await stableJsonSha256(first), await stableJsonSha256(second))
  await assert.rejects(() => stableJsonSha256(undefined), TypeError)
})
