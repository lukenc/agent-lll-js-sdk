// MCP 凭据存储契约 + 各环境适配器。
//
// 契约只有三个必需方法(get / set / delete),外加可选的 keys(prefix)。
// 这里逐条钉住语义:缺省返回 null/undefined、值必须隔离、set(undefined) 删键、
// 异步实现同样成立 —— 宿主照着自己实现一套,跑 runMCPAuthStorageConformance 就能自证。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MCP_AUTH_STORAGE_KEYS,
  MCP_AUTH_KEY_PREFIX,
  assertMCPAuthStorage,
  createMemoryAuthStorage,
  createLocalStorageAuthStorage,
  createIndexedDBAuthStorage,
  createIpcAuthStorage,
  createFileAuthStorage,
  createSafeStorageAuthStorage,
  runMCPAuthStorageConformance,
} from './storage.js'

// ---------------------------------------------------------------------------
// 测试替身:Web Storage 与 IndexedDB 的最小实现
// ---------------------------------------------------------------------------

function fakeWebStorage() {
  const map = new Map()
  return {
    get length() { return map.size },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
  }
}

/**
 * 只覆盖适配器用到的子集:open → onupgradeneeded / onsuccess,
 * transaction → objectStore → get / put / delete / getAllKeys,事务 oncomplete。
 * 回调全部异步触发,逼适配器真的等结果,而不是同步读写。
 */
function fakeIndexedDB() {
  const databases = new Map()
  return {
    open(name) {
      const request = {}
      setTimeout(() => {
        let db = databases.get(name)
        const created = !db
        if (!db) {
          db = { stores: new Map() }
          databases.set(name, db)
        }
        request.result = {
          objectStoreNames: { contains: (n) => db.stores.has(n) },
          createObjectStore(n) {
            db.stores.set(n, new Map())
            return { createIndex() {} }
          },
          transaction(storeName) {
            const map = db.stores.get(storeName)
            const tx = { oncomplete: null, onerror: null, onabort: null }
            const later = (fn) => setTimeout(fn, 0)
            const store = {
              get(key) { const r = {}; later(() => { r.result = map.has(key) ? map.get(key) : undefined; r.onsuccess?.() }); return r },
              put(value, key) { map.set(key, value); const r = {}; later(() => r.onsuccess?.()); return r },
              delete(key) { map.delete(key); const r = {}; later(() => r.onsuccess?.()); return r },
              getAllKeys() { const r = {}; later(() => { r.result = [...map.keys()]; r.onsuccess?.() }); return r },
            }
            tx.objectStore = () => store
            setTimeout(() => tx.oncomplete?.(), 5)
            return tx
          },
        }
        if (created) request.onupgradeneeded?.()
        request.onsuccess?.()
      }, 0)
      return request
    },
  }
}

const missing = (value) => value === null || value === undefined

// ---------------------------------------------------------------------------
// 契约
// ---------------------------------------------------------------------------

test('MCP_AUTH_STORAGE_KEYS names the five records and is frozen', () => {
  assert.deepEqual([...MCP_AUTH_STORAGE_KEYS], ['client', 'tokens', 'verifier', 'state', 'discovery'])
  assert.ok(Object.isFrozen(MCP_AUTH_STORAGE_KEYS))
  assert.equal(MCP_AUTH_KEY_PREFIX, 'mcp:')
})

test('assertMCPAuthStorage accepts sync and async storages, rejects incomplete ones', () => {
  assert.doesNotThrow(() => assertMCPAuthStorage(createMemoryAuthStorage()))
  assert.doesNotThrow(() => assertMCPAuthStorage({
    get: async () => null,
    set: async () => {},
    delete: async () => {},
  }))
  for (const bad of [null, {}, { get: () => {} }, { get: () => {}, set: () => {} }, { set: () => {}, delete: () => {} }]) {
    assert.throws(
      () => assertMCPAuthStorage(bad),
      (err) => err instanceof TypeError && /get\(key\)/.test(err.message) && /set\(key, value\)/.test(err.message) && /delete\(key\)/.test(err.message),
      `should reject ${JSON.stringify(bad)}`,
    )
  }
})

