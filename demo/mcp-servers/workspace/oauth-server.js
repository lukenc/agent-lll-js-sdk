/**
 * 本地演示用的 OAuth 2.1 授权服务器 + 受保护资源辅助模块(零依赖,Node 18+)。
 *
 * 保护一个 Streamable-HTTP MCP 端点,按 MCP 授权规范(2025-11-25)提供:
 *   - RFC 9728 受保护资源元数据(路径插入形式与根路径形式)
 *   - RFC 8414 授权服务器元数据 —— issuer 带路径,只在路径插入形式下提供
 *   - 客户端接入:RFC 7591 动态注册、Client ID Metadata Document(URL 形式的 client_id)、预置的机器客户端
 *   - 授权码 + PKCE(只收 S256)、refresh_token 轮换与重放检测、client_credentials
 *   - RFC 8707 resource 参数:令牌绑定到资源,资源侧校验受众
 *
 * 状态全在内存;令牌、授权码、客户端密钥只存 SHA-256 摘要,日志只记 client_id 与结果。
 * 调用方须在读取请求体之前把请求交给 handle()。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const CODE_TTL_MS = 60_000
const REQUEST_TTL_MS = 10 * 60_000 // 授权页停留上限
const GRACE_MS = 10 * 60_000 // 过期条目多留一会儿，便于报"已过期"、做授权码重放检测
const SWEEP_INTERVAL_MS = 30_000
const CIMD_TIMEOUT_MS = 5_000
const CIMD_DEFAULT_TTL_MS = 5 * 60_000
const CIMD_MAX_TTL_MS = 24 * 3600_000
const CIMD_MAX_BYTES = 16 * 1024
const MAX_BODY_BYTES = 64 * 1024

const GRANT_TYPES = ['authorization_code', 'refresh_token', 'client_credentials']
const AUTH_METHODS = ['none', 'client_secret_basic', 'client_secret_post']
const RESOURCE_NAME = '团队知识库 MCP'
const SCOPE_LABELS = {
  'notes:read': '查看知识库中的笔记',
  'notes:write': '创建、修改和删除知识库中的笔记',
}
const SCOPE_TOKEN_RE = /^[\x21\x23-\x5B\x5D-\x7E]+$/ // RFC 6749 §3.3
const PKCE_RE = /^[A-Za-z0-9\-._~]{43,128}$/ // RFC 7636 §4.1
const BEARER_RE = /^Bearer +([A-Za-z0-9\-._~+/]+=*) *$/i // RFC 6750 §2.1
const URL_METADATA_FIELDS = ['client_uri', 'logo_uri', 'tos_uri', 'policy_uri']
const STRING_METADATA_FIELDS = ['software_id', 'software_version']

class OAuthError extends Error {
  constructor(status, code, description, headers) {
    super(description)
    this.status = status
    this.code = code
    this.description = description
    this.headers = headers
  }
}

const sha256 = (s) => createHash('sha256').update(s).digest('base64url')
const randomId = (bytes = 32) => randomBytes(bytes).toString('base64url')

/** 摘要比较,恒定时间 */
function digestEquals(digest, value) {
  const a = Buffer.from(digest)
  const b = Buffer.from(sha256(value))
  return a.length === b.length && timingSafeEqual(a, b)
}

const isLoopbackHost = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]'

