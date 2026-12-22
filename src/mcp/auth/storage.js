/**
 * MCP 凭据存储 —— 公开契约 + 各环境适配器。
 *
 * 契约只有三个必需方法(同步或异步皆可):
 *
 *   get(key)            → 存的 JSON 值;没有则返回 null 或 undefined
 *   set(key, value)     → 持久化 JSON 值;`value === undefined` 表示删除
 *   delete(key)         → 删除,重复删是 no-op
 *
 * 可选方法 `keys(prefix)` 返回该前缀下的键名数组 —— 有它,`MCPManager.pruneCredentials()`
 * 才能清掉"配置里已经没有、但存储里还留着"的孤儿凭据。
 *
 * 实现方的两条硬要求(不满足不会立刻报错,只会在运行期出怪现象):
 *   1. **值必须隔离**:`get` 返回的对象不能是存储里的同一引用,否则调用方改一下
 *      就污染了存储;`set` 之后调用方再改入参也不能影响已存内容。
 *   2. **键是字符串,值是 JSON 可序列化对象**。凭据里只有 token / client 注册信息 /
 *      PKCE 临时值,没有二进制。
 *
 * 键的命名空间由 `MCPManager` 统一给出:`mcp:<server 名>:<url>:<记录名>`,
 * `<记录名>` 见 `MCP_AUTH_STORAGE_KEYS`。实现方不需要理解键的结构,只负责存取。
 *
 * 自带适配器:
 *   - `createMemoryAuthStorage()`            内存(测试 / 临时会话)
 *   - `createLocalStorageAuthStorage()`     浏览器 localStorage
 *   - `createIndexedDBAuthStorage()`        浏览器 IndexedDB(异步)
 *   - `createIpcAuthStorage()`              Electron 渲染进程 → 主进程(宿主提供 invoke)
 *   - `createFileAuthStorage()`             Node/CLI 明文 JSON(0600)
 *   - `createSafeStorageAuthStorage()`      Electron 主进程(safeStorage 加密落盘)
 *
 * 自定义实现写完后跑一遍 `runMCPAuthStorageConformance(createStorage)` 自证。
 */

/** 凭据存储里的记录名(与 `createOAuthProvider` 的读写一一对应)。 */
export const MCP_AUTH_STORAGE_KEYS = Object.freeze(['client', 'tokens', 'verifier', 'state', 'discovery'])

/** `MCPManager` 给每个服务端的键前缀;孤儿清理按 `mcp:<name>:` 匹配。 */
export const MCP_AUTH_KEY_PREFIX = 'mcp:'

/**
 * 校验一个对象满足存储契约。只做形状检查,不碰数据。
 * @param {object} storage
 * @param {string} [label]
 * @returns {object} 同一个对象
 */
export function assertMCPAuthStorage(storage, label = 'MCP auth storage') {
  const ok = storage
    && typeof storage === 'object'
    && typeof storage.get === 'function'
    && typeof storage.set === 'function'
    && typeof storage.delete === 'function'
  if (!ok) {
    throw new TypeError(`${label} must implement get(key), set(key, value) and delete(key)`)
  }
  return storage
}

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const absent = (value) => value === null || value === undefined

// ---------------------------------------------------------------------------
// 内存
// ---------------------------------------------------------------------------

/**
 * 内存存储。行为与真正的序列化存储一致(值经 JSON 深拷贝),不会出现
 * "只在内存里能跑"的差异。
 *
 * @returns {{ get(key: string): any, set(key: string, value: any): void, delete(key: string): void, keys(prefix?: string): string[] }}
 */
export function createMemoryAuthStorage() {
  const map = new Map()
  return {
    get(key) {
      const raw = map.get(key)
      return raw === undefined ? undefined : JSON.parse(raw)
    },
    set(key, value) {
      if (value === undefined) map.delete(key)
      else map.set(key, JSON.stringify(value))
    },
    delete(key) {
      map.delete(key)
    },
    keys(prefix = '') {
      return [...map.keys()].filter((k) => k.startsWith(prefix))
    },
  }
}