// ---------------------------------------------------------------------------
// 适配器
// ---------------------------------------------------------------------------

test('memory storage round-trips, deletes on undefined and isolates values', () => {
  const storage = createMemoryAuthStorage()
  const tokens = { access_token: 'a', expires_in: 60 }
  storage.set('k', tokens)
  tokens.access_token = 'mutated-after-set'
  assert.deepEqual(storage.get('k'), { access_token: 'a', expires_in: 60 })

  const read = storage.get('k')
  read.access_token = 'mutated-after-get'
  assert.equal(storage.get('k').access_token, 'a', 'a returned value must not alias the stored one')

  storage.set('k', undefined)
  assert.ok(missing(storage.get('k')), 'setting undefined deletes')
  assert.deepEqual(storage.keys(''), [])
  storage.delete('never-existed')
})

test('localStorage adapter namespaces keys, serialises values and enumerates by prefix', () => {
  const backing = fakeWebStorage()
  const storage = createLocalStorageAuthStorage({ storage: backing, prefix: 'app:' })

  storage.set('a:tokens', { t: 1 })
  assert.equal(backing.getItem('app:a:tokens'), '{"t":1}')
  assert.deepEqual(storage.get('a:tokens'), { t: 1 })
  assert.deepEqual(storage.keys('a:'), ['a:tokens'])

  const read = storage.get('a:tokens')
  read.t = 2
  assert.equal(storage.get('a:tokens').t, 1, 'deserialised values are copies')

  storage.delete('a:tokens')
  assert.ok(missing(storage.get('a:tokens')))
  storage.set('b:client', { id: 'x' })
  storage.set('b:client', undefined)
  assert.deepEqual(storage.keys('b:'), [])
  assert.deepEqual(storage.keys('a:'), [], 'other namespaces untouched')
})

test('localStorage adapter refuses to be created without a usable storage', () => {
  assert.throws(() => createLocalStorageAuthStorage({ storage: null }), TypeError)
  assert.throws(() => createLocalStorageAuthStorage({ storage: {} }), TypeError)
})

test('IPC adapter forwards the four operations to the host bridge', async () => {
  const calls = []
  const data = new Map()
  const invoke = async (channel, message) => {
    calls.push([channel, message.op])
    switch (message.op) {
      case 'get': return data.has(message.key) ? data.get(message.key) : null
      case 'set':
        if (message.value === undefined) data.delete(message.key)
        else data.set(message.key, message.value)
        return null
      case 'delete': data.delete(message.key); return null
      case 'keys': return [...data.keys()].filter((k) => k.startsWith(message.prefix ?? ''))
      default: throw new Error(`unexpected op ${message.op}`)
    }
  }
  const storage = createIpcAuthStorage({ invoke, channel: 'auth' })

  await storage.set('k', { a: 1 })
  assert.deepEqual(await storage.get('k'), { a: 1 })
  assert.deepEqual(await storage.keys('k'), ['k'])
  await storage.delete('k')
  assert.ok(missing(await storage.get('k')))
  assert.deepEqual(calls, [['auth', 'set'], ['auth', 'get'], ['auth', 'keys'], ['auth', 'delete'], ['auth', 'get']])
  assert.throws(() => createIpcAuthStorage({}), TypeError)
})

test('IndexedDB adapter round-trips, deletes and enumerates keys', async () => {
  const storage = createIndexedDBAuthStorage({ indexedDB: fakeIndexedDB(), dbName: 'test-db' })
  await storage.set('a:tokens', { t: 1 })
  await storage.set('b:client', { id: 'c' })
  assert.deepEqual(await storage.get('a:tokens'), { t: 1 })
  assert.deepEqual((await storage.keys('a:')).sort(), ['a:tokens'])

  const read = await storage.get('a:tokens')
  read.t = 2
  assert.equal((await storage.get('a:tokens')).t, 1, 'deserialised values are copies')

  await storage.delete('a:tokens')
  assert.ok(missing(await storage.get('a:tokens')))
  await storage.set('b:client', undefined)
  assert.deepEqual(await storage.keys('b:'), [])
})