function isLoopbackOrigin(origin) {
  if (typeof origin !== 'string' || !origin) return false
  try {
    const u = new URL(origin)
    return (u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(u.hostname)
  } catch { return false }
}

/** 字面量形式的内网/回环地址(CIMD 抓取前的 SSRF 粗筛;不做 DNS 解析) */
function isPrivateHost(hostname) {
  if (isLoopbackHost(hostname) || hostname.endsWith('.localhost')) return true
  const v4 = hostname.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  if (v4) {
    const a = Number(v4[1]); const b = Number(v4[2])
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
  }
  if (hostname.startsWith('[')) {
    const h = hostname.slice(1, -1).toLowerCase()
    return h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:')
  }
  return false
}

/** 资源标识的规范形式:scheme/host 小写、去默认端口、根路径不带斜杠;非法(含片段、用户信息)返回 null */
function canonicalUri(value) {
  if (typeof value !== 'string' || !value || value.includes('#')) return null
  let u
  try { u = new URL(value) } catch { return null }
  if (u.username || u.password) return null
  return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}${u.search}`
}

function isValidRedirectUri(value) {
  if (typeof value !== 'string' || !value || value.includes('#')) return false
  let u
  try { u = new URL(value) } catch { return false }
  if (['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:'].includes(u.protocol)) return false
  if (u.username || u.password) return false
  // 规范要求回调地址是 https 或本机;自定义 scheme(原生应用)放行
  return u.protocol !== 'http:' || isLoopbackHost(u.hostname)
}

/** 回调地址比对:逐字相等;本机 http 回调按 RFC 8252 §7.3 允许端口不同 */
function redirectMatches(registered, requested) {
  if (registered === requested) return true
  let a, b
  try { a = new URL(registered); b = new URL(requested) } catch { return false }
  if (a.protocol !== 'http:' || b.protocol !== 'http:' || !isLoopbackHost(a.hostname)) return false
  return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search
    && !b.username && !b.password && !requested.includes('#')
}

function isUsableUrl(value) {
  if (typeof value !== 'string') return false
  try { const u = new URL(value); return u.protocol === 'https:' || u.protocol === 'http:' } catch { return false }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** error_description 只允许 RFC 6749 §5.2 规定的 ASCII 子集 */
const asciiDescription = (s) => String(s).replace(/[^\x20\x21\x23-\x5B\x5D-\x7E]/g, '?')

/** 表单/查询参数 → 对象;顺带报告重复出现的参数名 */
function collectParams(searchParams) {
  const params = Object.create(null)
  const dup = []
  for (const [k, v] of searchParams) {
    if (k in params) { if (!dup.includes(k)) dup.push(k) } else params[k] = v
  }
  return { params, dup }
}

/** application/x-www-form-urlencoded 组件解码(RFC 6749 §2.3.1 要求 Basic 里的 id/secret 先做表单编码) */
function formDecode(s) {
  try { return decodeURIComponent(s.replace(/\+/g, '%20')) } catch { return s }
}

function parseScopeParam(value) {
  return [...new Set(String(value ?? '').split(' ').filter(Boolean))]
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    if (req.readableEnded) {
      reject(new Error('request body already consumed before oauth handle()'))
      return
    }
    const chunks = []
    let size = 0
    let failed = false
    req.on('data', (chunk) => {
      if (failed) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        failed = true
        reject(new OAuthError(413, 'invalid_request', 'Request body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', (err) => { if (!failed) { failed = true; reject(err) } })
  })
}

/** 读取响应体并限制大小 */
async function readCapped(res, max) {
  if (Number(res.headers.get('content-length')) > max) {
    await res.body?.cancel?.().catch(() => {})
    throw new Error('too large')
  }
  if (!res.body?.getReader) {
    const text = await res.text()
    if (Buffer.byteLength(text) > max) throw new Error('too large')
    return text
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => {})
      throw new Error('too large')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 按 Cache-Control 决定 CIMD 缓存时长 */
function cimdTtl(cacheControl) {
  const cc = String(cacheControl ?? '').toLowerCase()
  if (/\bno-store\b|\bno-cache\b/.test(cc)) return 0
  const m = cc.match(/\bmax-age=(\d+)/)
  if (m) return Math.min(Number(m[1]) * 1000, CIMD_MAX_TTL_MS)
  return CIMD_DEFAULT_TTL_MS
}

function normalizePath(p) {
  let s = String(p ?? '').trim()
  if (s && !s.startsWith('/')) s = `/${s}`
  return s.replace(/\/+$/, '')
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
))

/**
 * @param {object} opts 见模块说明;publicUrl 必须是不带路径的源(如 http://127.0.0.1:3921)
 */
export function createOAuthServer({
  publicUrl,
  resourcePath = '/mcp',
  issuerPath = '/oauth',
  scopesSupported = ['notes:read', 'notes:write'],
  defaultScope = 'notes:read',
  tokenTtlSec = 3600,
  refreshTtlSec = 86400,
  m2mClients = [],
  allowInsecureCimd = false,
  fetchFn = globalThis.fetch,
  log = () => {},
} = {}) {
  // ── 配置校验 ──
  let origin
  try {
    const u = new URL(String(publicUrl).replace(/\/+$/, ''))
    if (u.pathname !== '/' || u.search || u.hash) throw new Error('path')
    origin = u.origin
  } catch {
    throw new TypeError('createOAuthServer: publicUrl must be an http(s) origin without path, e.g. http://127.0.0.1:3921')
  }
  const supported = [...new Set(scopesSupported)]
  if (!supported.length || !supported.every((s) => typeof s === 'string' && SCOPE_TOKEN_RE.test(s))) {
    throw new TypeError('createOAuthServer: scopesSupported must be non-empty scope tokens')
  }
  // defaultScope 可以是空格分隔的多个 scope(401 挑战与未带 scope 的授权请求都用它)
  const defaultScopes = parseScopeParam(defaultScope)
  if (!defaultScopes.length || !defaultScopes.every((s) => supported.includes(s))) {
    throw new TypeError('createOAuthServer: defaultScope must be in scopesSupported')
  }
  if (!(tokenTtlSec > 0) || !(refreshTtlSec > 0)) throw new TypeError('createOAuthServer: TTLs must be positive')
  if (typeof fetchFn !== 'function') throw new TypeError('createOAuthServer: fetchFn must be a function')

  const resPath = normalizePath(resourcePath)
  const issPath = normalizePath(issuerPath)
  const resourceUrl = origin + (resPath || '')
  const issuer = origin + issPath
  const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource${resPath}`
  const canonicalResource = canonicalUri(resourceUrl)

  const prmPaths = new Set([`/.well-known/oauth-protected-resource${resPath}`, '/.well-known/oauth-protected-resource'])
  const asMetadataPath = `/.well-known/oauth-authorization-server${issPath}`
  const ep = {
    authorize: `${issPath}/authorize`,
    decision: `${issPath}/authorize/decision`,
    token: `${issPath}/token`,
    register: `${issPath}/register`,
  }

  const protectedResourceMetadata = {
    resource: resourceUrl,
    authorization_servers: [issuer],
    scopes_supported: supported,
    bearer_methods_supported: ['header'],
    resource_name: RESOURCE_NAME,
  }
  const authorizationServerMetadata = {
    issuer,
    authorization_endpoint: origin + ep.authorize,
    token_endpoint: origin + ep.token,
    registration_endpoint: origin + ep.register,
    scopes_supported: supported,
    response_types_supported: ['code'],
    grant_types_supported: GRANT_TYPES,
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    client_id_metadata_document_supported: true,
  }

  // ── 内存状态 ──
  const clients = new Map() // client_id → 客户端(动态注册 + 预置)
  const cimdCache = new Map() // URL → { client, expiresAt }
  const cimdInflight = new Map()
  const pending = new Map() // request_id → 等待用户决定的授权请求
  const codes = new Map() // sha256(code) → 授权码
  const accessTokens = new Map() // sha256(token) → 访问令牌
  const refreshTokens = new Map() // sha256(token) → 刷新令牌

  for (const c of m2mClients) {
    if (!c || typeof c.clientId !== 'string' || !c.clientId || typeof c.clientSecret !== 'string' || !c.clientSecret) {
      throw new TypeError('createOAuthServer: each m2mClients entry needs clientId and clientSecret')
    }
    const allowed = c.scopes ?? supported
    if (!Array.isArray(allowed) || !allowed.every((s) => supported.includes(s))) {
      throw new TypeError(`createOAuthServer: m2m client ${c.clientId} has scopes outside scopesSupported`)
    }
    clients.set(c.clientId, {
      clientId: c.clientId,
      kind: 'm2m',
      name: c.clientId,
      redirectUris: [],
      grantTypes: ['client_credentials'],
      authMethod: 'client_secret_basic',
      secretHash: sha256(c.clientSecret),
      allowedScopes: [...allowed],
    })
  }

  let lastSweep = 0
  function maybeSweep(now = Date.now()) {
    if (now - lastSweep < SWEEP_INTERVAL_MS) return
    lastSweep = now
    const cutoff = now - GRACE_MS
    for (const [k, v] of accessTokens) if (v.expiresAt < cutoff) accessTokens.delete(k)
    for (const [k, v] of refreshTokens) if (v.expiresAt < now) refreshTokens.delete(k)
    for (const [k, v] of codes) if (v.expiresAt < cutoff) codes.delete(k)
    for (const [k, v] of pending) if (v.expiresAt < now) pending.delete(k)
    for (const [k, v] of cimdCache) if (v.expiresAt < now) cimdCache.delete(k)
  }

  /** 撤销同一次授权派生的全部令牌(授权码或刷新令牌被重放时) */
  function revokeGrant(grantId) {
    for (const [k, v] of accessTokens) if (v.grantId === grantId) accessTokens.delete(k)
    for (const [k, v] of refreshTokens) if (v.grantId === grantId) refreshTokens.delete(k)
  }

  // ── 响应 ──
  function corsHeaders(req) {
    const h = { Vary: 'Origin' }
    const o = req.headers.origin
    if (isLoopbackOrigin(o)) {
      h['Access-Control-Allow-Origin'] = o
      h['Access-Control-Expose-Headers'] = 'WWW-Authenticate'
    }
    return h
  }

  function sendJson(req, res, status, body, headers = {}) {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      ...corsHeaders(req),
      ...headers,
    })
    res.end(payload)
  }

  function sendOAuthError(req, res, err) {
    sendJson(req, res, err.status, { error: err.code, error_description: asciiDescription(err.description) }, {
      'Cache-Control': 'no-store',
      ...err.headers,
    })
  }

  function sendPreflight(req, res) {
    res.writeHead(204, {
      ...corsHeaders(req),
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version',
      'Access-Control-Max-Age': '600',
    })
    res.end()
  }

  function sendHtml(res, status, html) {
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // 授权页禁止被嵌入(点击劫持);不设 form-action,否则浏览器会拦下跳回客户端的 302
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    })
    res.end(html)
  }

  function redirectTo(res, redirectUri, params) {
    // 保留登记时的原样字符串,只追加参数;含非 ASCII 时退回规范化形式,避免非法响应头
    const base = /^[\x21-\x7E]+$/.test(redirectUri) ? redirectUri : new URL(redirectUri).href
    const query = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) if (v !== undefined) query.set(k, v)
    res.writeHead(302, {
      Location: `${base}${base.includes('?') ? '&' : '?'}${query}`,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    })
    res.end()
  }

  // ── 客户端解析 ──
  const invalidClient = (description) => new OAuthError(401, 'invalid_client', description)

  function cimdUrlProblem(id) {
    let u
    try { u = new URL(id) } catch { return 'client_id is not a valid URL' }
    const insecureOk = allowInsecureCimd && u.protocol === 'http:' && isLoopbackHost(u.hostname)
    if (u.protocol !== 'https:' && !insecureOk) return 'client_id URL must use https'
    if (u.pathname === '/') return 'client_id URL must contain a path'
    if (id.includes('#') || u.username || u.password) return 'client_id URL must not contain a fragment or credentials'
    if (/\/\.{1,2}(\/|$)/.test(id.split(/[?#]/)[0])) return 'client_id URL must not contain dot segments'
    if (!allowInsecureCimd && isPrivateHost(u.hostname)) return 'client_id URL points to a private address'
    return null
  }

  async function fetchCimd(clientId) {
    let res
    try {
      res = await fetchFn(clientId, {
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
      })
    } catch {
      throw invalidClient('Client metadata document could not be fetched')
    }
    if (res.status !== 200) {
      await res.body?.cancel?.().catch(() => {})
      throw invalidClient(`Client metadata document returned HTTP ${res.status}`)
    }
    let doc
    try {
      doc = JSON.parse(await readCapped(res, CIMD_MAX_BYTES))
    } catch {
      throw invalidClient('Client metadata document is not valid JSON or is too large')
    }
    if (!isPlainObject(doc)) throw invalidClient('Client metadata document must be a JSON object')
    if (doc.client_id !== clientId) throw invalidClient('client_id in the metadata document does not match its URL')
    if (typeof doc.client_name !== 'string' || !doc.client_name.trim()) throw invalidClient('Client metadata document must include client_name')
    if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length || !doc.redirect_uris.every(isValidRedirectUri)) {
      throw invalidClient('Client metadata document must include valid redirect_uris')
    }
    if ('client_secret' in doc) throw invalidClient('Client metadata document must not contain client_secret')
    if ((doc.token_endpoint_auth_method ?? 'none') !== 'none') {
      throw invalidClient('Metadata document clients must use token_endpoint_auth_method none')
    }
    if (doc.grant_types !== undefined && !(Array.isArray(doc.grant_types) && doc.grant_types.includes('authorization_code'))) {
      throw invalidClient('Metadata document clients must use the authorization_code grant')
    }
    const client = {
      clientId,
      kind: 'cimd',
      name: doc.client_name.trim().slice(0, 100),
      host: new URL(clientId).host,
      redirectUris: [...doc.redirect_uris],
      grantTypes: ['authorization_code', 'refresh_token'],
      authMethod: 'none',
      allowedScopes: null,
    }
    const ttl = cimdTtl(res.headers.get('cache-control'))
    if (ttl > 0) cimdCache.set(clientId, { client, expiresAt: Date.now() + ttl })
    log(`[oauth] client metadata document loaded client_id=${clientId}`)
    return client
  }

  async function getClient(clientId) {
    if (typeof clientId !== 'string' || !clientId) throw invalidClient('client_id is required')
    const known = clients.get(clientId)
    if (known) return known
    if (!/^https?:\/\//i.test(clientId)) throw invalidClient('Unknown client_id')
    const cached = cimdCache.get(clientId)
    if (cached && cached.expiresAt > Date.now()) return cached.client
    const problem = cimdUrlProblem(clientId)
    if (problem) throw invalidClient(problem)
    let inflight = cimdInflight.get(clientId)
    if (!inflight) {
      inflight = fetchCimd(clientId).finally(() => cimdInflight.delete(clientId))
      cimdInflight.set(clientId, inflight)
    }
    return inflight
  }

  // ── 动态注册(RFC 7591) ──
  async function handleRegister(req, res) {
    let body
    try { body = JSON.parse(await readBody(req)) } catch (err) {
      if (err instanceof OAuthError) throw err
      throw new OAuthError(400, 'invalid_client_metadata', 'Request body must be JSON')
    }
    const bad = (description) => new OAuthError(400, 'invalid_client_metadata', description)
    if (!isPlainObject(body)) throw bad('Client metadata must be a JSON object')

    const authMethod = body.token_endpoint_auth_method ?? 'none'
    if (!AUTH_METHODS.includes(authMethod)) throw bad('Unsupported token_endpoint_auth_method')

    const requestedGrants = body.grant_types ?? ['authorization_code']
    if (!Array.isArray(requestedGrants) || !requestedGrants.length || !requestedGrants.every((g) => GRANT_TYPES.includes(g))) {
      throw bad(`grant_types must be a subset of: ${GRANT_TYPES.join(', ')}`)
    }
    const grantTypes = [...new Set(requestedGrants)]
    // 授权码客户端一律可刷新(RFC 7591 §3.2.1 允许服务端替换登记值)
    if (grantTypes.includes('authorization_code') && !grantTypes.includes('refresh_token')) grantTypes.push('refresh_token')
    if (grantTypes.includes('refresh_token') && !grantTypes.includes('authorization_code')) {
      throw bad('refresh_token grant requires authorization_code')
    }
    if (grantTypes.includes('client_credentials') && authMethod === 'none') {
      throw bad('client_credentials requires a confidential client (client_secret_basic or client_secret_post)')
    }
    const usesCode = grantTypes.includes('authorization_code')

    const responseTypes = body.response_types ?? (usesCode ? ['code'] : [])
    if (!Array.isArray(responseTypes) || !responseTypes.every((r) => r === 'code')) throw bad('Only the code response type is supported')
    if (usesCode !== responseTypes.includes('code')) throw bad('response_types and grant_types are inconsistent')

    let redirectUris = body.redirect_uris ?? []
    if (!Array.isArray(redirectUris)) throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uris must be an array')
    if (usesCode && !redirectUris.length) throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uris is required')
    if (!redirectUris.every(isValidRedirectUri)) {
      throw new OAuthError(400, 'invalid_redirect_uri', 'Each redirect URI must be an absolute https, loopback http or private-use URI without fragment')
    }
    redirectUris = [...new Set(redirectUris)]

    if (body.client_name !== undefined && typeof body.client_name !== 'string') throw bad('client_name must be a string')
    if (body.scope !== undefined && typeof body.scope !== 'string') throw bad('scope must be a string')
    // 登记的 scope 只约束 client_credentials;授权码流程的 scope 由用户在授权页确认
    const registeredScopes = body.scope !== undefined ? parseScopeParam(body.scope).filter((s) => supported.includes(s)) : null

    const clientId = randomId(16)
    const secret = authMethod === 'none' ? undefined : randomId(32)
    const name = typeof body.client_name === 'string' ? body.client_name.trim().slice(0, 100) : ''
    clients.set(clientId, {
      clientId,
      kind: 'dcr',
      name,
      redirectUris,
      grantTypes,
      authMethod,
      secretHash: secret && sha256(secret),
      allowedScopes: registeredScopes?.length ? registeredScopes : null,
    })

    const info = {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      redirect_uris: redirectUris,
      token_endpoint_auth_method: authMethod,
      grant_types: grantTypes,
      response_types: responseTypes,
      ...(name ? { client_name: name } : {}),
      ...(registeredScopes?.length ? { scope: registeredScopes.join(' ') } : {}),
    }
    for (const f of URL_METADATA_FIELDS) if (isUsableUrl(body[f])) info[f] = body[f]
    for (const f of STRING_METADATA_FIELDS) if (typeof body[f] === 'string') info[f] = body[f]
    if (Array.isArray(body.contacts) && body.contacts.every((c) => typeof c === 'string')) info.contacts = body.contacts

    log(`[oauth] client registered client_id=${clientId} auth=${authMethod} grants=${grantTypes.join(',')}`)
    sendJson(req, res, 201, info, { 'Cache-Control': 'no-store', Pragma: 'no-cache' })
  }

  // ── 授权端点 ──
  async function handleAuthorize(req, res, url) {
    const { params, dup } = collectParams(url.searchParams)
    const page = (title, message, code) => sendHtml(res, 400, errorPage(title, message, code))

    // 先确认 client_id 与 redirect_uri 可信;此前的错误只能显示页面,不能跳回去
    if (dup.includes('client_id') || dup.includes('redirect_uri')) {
      return page('授权请求无效', '请求中重复出现了 client_id 或 redirect_uri。', 'invalid_request')
    }
    if (!params.client_id) return page('授权请求无效', '请求缺少 client_id,无法识别发起授权的应用。', 'invalid_request')
    let client
    try {
      client = await getClient(params.client_id)
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err
      log(`[oauth] authorize rejected: unknown or invalid client (${err.description})`)
      return page('无法识别该应用', `授权服务器无法确认发起请求的应用（${err.description}）。请回到应用中重新连接。`, 'invalid_client')
    }
    if (!client.grantTypes.includes('authorization_code')) {
      return page('该应用不支持此授权方式', '这个应用只登记了机器对机器的授权方式，不能通过浏览器授权。', 'unauthorized_client')
    }
    let redirectUri = params.redirect_uri
    if (redirectUri === undefined) {
      if (client.redirectUris.length !== 1) return page('授权请求无效', '请求缺少 redirect_uri。', 'invalid_request')
      redirectUri = client.redirectUris[0]
    } else if (!client.redirectUris.some((r) => redirectMatches(r, redirectUri))) {
      log(`[oauth] authorize rejected: redirect_uri not registered client_id=${client.clientId}`)
      return page('回调地址不匹配', '请求中的回调地址与该应用登记的不一致。为防止授权码被发往未知地址，本次授权已停止。', 'invalid_request')
    }

    const state = params.state
    const fail = (error, description) => {
      log(`[oauth] authorize error ${error} client_id=${client.clientId}`)
      redirectTo(res, redirectUri, { error, error_description: description, state })
    }
    const others = dup.filter((k) => k !== 'resource')
    if (others.length) return fail('invalid_request', `Duplicate parameter: ${others[0]}`)
    if (dup.includes('resource')) return fail('invalid_target', 'Only one resource indicator is supported')
    if (!params.response_type) return fail('invalid_request', 'response_type is required')
    if (params.response_type !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported')
    if (!params.code_challenge) return fail('invalid_request', 'code_challenge is required (PKCE)')
    if (params.code_challenge_method !== 'S256') return fail('invalid_request', 'code_challenge_method must be S256')
    if (!PKCE_RE.test(params.code_challenge)) return fail('invalid_request', 'code_challenge is malformed')
    if (!params.resource) return fail('invalid_request', 'resource is required')
    if (canonicalUri(params.resource) !== canonicalResource) return fail('invalid_target', `Unknown resource; expected ${resourceUrl}`)
    let scopes = parseScopeParam(params.scope)
    if (!scopes.length) scopes = [...defaultScopes]
    if (scopes.some((s) => !supported.includes(s))) return fail('invalid_scope', 'Requested scope is not supported')

    const requestId = randomId(24)
    pending.set(requestId, {
      clientId: client.clientId,
      redirectUri,
      redirectUriProvided: params.redirect_uri !== undefined,
      codeChallenge: params.code_challenge,
      scopes,
      state,
      expiresAt: Date.now() + REQUEST_TTL_MS,
    })
    log(`[oauth] consent requested client_id=${client.clientId} scope=${scopes.join(' ')}`)
    sendHtml(res, 200, consentPage({ client, scopes, redirectUri, requestId }))
  }

  async function handleDecision(req, res) {
    const { params } = collectParams(new URLSearchParams(await readBody(req)))
    const request = params.request_id ? pending.get(params.request_id) : undefined
    if (!request) {
      return sendHtml(res, 400, errorPage('授权请求已失效', '这个授权请求不存在或已经处理过。请回到应用中重新发起连接。', 'invalid_request'))
    }
    if (params.decision !== 'approve' && params.decision !== 'deny') {
      return sendHtml(res, 400, errorPage('无法识别的操作', '请在授权页上点击“允许”或“拒绝”。', 'invalid_request'))
    }
    pending.delete(params.request_id)
    if (request.expiresAt <= Date.now()) {
      return sendHtml(res, 400, errorPage('授权请求已过期', '授权页停留时间过长。请回到应用中重新发起连接。', 'invalid_request'))
    }
    if (params.decision === 'deny') {
      log(`[oauth] consent denied client_id=${request.clientId}`)
      return redirectTo(res, request.redirectUri, { error: 'access_denied', error_description: 'The user denied the request', state: request.state })
    }
    const code = randomId(32)
    codes.set(sha256(code), {
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      redirectUriProvided: request.redirectUriProvided,
      codeChallenge: request.codeChallenge,
      resource: resourceUrl,
      scopes: request.scopes,
      grantId: randomId(12),
      expiresAt: Date.now() + CODE_TTL_MS,
      used: false,
    })
    log(`[oauth] consent approved client_id=${request.clientId} scope=${request.scopes.join(' ')}`)
    redirectTo(res, request.redirectUri, { code, state: request.state })
  }

  // ── 令牌端点 ──
  async function authenticateClient(req, params) {
    const header = req.headers.authorization
    const basic = typeof header === 'string' && /^basic\s/i.test(header)
    const fail = (description) => new OAuthError(401, 'invalid_client', description,
      basic ? { 'WWW-Authenticate': 'Basic realm="oauth"' } : undefined)
    let idCandidates
    let secretCandidates
    if (basic) {
      if (params.client_secret !== undefined) throw new OAuthError(400, 'invalid_request', 'Use only one client authentication method')
      const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8')
      const i = decoded.indexOf(':')
      if (i < 0) throw fail('Malformed Basic credentials')
      const rawId = decoded.slice(0, i)
      const rawSecret = decoded.slice(i + 1)
      // 规范要求先表单编码;不少客户端直接拼原文,两种都认
      idCandidates = [...new Set([formDecode(rawId), rawId])]
      secretCandidates = [...new Set([formDecode(rawSecret), rawSecret])]
      if (params.client_id !== undefined && !idCandidates.includes(params.client_id)) {
        throw new OAuthError(400, 'invalid_request', 'client_id does not match the Authorization header')
      }
    } else if (params.client_secret !== undefined) {
      if (!params.client_id) throw fail('client_id is required')
      idCandidates = [params.client_id]
      secretCandidates = [params.client_secret]
    } else {
      if (!params.client_id) throw fail('Client authentication is required')
      idCandidates = [params.client_id]
    }

    let client
    for (const id of idCandidates) {
      try { client = await getClient(id); break } catch (err) {
        if (!(err instanceof OAuthError)) throw err
        if (id === idCandidates[idCandidates.length - 1]) throw fail(err.description)
      }
    }
    if (client.secretHash) {
      if (!secretCandidates) throw fail('This client must authenticate with its client_secret')
      if (!secretCandidates.some((s) => digestEquals(client.secretHash, s))) throw fail('Client authentication failed')
    } else if (secretCandidates) {
      throw fail('This client is public and has no client_secret')
    }
    return client
  }

  function issueTokens({ client, scopes, resource, grantId, refreshScopes }) {
    const now = Date.now()
    const accessToken = randomId(32)
    accessTokens.set(sha256(accessToken), {
      clientId: client.clientId, scopes, resource, grantId, expiresAt: now + tokenTtlSec * 1000,
    })
    const body = { access_token: accessToken, token_type: 'Bearer', expires_in: tokenTtlSec, scope: scopes.join(' ') }
    if (refreshScopes) {
      const refreshToken = randomId(32)
      refreshTokens.set(sha256(refreshToken), {
        clientId: client.clientId, scopes: refreshScopes, resource, grantId, expiresAt: now + refreshTtlSec * 1000, used: false,
      })
      body.refresh_token = refreshToken
    }
    return body
  }

  function checkResourceParam(value, expected) {
    if (value !== undefined && canonicalUri(value) !== canonicalUri(expected)) {
      throw new OAuthError(400, 'invalid_target', 'resource does not match the authorized resource')
    }
  }

  function grantAuthorizationCode(client, params) {
    if (!client.grantTypes.includes('authorization_code')) {
      throw new OAuthError(400, 'unauthorized_client', 'Client is not allowed to use authorization_code')
    }
    if (!params.code) throw new OAuthError(400, 'invalid_request', 'code is required')
    if (!params.code_verifier) throw new OAuthError(400, 'invalid_request', 'code_verifier is required (PKCE)')
    const entry = codes.get(sha256(params.code))
    const invalidGrant = (d) => new OAuthError(400, 'invalid_grant', d)
    if (!entry) throw invalidGrant('Authorization code is invalid')
    if (entry.used) {
      // 授权码被重放:撤销它已换出的令牌(OAuth 2.1 §4.1.3)
      revokeGrant(entry.grantId)
      log(`[oauth] authorization code replay detected, grant revoked client_id=${client.clientId}`)
      throw invalidGrant('Authorization code has already been used')
    }
    entry.used = true // 不论成败，授权码只能出示一次
    if (entry.expiresAt <= Date.now()) throw invalidGrant('Authorization code expired')
    if (entry.clientId !== client.clientId) throw invalidGrant('Authorization code was issued to another client')
    const redirectOk = entry.redirectUriProvided
      ? params.redirect_uri === entry.redirectUri
      : params.redirect_uri === undefined || params.redirect_uri === entry.redirectUri
    if (!redirectOk) throw invalidGrant('redirect_uri does not match the authorization request')
    if (!PKCE_RE.test(params.code_verifier) || !digestEquals(entry.codeChallenge, params.code_verifier)) {
      throw invalidGrant('PKCE verification failed')
    }
    checkResourceParam(params.resource, entry.resource)
    return issueTokens({ client, scopes: entry.scopes, resource: entry.resource, grantId: entry.grantId, refreshScopes: entry.scopes })
  }

  function grantRefreshToken(client, params) {
    if (!client.grantTypes.includes('refresh_token')) {
      throw new OAuthError(400, 'unauthorized_client', 'Client is not allowed to use refresh_token')
    }
    if (!params.refresh_token) throw new OAuthError(400, 'invalid_request', 'refresh_token is required')
    const entry = refreshTokens.get(sha256(params.refresh_token))
    const invalidGrant = (d) => new OAuthError(400, 'invalid_grant', d)
    if (!entry || entry.clientId !== client.clientId) throw invalidGrant('Refresh token is invalid')
    if (entry.used) {
      // 轮换后的旧令牌又被出示:无法判断哪一方是合法持有者,整组撤销(OAuth 2.1 §4.3.1)
      revokeGrant(entry.grantId)
      log(`[oauth] refresh token replay detected, grant revoked client_id=${client.clientId}`)
      throw invalidGrant('Refresh token has already been used; the grant has been revoked')
    }
    if (entry.expiresAt <= Date.now()) throw invalidGrant('Refresh token expired')
    checkResourceParam(params.resource, entry.resource)
    let scopes = entry.scopes
    if (params.scope !== undefined) {
      const requested = parseScopeParam(params.scope)
      if (requested.some((s) => !entry.scopes.includes(s))) {
        throw new OAuthError(400, 'invalid_scope', 'Requested scope exceeds the original grant')
      }
      if (requested.length) scopes = requested
    }
    entry.used = true
    // 新刷新令牌保持原授权范围(RFC 6749 §6),只有访问令牌可以收窄
    return issueTokens({ client, scopes, resource: entry.resource, grantId: entry.grantId, refreshScopes: entry.scopes })
  }

  function grantClientCredentials(client, params) {
    if (!client.secretHash || !client.grantTypes.includes('client_credentials')) {
      throw new OAuthError(400, 'unauthorized_client', 'Client is not allowed to use client_credentials')
    }
    if (!params.resource) throw new OAuthError(400, 'invalid_request', 'resource is required')
    checkResourceParam(params.resource, resourceUrl)
    const allowed = client.allowedScopes ?? supported
    const requested = parseScopeParam(params.scope)
    const scopes = requested.length ? requested : [...allowed]
    if (scopes.some((s) => !allowed.includes(s))) {
      throw new OAuthError(400, 'invalid_scope', 'Requested scope is not allowed for this client')
    }
    return issueTokens({ client, scopes, resource: resourceUrl, grantId: randomId(12) })
  }

  async function handleToken(req, res) {
    const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (contentType !== 'application/x-www-form-urlencoded') {
      throw new OAuthError(400, 'invalid_request', 'Content-Type must be application/x-www-form-urlencoded')
    }
    const { params, dup } = collectParams(new URLSearchParams(await readBody(req)))
    const others = dup.filter((k) => k !== 'resource')
    if (others.length) throw new OAuthError(400, 'invalid_request', `Duplicate parameter: ${others[0]}`)
    if (dup.includes('resource')) throw new OAuthError(400, 'invalid_target', 'Only one resource indicator is supported')

    let client
    try {
      client = await authenticateClient(req, params)
      let body
      switch (params.grant_type) {
        case undefined:
        case '':
          throw new OAuthError(400, 'invalid_request', 'grant_type is required')
        case 'authorization_code': body = grantAuthorizationCode(client, params); break
        case 'refresh_token': body = grantRefreshToken(client, params); break
        case 'client_credentials': body = grantClientCredentials(client, params); break
        default: throw new OAuthError(400, 'unsupported_grant_type', 'Unsupported grant_type')
      }
      log(`[oauth] token issued grant=${params.grant_type} client_id=${client.clientId} scope=${body.scope}`)
      sendJson(req, res, 200, body, { 'Cache-Control': 'no-store', Pragma: 'no-cache' })
    } catch (err) {
      if (err instanceof OAuthError) {
        log(`[oauth] token error ${err.code} grant=${params.grant_type ?? '-'} client_id=${client?.clientId ?? '-'}`)
      }
      throw err
    }
  }

  // ── 页面 ──
  function consentPage({ client, scopes, redirectUri, requestId }) {
    const appName = client.name || '未命名应用'
    const target = new URL(redirectUri)
    const targetHost = target.host || target.protocol
    const loopbackOnly = client.redirectUris.every((r) => { try { return isLoopbackHost(new URL(r).hostname) } catch { return false } })
    const source = client.kind === 'cimd'
      ? `应用信息来自 <strong>${escapeHtml(client.host)}</strong> 发布的元数据文档。`
      : '该应用通过动态注册接入，名称由应用自行提供，未经核实。'
    const scopeItems = scopes.map((s) => `<li><span>${escapeHtml(SCOPE_LABELS[s] ?? `权限 ${s}`)}</span><code>${escapeHtml(s)}</code></li>`).join('')
    const warning = loopbackOnly
      ? `<p class="warn">授权码将发回本机地址 <strong>${escapeHtml(targetHost)}</strong>。本机上的任何程序都可能监听这类地址，请确认这次连接是你刚刚在自己信任的应用里发起的。</p>`
      : ''
    const form = `<form method="post" action="${escapeHtml(origin + ep.decision)}"><input type="hidden" name="request_id" value="${escapeHtml(requestId)}"><button type="submit" name="decision" value="approve">允许</button><button type="submit" name="decision" value="deny">拒绝</button></form>`
    return pageShell(`授权 ${appName} 访问${RESOURCE_NAME}`, `
  <p class="eyebrow">${escapeHtml(RESOURCE_NAME)} · 授权请求</p>
  <h1><strong>${escapeHtml(appName)}</strong> 想要访问你的团队知识库</h1>
  <p class="muted">${source}</p>
  <h2>允许后，该应用将可以</h2>
  <ul class="scopes">${scopeItems}</ul>
  <dl>
    <dt>访问的资源</dt><dd><code>${escapeHtml(resourceUrl)}</code></dd>
    <dt>授权后返回</dt><dd><code>${escapeHtml(targetHost)}</code></dd>
    <dt>应用标识</dt><dd><code>${escapeHtml(client.clientId)}</code></dd>
  </dl>
  ${warning}
  ${form}
  <p class="foot">只在你信任该应用时点击“允许”。授权有效期内，应用可以在你不在场时访问上述内容。</p>`)
  }

  function errorPage(title, message, code) {
    return pageShell(title, `
  <p class="eyebrow">${escapeHtml(RESOURCE_NAME)} · 授权</p>
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(message)}</p>
  <p class="muted">错误代码:<code>${escapeHtml(code)}</code></p>`)
  }

  // ── 公开接口 ──
  async function handle(req, res, url = new URL(req.url, origin)) {
    const path = url.pathname
    const method = req.method
    maybeSweep()
    try {
      if (prmPaths.has(path) || path === asMetadataPath) {
        if (method === 'OPTIONS') { sendPreflight(req, res); return true }
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, OPTIONS' })
          return true
        }
        sendJson(req, res, 200, prmPaths.has(path) ? protectedResourceMetadata : authorizationServerMetadata)
        return true
      }
      if (path.startsWith('/.well-known/')) {
        if (method === 'OPTIONS') sendPreflight(req, res)
        else sendJson(req, res, 404, { error: 'not_found' })
        return true
      }
      const route = {
        [ep.register]: ['POST', handleRegister, true],
        [ep.token]: ['POST', handleToken, true],
        [ep.authorize]: ['GET', handleAuthorize, false],
        [ep.decision]: ['POST', handleDecision, false],
      }[path]
      if (route) {
        const [allowed, fn, cors] = route
        if (method === 'OPTIONS' && cors) { sendPreflight(req, res); return true }
        if (method !== allowed) {
          sendJson(req, res, 405, { error: 'method_not_allowed' }, { Allow: cors ? `${allowed}, OPTIONS` : allowed })
          return true
        }
        await fn(req, res, url)
        return true
      }
      if (issPath && path.startsWith(`${issPath}/`)) {
        sendJson(req, res, 404, { error: 'not_found' })
        return true
      }
      return false
    } catch (err) {
      if (res.headersSent) { res.destroy(); return true }
      if (err instanceof OAuthError) { sendOAuthError(req, res, err); return true }
      log(`[oauth] internal error on ${path}: ${err?.message ?? err}`)
      sendJson(req, res, 500, { error: 'server_error', error_description: 'Internal server error' }, { 'Cache-Control': 'no-store' })
      return true
    }
  }

  /**
   * 校验 Authorization: Bearer 令牌。expiresAt 为毫秒时间戳。
   * 401 → 无令牌 / 令牌无效、过期或受众不符;403 → 缺 requiredScopes(scope 给出已有与所需的并集,便于逐步提权)。
   */
  function authenticate(req, { requiredScopes = [] } = {}) {
    maybeSweep()
    const required = typeof requiredScopes === 'string' ? parseScopeParam(requiredScopes) : [...requiredScopes]
    if (!required.every((s) => typeof s === 'string' && SCOPE_TOKEN_RE.test(s))) {
      throw new TypeError('authenticate: requiredScopes must be scope tokens')
    }
    const unauthorized = (error, description) => ({
      ok: false,
      status: 401,
      headers: {
        'WWW-Authenticate': `Bearer ${error ? `error="${error}", ` : ''}resource_metadata="${resourceMetadataUrl}", scope="${defaultScopes.join(' ')}"`,
      },
      body: { error: error ?? 'unauthorized', error_description: description },
    })
    const header = req.headers?.authorization
    // 无凭据或非 Bearer 方案:只发挑战,不带 error(RFC 6750 §3.1)
    if (typeof header !== 'string' || !/^bearer(\s|$)/i.test(header)) {
      return unauthorized(null, 'Bearer access token required')
    }
    const m = header.match(BEARER_RE)
    if (!m) return unauthorized('invalid_token', 'Malformed bearer token')
    const entry = accessTokens.get(sha256(m[1]))
    if (!entry) return unauthorized('invalid_token', 'The access token is invalid or has been revoked')
    if (entry.expiresAt <= Date.now()) return unauthorized('invalid_token', 'The access token expired')
    // 受众绑定:只接受为本资源签发的令牌,不做透传
    if (canonicalUri(entry.resource) !== canonicalResource) {
      return unauthorized('invalid_token', 'The access token was issued for a different resource')
    }
    const missing = required.filter((s) => !entry.scopes.includes(s))
    if (missing.length) {
      const union = [...new Set([...entry.scopes, ...required])]
      return {
        ok: false,
        status: 403,
        headers: {
          'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${union.join(' ')}", resource_metadata="${resourceMetadataUrl}"`,
        },
        body: { error: 'insufficient_scope', error_description: `Additional scope required: ${missing.join(' ')}` },
      }
    }
    return {
      ok: true,
      token: { clientId: entry.clientId, scopes: [...entry.scopes], resource: entry.resource, expiresAt: entry.expiresAt },
    }
  }

  function revokeAll() {
    accessTokens.clear()
    refreshTokens.clear()
    codes.clear()
    log('[oauth] all tokens revoked')
  }

  function expireAccessTokens() {
    const now = Date.now()
    for (const v of accessTokens.values()) v.expiresAt = Math.min(v.expiresAt, now - 1)
    log('[oauth] all access tokens marked expired')
  }

  function stats() {
    const now = Date.now()
    const count = (map, pred) => { let n = 0; for (const v of map.values()) if (pred(v)) n++; return n }
    return {
      clients: clients.size + count(cimdCache, (v) => v.expiresAt > now),
      accessTokens: count(accessTokens, (v) => v.expiresAt > now),
      refreshTokens: count(refreshTokens, (v) => !v.used && v.expiresAt > now),
      codes: count(codes, (v) => !v.used && v.expiresAt > now),
    }
  }

  return { resourceUrl, issuer, resourceMetadataUrl, handle, authenticate, revokeAll, expireAccessTokens, stats }
}

function pageShell(title, body) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #f4f5f7; --card: #fff; --fg: #1d2129; --muted: #6b7280; --line: #e5e7eb;
    --accent: #2563eb; --accent-fg: #fff; --warn-bg: #fff7e6; --warn-fg: #8a5a00; --code-bg: #f3f4f6; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #111318; --card: #1b1e25; --fg: #e6e8eb; --muted: #9aa1ac; --line: #2c313a;
      --accent: #4f8cff; --accent-fg: #fff; --warn-bg: #3a2f14; --warn-fg: #f3c969; --code-bg: #262a33; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; background: var(--bg); color: var(--fg);
    font: 15px/1.6 -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif; }
  main { width: 100%; max-width: 460px; background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 28px 28px 22px; }
  .eyebrow { margin: 0 0 6px; font-size: 13px; color: var(--muted); }
  h1 { margin: 0 0 8px; font-size: 20px; line-height: 1.4; font-weight: 600; }
  h2 { margin: 20px 0 8px; font-size: 14px; font-weight: 600; }
  p { margin: 0 0 12px; }
  .muted { color: var(--muted); font-size: 13px; }
  code { font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--code-bg); padding: 1px 6px; border-radius: 4px; word-break: break-all; }
  .scopes { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 10px; }
  .scopes li { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 14px; }
  .scopes li + li { border-top: 1px solid var(--line); }
  .scopes code { white-space: nowrap; word-break: normal; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 14px; margin: 18px 0 14px; font-size: 13px; }
  dt { color: var(--muted); }
  dd { margin: 0; min-width: 0; }
  .warn { background: var(--warn-bg); color: var(--warn-fg); border-radius: 8px; padding: 10px 12px; font-size: 13px; }
  form { display: flex; gap: 10px; justify-content: flex-end; margin: 18px 0 10px; }
  button { font: inherit; font-weight: 600; border-radius: 8px; padding: 9px 22px; cursor: pointer; border: 1px solid var(--line); background: transparent; color: var(--fg); }
  button[value="approve"] { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
  button[value="deny"] { order: -1; }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .foot { margin: 0; font-size: 12px; color: var(--muted); }
</style>
</head>
<body>
<main>${body}
</main>
</body>
</html>`
}