// ---------------------------------------------------------------------------
// Web 存储
// ---------------------------------------------------------------------------

/**
 * localStorage / sessionStorage 适配器。
 *
 * 注意同源多标签页共享同一份 localStorage:轮换型 refresh_token 在多个标签页
 * 同时刷新时会互相作废。需要多标签页时,用 `createIpcAuthStorage` 把读写收拢到
 * 一个主进程/服务进程,或给每个标签页用不同的 `prefix`。
 *
 * @param {{ storage?: Storage, prefix?: string }} [options]
 */
export function createLocalStorageAuthStorage({ storage = globalThis.localStorage, prefix = 'lll:mcp-auth:' } = {}) {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function' || typeof storage.removeItem !== 'function') {
    throw new TypeError('createLocalStorageAuthStorage: storage must implement getItem(key), setItem(key, value) and removeItem(key)')
  }
  const full = (key) => `${prefix}${key}`
  return {
    get(key) {
      const raw = storage.getItem(full(key))
      return raw === null ? null : JSON.parse(raw)
    },
    set(key, value) {
      if (value === undefined) storage.removeItem(full(key))
      else storage.setItem(full(key), JSON.stringify(value))
    },
    delete(key) {
      storage.removeItem(full(key))
    },
    keys(keyPrefix = '') {
      const wanted = `${prefix}${keyPrefix}`
      const out = []
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i)
        if (typeof key === 'string' && key.startsWith(wanted)) out.push(key.slice(prefix.length))
      }
      return out
    },
  }
}

/**
 * IndexedDB 适配器(异步)。适合 localStorage 配额紧张、或想避开同源字符串存储的场景。
 *
 * `indexedDB` 可注入,便于在非浏览器环境测试;存储里放的是 JSON 字符串,
 * 因此读出来的对象天然与存储隔离。
 *
 * @param {{ dbName?: string, storeName?: string, prefix?: string, indexedDB?: IDBFactory }} [options]
 */
export function createIndexedDBAuthStorage({
  dbName = 'lll-agent-mcp-auth',
  storeName = 'auth',
  prefix = '',
  indexedDB = globalThis.indexedDB,
} = {}) {
  if (!indexedDB || typeof indexedDB.open !== 'function') {
    throw new TypeError('createIndexedDBAuthStorage: indexedDB is not available (inject one or run in a browser)')
  }
  let dbPromise = null
  const full = (key) => `${prefix}${key}`

  function openDB() {
    if (dbPromise) return dbPromise
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName)
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error ?? new Error('failed to open IndexedDB'))
    })
    return dbPromise
  }

  /**
   * 跑一次事务。读操作用请求的 onsuccess 取结果;写操作再等事务 oncomplete,
   * 保证 `set` / `delete` 返回时已经落库。
   */
  async function run(mode, fn) {
    const db = await openDB()
    const tx = db.transaction(storeName, mode)
    const request = fn(tx.objectStore(storeName))
    const result = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
    })
    if (mode === 'readwrite') {
      await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
      })
    }
    return result
  }

  return {
    async get(key) {
      const raw = await run('readonly', (store) => store.get(full(key)))
      return raw === undefined ? null : JSON.parse(raw)
    },
    async set(key, value) {
      if (value === undefined) {
        await run('readwrite', (store) => store.delete(full(key)))
        return
      }
      await run('readwrite', (store) => store.put(JSON.stringify(value), full(key)))
    },
    async delete(key) {
      await run('readwrite', (store) => store.delete(full(key)))
    },
    async keys(keyPrefix = '') {
      const all = await run('readonly', (store) => store.getAllKeys())
      const wanted = `${prefix}${keyPrefix}`
      return (all ?? [])
        .filter((k) => typeof k === 'string' && k.startsWith(wanted))
        .map((k) => k.slice(prefix.length))
    },
  }
}

// ---------------------------------------------------------------------------
// Electron
// ---------------------------------------------------------------------------

