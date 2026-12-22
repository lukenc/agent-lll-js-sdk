const objectToString = Object.prototype.toString

let textEncoder = null
let nodeWebCryptoPromise = null

/**
 * Serialize a value with JSON.stringify semantics and deterministic object-key
 * ordering. Arrays retain their original order. The input is never modified.
 *
 * As with JSON.stringify, unsupported values are omitted from objects, become
 * null in arrays, and produce undefined at the top level. Circular values and
 * BigInt values throw TypeError.
 *
 * @param {unknown} value
 * @returns {string|undefined}
 */
export function stableJsonStringify(value) {
  return serializeJsonValue({ '': value }, '', new Set())
}

/**
 * Return the lowercase hexadecimal SHA-256 digest of UTF-8 text or bytes.
 *
 * Browsers use global WebCrypto. Node.js uses the same global when available,
 * otherwise it dynamically imports the built-in `node:crypto` WebCrypto
 * implementation so this module has no static Node-only dependency.
 *
 * @param {string|ArrayBuffer|ArrayBufferView} input
 * @returns {Promise<string>}
 */
export async function sha256Hex(input) {
  const bytes = toBytes(input)
  const subtle = await getSubtleCrypto()
  const digest = await subtle.digest('SHA-256', bytes)
  return bytesToHex(new Uint8Array(digest))
}

/**
 * Stable-serialize a JSON value and return its lowercase SHA-256 digest.
 *
 * @param {unknown} value
 * @returns {Promise<string>}
 */
export async function stableJsonSha256(value) {
  const serialized = stableJsonStringify(value)
  if (serialized === undefined) {
    throw new TypeError('stableJsonSha256: value must have a JSON representation')
  }
  return sha256Hex(serialized)
}

function serializeJsonValue(holder, key, stack) {
  let value = holder[key]

  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    const toJSON = value.toJSON
    if (typeof toJSON === 'function') value = toJSON.call(value, key)
  }

  if (value !== null && typeof value === 'object') {
    const tag = objectToString.call(value)
    if (tag === '[object Number]' || tag === '[object String]' || tag === '[object Boolean]' || tag === '[object BigInt]') {
      value = value.valueOf()
    }
  }

  if (value === null) return 'null'

  switch (typeof value) {
    case 'string':
      return JSON.stringify(value)
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null'
    case 'boolean':
      return value ? 'true' : 'false'
    case 'bigint':
      throw new TypeError('Do not know how to serialize a BigInt')
    case 'object':
      return serializeJsonObject(value, stack)
    default:
      return undefined
  }
}

function serializeJsonObject(value, stack) {
  if (stack.has(value)) {
    throw new TypeError('Converting circular structure to JSON')
  }

  stack.add(value)
  try {
    if (Array.isArray(value)) {
      const parts = new Array(value.length)
      for (let i = 0; i < value.length; i++) {
        parts[i] = serializeJsonValue(value, String(i), stack) ?? 'null'
      }
      return `[${parts.join(',')}]`
    }

    const parts = []
    const keys = Object.keys(value).sort()
    for (const key of keys) {
      const serialized = serializeJsonValue(value, key, stack)
      if (serialized !== undefined) {
        parts.push(`${JSON.stringify(key)}:${serialized}`)
      }
    }
    return `{${parts.join(',')}}`
  } finally {
    stack.delete(value)
  }
}

function toBytes(input) {
  if (typeof input === 'string') {
    if (textEncoder === null) textEncoder = new TextEncoder()
    return textEncoder.encode(input)
  }
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  }
  throw new TypeError('sha256Hex: input must be a string, ArrayBuffer, or ArrayBufferView')
}

async function getSubtleCrypto() {
  const globalCrypto = globalThis.crypto
  if (globalCrypto?.subtle && typeof globalCrypto.subtle.digest === 'function') {
    return globalCrypto.subtle
  }

  if (nodeWebCryptoPromise === null) {
    nodeWebCryptoPromise = import('node:crypto')
      .then((module) => module.webcrypto ?? null)
      .catch(() => null)
  }

  const nodeWebCrypto = await nodeWebCryptoPromise
  if (!nodeWebCrypto?.subtle || typeof nodeWebCrypto.subtle.digest !== 'function') {
    throw new Error('WebCrypto SHA-256 is not available in this runtime')
  }
  return nodeWebCrypto.subtle
}

function bytesToHex(bytes) {
  let result = ''
  for (const byte of bytes) result += byte.toString(16).padStart(2, '0')
  return result
}