test('file storage round-trips, writes 0600 and enumerates keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lll-auth-'))
  try {
    const file = join(dir, 'auth.json')
    const storage = createFileAuthStorage(file)
    await storage.set('a:tokens', { t: 1 })
    assert.deepEqual(await storage.get('a:tokens'), { t: 1 })
    assert.deepEqual(await storage.keys('a:'), ['a:tokens'])
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    await storage.delete('a:tokens')
    assert.ok(missing(await storage.get('a:tokens')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('safeStorage adapter encrypts at rest and survives a new instance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lll-auth-'))
  try {
    const file = join(dir, 'auth.json')
    const fakeSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from([...Buffer.from(s)].reverse()),
      decryptString: (b) => Buffer.from([...b].reverse()).toString('utf8'),
    }
    const a = createSafeStorageAuthStorage({ filePath: file, safeStorage: fakeSafeStorage })
    await a.set('k', { token: 'secret-value' })
    const raw = await readFile(file, 'utf8')
    assert.ok(!raw.includes('secret-value'), 'the plaintext token never reaches disk')

    const b = createSafeStorageAuthStorage({ filePath: file, safeStorage: fakeSafeStorage })
    assert.deepEqual(await b.get('k'), { token: 'secret-value' })
    assert.deepEqual(await b.keys(''), ['k'])
    await b.delete('k')
    assert.deepEqual(await a.keys(''), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  const unavailable = { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => '' }
  assert.throws(
    () => createSafeStorageAuthStorage({ filePath: '/tmp/never.json', safeStorage: unavailable }),
    /encryption is not available/i,
  )
})

// ---------------------------------------------------------------------------
// 自证工具
// ---------------------------------------------------------------------------

test('conformance runner passes the built-in adapters', async () => {
  const factories = [
    ['memory', () => createMemoryAuthStorage()],
    ['localStorage', () => createLocalStorageAuthStorage({ storage: fakeWebStorage() })],
    ['indexedDB', () => createIndexedDBAuthStorage({ indexedDB: fakeIndexedDB() })],
    ['ipc', () => {
      const data = new Map()
      return createIpcAuthStorage({
        invoke: async (_channel, m) => {
          if (m.op === 'get') return data.has(m.key) ? data.get(m.key) : null
          if (m.op === 'set') { m.value === undefined ? data.delete(m.key) : data.set(m.key, m.value); return null }
          if (m.op === 'delete') { data.delete(m.key); return null }
          return [...data.keys()].filter((k) => k.startsWith(m.prefix ?? ''))
        },
      })
    }],
  ]
  for (const [label, make] of factories) {
    const result = await runMCPAuthStorageConformance(make)
    assert.equal(result.ok, true, `${label}: ${result.failures.join('; ')}`)
    assert.deepEqual(result.failures, [], label)
  }
})

test('conformance runner reports a storage that never persists', async () => {
  const result = await runMCPAuthStorageConformance(() => ({
    get: () => null,
    set: () => {},
    delete: () => {},
  }))
  assert.equal(result.ok, false)
  assert.ok(result.failures.some((f) => /round-?trip|stored/i.test(f)), result.failures.join('; '))
})

test('conformance runner reports a storage that leaks references', async () => {
  const data = new Map()
  const leaky = {
    get: (k) => data.get(k),
    set: (k, v) => { data.set(k, v) },
    delete: (k) => { data.delete(k) },
  }
  const result = await runMCPAuthStorageConformance(() => leaky)
  assert.equal(result.ok, false)
  assert.ok(result.failures.some((f) => /isolat|mutat|copy/i.test(f)), result.failures.join('; '))
})