/**
 * Electron 渲染进程适配器:每次读写都经宿主的 `invoke` 转到主进程。
 *
 * 主进程侧(示例,凭据只在主进程解密):
 *
 * ```js
 * ipcMain.handle('mcp-auth', async (_event, message) => {
 *   const store = createSafeStorageAuthStorage({ filePath, safeStorage })
 *   if (message.op === 'get') return (await store.get(message.key)) ?? null
 *   if (message.op === 'set') return store.set(message.key, message.value)
 *   if (message.op === 'delete') return store.delete(message.key)
 *   if (message.op === 'keys') return store.keys(message.prefix)
 *   throw new Error(`unknown op: ${message.op}`)
 * })
 * ```
 *
 * 渲染进程不要直接用 `safeStorage`(它只在主进程可用),也不要把凭据写进
 * 渲染进程的 localStorage —— 那等于明文落盘。
 *
 * @param {{ invoke: (channel: string, message: object) => Promise<any>, channel?: string }} options
 */
export function createIpcAuthStorage({ invoke, channel = 'mcp-auth' } = {}) {
  if (typeof invoke !== 'function') {
    throw new TypeError('createIpcAuthStorage: invoke must be a function (e.g. ipcRenderer.invoke.bind(ipcRenderer))')
  }
  const call = (message) => invoke(channel, message)
  return {
    async get(key) {
      const value = await call({ op: 'get', key })
      return absent(value) ? null : clone(value)
    },
    async set(key, value) {
      // 边界上再深拷贝一次:宿主可能把读写实现成同进程直通,不拷贝就会让调用方
      // 改入参污染存储(契约要求实现方隔离,适配器自己兜住,不依赖宿主)。
      await call({ op: 'set', key, value: clone(value) })
    },
    async delete(key) {
      await call({ op: 'delete', key })
    },
    async keys(prefix = '') {
      const keys = await call({ op: 'keys', prefix })
      return Array.isArray(keys) ? keys : []
    },
  }
}

// ---------------------------------------------------------------------------
// Node / Electron 主进程:文件
// ---------------------------------------------------------------------------

/**
 * 文件型存储:一个 JSON 文件,权限 0600,写入串行化 + 临时文件原子替换。
 * 进程重启后免重新授权。值里有 refresh token,路径请放在用户目录下。
 *
 * @param {string} filePath
 */
export function createFileAuthStorage(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError('createFileAuthStorage: filePath must be a non-empty string')
  }
  return createJsonFileStorage(filePath, {
    encode: (value) => value,
    decode: (value) => value,
  })
}

/**
 * Electron 主进程存储:值用 `safeStorage` 加密后再落盘(文件里只有 base64 密文)。
 * 系统没有可用钥匙串时直接抛错 —— 宁可不存,也不明文落盘。
 *
 * @param {{ filePath: string, safeStorage: object }} options
 */
export function createSafeStorageAuthStorage({ filePath, safeStorage } = {}) {
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function'
    || typeof safeStorage.encryptString !== 'function' || typeof safeStorage.decryptString !== 'function') {
    throw new TypeError('createSafeStorageAuthStorage: safeStorage must implement isEncryptionAvailable(), encryptString() and decryptString()')
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('createSafeStorageAuthStorage: OS encryption is not available; refusing to store credentials in plaintext')
  }
  return createJsonFileStorage(filePath, {
    encode: (value) => safeStorage.encryptString(JSON.stringify(value)).toString('base64'),
    decode: (value) => JSON.parse(safeStorage.decryptString(Buffer.from(value, 'base64'))),
  })
}

/** 两种文件存储共用的读写骨架。`encode` / `decode` 负责单条记录的加解密。 */
function createJsonFileStorage(filePath, { encode, decode }) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError('file storage: filePath must be a non-empty string')
  }
  let chain = Promise.resolve()
  const serialize = (fn) => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }
  async function load() {
    const fs = await import('node:fs/promises')
    try {
      return JSON.parse(await fs.readFile(filePath, 'utf8'))
    } catch (err) {
      if (err?.code === 'ENOENT') return {}
      throw err
    }
  }
  async function save(data) {
    const fs = await import('node:fs/promises')
    const { dirname } = await import('node:path')
    await fs.mkdir(dirname(filePath), { recursive: true })
    const tmp = `${filePath}.${process.pid}.tmp`
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    await fs.rename(tmp, filePath)
  }
  return {
    get: (key) => serialize(async () => {
      const data = await load()
      return data[key] === undefined ? null : decode(data[key])
    }),
    set: (key, value) => serialize(async () => {
      const data = await load()
      if (value === undefined) delete data[key]
      else data[key] = encode(value)
      await save(data)
    }),
    delete: (key) => serialize(async () => {
      const data = await load()
      delete data[key]
      await save(data)
    }),
    keys: (prefix = '') => serialize(async () => {
      const data = await load()
      return Object.keys(data).filter((k) => k.startsWith(prefix))
    }),
  }
}

// ---------------------------------------------------------------------------
// 自证
// ---------------------------------------------------------------------------

/**
 * 跑一遍契约测试,给自定义实现用:
 *
 * ```js
 * const { ok, failures } = await runMCPAuthStorageConformance(() => myStorage())
 * if (!ok) throw new Error(failures.join('\n'))
 * ```
 *
 * @param {() => object} createStorage 返回一个新存储实例的工厂
 * @param {{ label?: string }} [options]
 * @returns {Promise<{ ok: boolean, failures: string[] }>}
 */
export async function runMCPAuthStorageConformance(createStorage, { label = 'storage' } = {}) {
  if (typeof createStorage !== 'function') {
    throw new TypeError('runMCPAuthStorageConformance: createStorage must be a function')
  }
  const failures = []
  const check = async (name, fn) => {
    try {
      await fn()
    } catch (err) {
      failures.push(`${name}: ${err?.message ?? String(err)}`)
    }
  }
  const assert = (ok, message) => { if (!ok) throw new Error(message) }
  const storage = createStorage()
  assertMCPAuthStorage(storage, `${label}: `)
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const key = `conformance:${suffix}`

  await check('missing key', async () => {
    const value = await storage.get(`${key}:missing`)
    assert(absent(value), 'get() on a missing key must return null or undefined')
  })

  let roundTripped = false
  await check('round-trip', async () => {
    await storage.set(key, { a: 1, nested: { b: 'x' } })
    const value = await storage.get(key)
    assert(value && value.a === 1 && value.nested?.b === 'x', 'value was not stored (set then get did not round-trip)')
    roundTripped = true
  })

  await check('isolation', async () => {
    assert(roundTripped, 'skipped because round-trip failed')
    const read = await storage.get(key)
    read.a = 2
    read.nested.b = 'mutated'
    const again = await storage.get(key)
    assert(again.a === 1 && again.nested?.b === 'x', 'values are not isolated: mutating a get() result mutated the stored value')
  })

  await check('undefined deletes', async () => {
    await storage.set(key, undefined)
    assert(absent(await storage.get(key)), 'set(key, undefined) must delete the key')
  })

  await check('delete is idempotent', async () => {
    await storage.delete(`${key}:never-existed`)
    await storage.delete(`${key}:never-existed`)
  })

  if (typeof storage.keys === 'function') {
    await check('keys(prefix)', async () => {
      await storage.set(`${key}:a`, { v: 1 })
      await storage.set(`other:${suffix}:b`, { v: 2 })
      const keys = await storage.keys(key)
      assert(Array.isArray(keys), 'keys() must return an array')
      assert(keys.includes(`${key}:a`), 'keys(prefix) must include a key that was just set')
      assert(!keys.includes(`other:${suffix}:b`), 'keys(prefix) must not include keys outside the prefix')
      await storage.delete(`${key}:a`)
      await storage.delete(`other:${suffix}:b`)
    })
  }

  return { ok: failures.length === 0, failures }
}
