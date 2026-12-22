/**
 * MCP 授权流程(协议修订 2025-11-25):OAuth 2.1 授权码 + PKCE、刷新、
 * client_credentials 扩展、客户端注册(预注册 → CIMD → DCR)。
 *
 * 入口 `auth(provider, opts)` 返回 `'AUTHORIZED'`(provider 里已有可用 token)
 * 或 `'REDIRECT'`(已把授权 URL 交给 `provider.redirectToAuthorization`,
 * 等宿主拿到回调里的 code 后再调一次 `auth(provider, { authorizationCode })`)。
 *
 * 凭据卫生:token / 授权码 / code_verifier / client_secret 只出现在请求体或
 * Authorization 头里;授权服务器回的 error_description 若回显了它们,先脱敏
 * 再进 `err.message`。POST 不跟随重定向(见 request.js)。
 */

import { OAuthError, stripUrlForDisplay } from './errors.js'
import { MCPAuthRequiredError } from '../errors.js'
import { generatePkce, randomToken } from './pkce.js'
import {
  checkResourceAllowed,
  discoverAuthorizationServerMetadata,
  findProtectedResourceMetadata,
  resourceUrlFromServerUrl,
} from './discovery.js'
import {
  DEFAULT_TIMEOUT_MS,
  discardBody,
  isPlainObject,
  isRedirectResponse,
  readJsonBody,
  resolveFetch,
  sendRequest,
} from './request.js'

const CLIENT_AUTH_METHODS = new Set(['client_secret_basic', 'client_secret_post', 'none'])
const MAX_DESCRIPTION_LENGTH = 300

// ── 小工具 ────────────────────────────────────────────────────────────

function isHttpUrl(value) {
  try {
    const u = new URL(String(value))
    return u.protocol === 'https:' || u.protocol === 'http:'
  } catch {
    return false
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value !== ''
}

/** 空格分隔的 scope,去重并保持首次出现的顺序。接受字符串或字符串数组。 */
function scopeList(...parts) {
  const out = []
  const seen = new Set()
  const push = (s) => {
    for (const t of String(s).split(/\s+/)) {
      if (t && !seen.has(t)) { seen.add(t); out.push(t) }
    }
  }
  for (const p of parts) {
    if (typeof p === 'string') push(p)
    else if (Array.isArray(p)) for (const x of p) if (typeof x === 'string') push(x)
  }
  return out
}

function scopeString(...parts) {
  return scopeList(...parts).join(' ')
}

function scopeCovers(granted, required) {
  const have = new Set(scopeList(granted))
  return scopeList(required).every((s) => have.has(s))
}

/** application/x-www-form-urlencoded 单值编码(RFC 6749 §2.3.1 Basic 认证要求先这样编码)。 */
function formEncode(value) {
  return new URLSearchParams([['v', String(value)]]).toString().slice(2)
}

/** 把已知凭据从服务器回显的文本里抹掉(原文、百分号编码、表单编码三种形态)。 */
function redact(text, secrets) {
  let out = String(text)
  const variants = new Set()
  for (const s of secrets) {
    if (!nonEmptyString(s)) continue
    variants.add(s)
    variants.add(encodeURIComponent(s))
    variants.add(formEncode(s))
  }
  for (const v of [...variants].sort((a, b) => b.length - a.length)) {
    out = out.split(v).join('[redacted]')
  }
  return out
}

function errorFromResponse(prefix, res, body, url, secrets) {
  const endpoint = stripUrlForDisplay(url)
  const status = res.status
  let error
  let description
  if (isPlainObject(body) && nonEmptyString(body.error)) {
    error = redact(body.error, secrets).slice(0, 100)
    if (nonEmptyString(body.error_description)) {
      // 先脱敏再截断,截断不会留下半截凭据。
      description = redact(body.error_description, secrets).slice(0, MAX_DESCRIPTION_LENGTH)
    }
  } else {
    // 非 OAuth 格式的错误体不进 message:它可能回显请求体。
    error = status >= 500 ? 'server_error' : 'unexpected_response'
  }
  return new OAuthError(
    `${prefix}: ${error}${description ? ` - ${description}` : ''} (HTTP ${status} from ${endpoint})`,
    { error, errorDescription: description, status, endpoint },
  )
}

function unexpectedRedirect(prefix, res, url) {
  return new OAuthError(
    `${prefix} was answered with a redirect, which is not followed for credential-bearing requests (${stripUrlForDisplay(url)})`,
    { error: 'unexpected_redirect', status: res.status || undefined, endpoint: String(url) },
  )
}

function resolveEndpoint(advertised, authorizationServerUrl, fallbackPath, field) {
  if (nonEmptyString(advertised)) {
    try {
      return new URL(advertised)
    } catch {
      throw new OAuthError(`Authorization server metadata has an invalid ${field}`, { error: 'invalid_metadata' })
    }
  }
  // 没有元数据(或元数据缺该字段)时用 issuer 源上的默认路径(2025-03-26 旧版约定)。
  return new URL(fallbackPath, String(authorizationServerUrl))
}

function redirectUrlMissing() {
  // 需要用户介入(配置回调地址),而不是"连接坏了"。类型必须让传输层与
  // MCPManager 认出这是鉴权待办,否则会被当成 transport_error 关掉连接,
  // 上层只能看到 MCPClosedError。
  return new MCPAuthRequiredError({ reason: 'redirect_url_missing' })
}

function registrationUnavailable(authorizationServerUrl, status, endpoint) {
  return new OAuthError(
    `Authorization server ${stripUrlForDisplay(authorizationServerUrl)} offers neither client ID metadata ` +
    'documents nor dynamic client registration; register an OAuth client with it and configure the ' +
    'pre-registered client id (clientId, plus clientSecret for a confidential client)',
    { error: 'client_registration_unavailable', status, endpoint },
  )
}

function assertPkceSupported(metadata, authorizationServerUrl) {
  const methods = metadata?.code_challenge_methods_supported
  // 规范:字段缺失即视为不支持 PKCE,客户端必须拒绝继续。
  if (!Array.isArray(methods) || !methods.includes('S256')) {
    throw new OAuthError(
      `Authorization server ${stripUrlForDisplay(authorizationServerUrl)} does not advertise PKCE S256 ` +
      'in code_challenge_methods_supported; refusing to authorize',
      { error: 'pkce_not_supported' },
    )
  }
}

function assertCodeResponseType(metadata, authorizationServerUrl) {
  const types = metadata?.response_types_supported
  if (Array.isArray(types) && !types.includes('code')) {
    throw new OAuthError(
      `Authorization server ${stripUrlForDisplay(authorizationServerUrl)} does not support response_type=code`,
      { error: 'unsupported_response_type' },
    )
  }
}

function toSeconds(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  // 少数服务器把 expires_in 写成字符串。
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) return Number(value)
  return undefined
}

function normalizeTokens(body, res, url) {
  if (!isPlainObject(body) || !nonEmptyString(body.access_token)) {
    throw new OAuthError(
      `Token response from ${stripUrlForDisplay(url)} did not include an access_token`,
      { error: 'invalid_token_response', status: res.status, endpoint: String(url) },
    )
  }
  const tokens = { access_token: body.access_token }
  if (typeof body.token_type === 'string') tokens.token_type = body.token_type
  const expiresIn = toSeconds(body.expires_in)
  if (expiresIn !== undefined) {
    tokens.expires_in = expiresIn
    tokens.expires_at = Date.now() + expiresIn * 1000
  }
  if (nonEmptyString(body.refresh_token)) tokens.refresh_token = body.refresh_token
  if (typeof body.scope === 'string') tokens.scope = body.scope
  return tokens
}

// ── 客户端认证 ────────────────────────────────────────────────────────

/**
 * 选定 token 端点的客户端认证方式。
 *
 * 1. 客户端信息自带的 `token_endpoint_auth_method`(DCR 响应或预注册配置)
 *    若合法且被服务器支持(或服务器没声明列表),以它为准 —— 授权服务器常按
 *    注册时的方式严格校验。
 * 2. 有 secret:列表缺省或含 basic → basic(RFC 8414 §2 缺省值);否则列表含
 *    post → post;都不含仍用 basic(RFC 6749 §2.3.1 要求服务器必须支持)。
 * 3. 无 secret → none(body 里带 client_id)。
 *
 * @param {{ client_id: string, client_secret?: string, token_endpoint_auth_method?: string }} clientInformation
 * @param {string[] | undefined} supportedMethods  `token_endpoint_auth_methods_supported`
 * @returns {'client_secret_basic' | 'client_secret_post' | 'none'}
 */
export function selectClientAuthMethod(clientInformation, supportedMethods) {
  const info = isPlainObject(clientInformation) ? clientInformation : {}
  const hasSecret = nonEmptyString(info.client_secret)
  const supported = Array.isArray(supportedMethods)
    ? supportedMethods.filter((m) => typeof m === 'string')
    : []
  const registered = info.token_endpoint_auth_method
  if (
    CLIENT_AUTH_METHODS.has(registered)
    && (registered === 'none' || hasSecret)
    && (supported.length === 0 || supported.includes(registered))
  ) {
    return registered
  }
  if (!hasSecret) return 'none'
  if (supported.length === 0 || supported.includes('client_secret_basic')) return 'client_secret_basic'
  if (supported.includes('client_secret_post')) return 'client_secret_post'
  return 'client_secret_basic'
}

function applyClientAuthentication(method, info, headers, params) {
  if (method === 'client_secret_basic') {
    const credentials = `${formEncode(info.client_id)}:${formEncode(info.client_secret)}`
    headers.Authorization = `Basic ${btoa(credentials)}`
    return
  }
  params.set('client_id', info.client_id)
  if (method === 'client_secret_post') params.set('client_secret', info.client_secret)
}

async function tokenRequest(authorizationServerUrl, {
  metadata,
  clientInformation,
  params,
  secrets,
  fetchFn,
  timeoutMs,
}) {
  if (!isPlainObject(clientInformation) || !nonEmptyString(clientInformation.client_id)) {
    throw new TypeError('clientInformation.client_id is required for token requests')
  }
  const url = resolveEndpoint(metadata?.token_endpoint, authorizationServerUrl, '/token', 'token_endpoint')
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  }
  const method = selectClientAuthMethod(clientInformation, metadata?.token_endpoint_auth_methods_supported)
  applyClientAuthentication(method, clientInformation, headers, params)
  const allSecrets = [...secrets, clientInformation.client_secret]
  const res = await sendRequest(
    resolveFetch(fetchFn),
    url,
    { method: 'POST', headers, body: params.toString(), redirect: 'manual' },
    timeoutMs ?? DEFAULT_TIMEOUT_MS,
  )
  if (isRedirectResponse(res)) {
    await discardBody(res)
    throw unexpectedRedirect('Token request', res, url)
  }
  const body = await readJsonBody(res, url)
  // 有的服务器对失败的换取也回 200 + { error },同样按错误处理。
  const errorIn200 = isPlainObject(body) && nonEmptyString(body.error) && body.access_token === undefined
  if (!res.ok || errorIn200) {
    throw errorFromResponse('Token request failed', res, body, url, allSecrets)
  }
  return normalizeTokens(body, res, url)
}

// ── 构件 ──────────────────────────────────────────────────────────────

/**
 * 构造授权 URL(含 PKCE 与 state)。保留授权端点 URL 上已有的 query 参数。
 *
 * @param {string | URL} authorizationServerUrl
 * @param {{
 *   metadata?: object,
 *   clientInformation: { client_id: string },
 *   redirectUrl: string | URL,
 *   scope?: string | string[],
 *   state?: string,
 *   resource?: string | URL,
 * }} opts
 * @returns {Promise<{ authorizationUrl: URL, codeVerifier: string, state: string }>}
 */
export async function startAuthorization(authorizationServerUrl, {
  metadata,
  clientInformation,
  redirectUrl,
  scope,
  state,
  resource,
} = {}) {
  if (!isPlainObject(clientInformation) || !nonEmptyString(clientInformation.client_id)) {
    throw new TypeError('startAuthorization: clientInformation.client_id is required')
  }
  if (!redirectUrl) throw redirectUrlMissing()
  if (metadata) {
    assertCodeResponseType(metadata, authorizationServerUrl)
    assertPkceSupported(metadata, authorizationServerUrl)
  }
  const authorizationUrl = resolveEndpoint(
    metadata?.authorization_endpoint,
    authorizationServerUrl,
    '/authorize',
    'authorization_endpoint',
  )
  const pkce = await generatePkce()
  const finalState = nonEmptyString(state) ? state : await randomToken()
  const sp = authorizationUrl.searchParams
  sp.set('response_type', 'code')
  sp.set('client_id', clientInformation.client_id)
  sp.set('redirect_uri', String(redirectUrl))
  sp.set('code_challenge', pkce.challenge)
  sp.set('code_challenge_method', 'S256')
  sp.set('state', finalState)
  const scopeValue = scopeString(scope)
  if (scopeValue) sp.set('scope', scopeValue)
  if (resource) sp.set('resource', String(resource))
  return { authorizationUrl, codeVerifier: pkce.verifier, state: finalState }
}

/**
 * 用授权码换 token(grant_type=authorization_code)。
 *
 * @param {string | URL} authorizationServerUrl
 * @param {{
 *   metadata?: object,
 *   clientInformation: object,
 *   authorizationCode: string,
 *   codeVerifier: string,
 *   redirectUri: string | URL,
 *   resource?: string | URL,
 *   fetchFn?: Function,
 *   timeoutMs?: number,
 * }} opts
 * @returns {Promise<object>}  规范化后的 tokens(带 expires_at)
 */
export async function exchangeAuthorization(authorizationServerUrl, {
  metadata,
  clientInformation,
  authorizationCode,
  codeVerifier,
  redirectUri,
  resource,
  fetchFn,
  timeoutMs,
} = {}) {
  if (!nonEmptyString(authorizationCode)) throw new TypeError('exchangeAuthorization: authorizationCode is required')
  if (!nonEmptyString(codeVerifier)) throw new TypeError('exchangeAuthorization: codeVerifier is required')
  if (!redirectUri) throw redirectUrlMissing()
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code: authorizationCode,
    redirect_uri: String(redirectUri),
    code_verifier: codeVerifier,
  })
  if (resource) params.set('resource', String(resource))
  return tokenRequest(authorizationServerUrl, {
    metadata,
    clientInformation,
    params,
    secrets: [authorizationCode, codeVerifier],
    fetchFn,
    timeoutMs,
  })
}

/**
 * 刷新 token(grant_type=refresh_token)。响应没带新的 refresh_token 时沿用旧的。
 *
 * @param {string | URL} authorizationServerUrl
 * @param {{
 *   metadata?: object,
 *   clientInformation: object,
 *   refreshToken: string,
 *   resource?: string | URL,
 *   scope?: string | string[],
 *   fetchFn?: Function,
 *   timeoutMs?: number,
 * }} opts
 * @returns {Promise<object>}
 */
export async function refreshAuthorization(authorizationServerUrl, {
  metadata,
  clientInformation,
  refreshToken,
  resource,
  scope,
  fetchFn,
  timeoutMs,
} = {}) {
  if (!nonEmptyString(refreshToken)) throw new TypeError('refreshAuthorization: refreshToken is required')
  const params = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken })
  const scopeValue = scopeString(scope)
  if (scopeValue) params.set('scope', scopeValue)
  if (resource) params.set('resource', String(resource))
  const tokens = await tokenRequest(authorizationServerUrl, {
    metadata,
    clientInformation,
    params,
    secrets: [refreshToken],
    fetchFn,
    timeoutMs,
  })
  return tokens.refresh_token ? tokens : { ...tokens, refresh_token: refreshToken }
}

/**
 * 机器对机器取 token(MCP client-credentials 扩展,grant_type=client_credentials)。
 *
 * @param {string | URL} authorizationServerUrl
 * @param {{
 *   metadata?: object,
 *   clientInformation: object,
 *   scope?: string | string[],
 *   resource?: string | URL,
 *   fetchFn?: Function,
 *   timeoutMs?: number,
 * }} opts
 * @returns {Promise<object>}
 */
export async function requestClientCredentials(authorizationServerUrl, {
  metadata,
  clientInformation,
  scope,
  resource,
  fetchFn,
  timeoutMs,
} = {}) {
  const params = new URLSearchParams({ grant_type: 'client_credentials' })
  const scopeValue = scopeString(scope)
  if (scopeValue) params.set('scope', scopeValue)
  if (resource) params.set('resource', String(resource))
  return tokenRequest(authorizationServerUrl, {
    metadata,
    clientInformation,
    params,
    secrets: [],
    fetchFn,
    timeoutMs,
  })
}

/**
 * 动态客户端注册(RFC 7591)。`scope` 非空时覆盖 clientMetadata.scope,使
 * 注册时声明的 scope 与随后授权请求里的一致。
 *
 * @param {string | URL} authorizationServerUrl
 * @param {{
 *   metadata?: object,
 *   clientMetadata: object,
 *   scope?: string | string[],
 *   fetchFn?: Function,
 *   timeoutMs?: number,
 * }} opts
 * @returns {Promise<object>}  注册响应(至少含 client_id)
 */
export async function registerClient(authorizationServerUrl, {
  metadata,
  clientMetadata,
  scope,
  fetchFn,
  timeoutMs,
} = {}) {
  let url
  if (metadata) {
    if (!nonEmptyString(metadata.registration_endpoint)) throw registrationUnavailable(authorizationServerUrl)
    url = resolveEndpoint(metadata.registration_endpoint, authorizationServerUrl, '/register', 'registration_endpoint')
  } else {
    url = new URL('/register', String(authorizationServerUrl))
  }
  const body = { ...(isPlainObject(clientMetadata) ? clientMetadata : {}) }
  const scopeValue = scopeString(scope)
  if (scopeValue) body.scope = scopeValue
  const res = await sendRequest(
    resolveFetch(fetchFn),
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
    },
    timeoutMs ?? DEFAULT_TIMEOUT_MS,
  )
  if (isRedirectResponse(res)) {
    await discardBody(res)
    throw unexpectedRedirect('Client registration', res, url)
  }
  const data = await readJsonBody(res, url)
  if (!res.ok) {
    const oauthBody = isPlainObject(data) && nonEmptyString(data.error)
    // 旧版回退走的是猜出来的 /register,404/405 说明根本没有 DCR。
    if (!oauthBody && (res.status === 404 || res.status === 405)) {
      throw registrationUnavailable(authorizationServerUrl, res.status, String(url))
    }
    throw errorFromResponse('Client registration failed', res, data, url, [])
  }
  if (!isPlainObject(data) || !nonEmptyString(data.client_id)) {
    throw new OAuthError(
      `Client registration response from ${stripUrlForDisplay(url)} did not include a client_id`,
      { error: 'invalid_registration_response', status: res.status, endpoint: String(url) },
    )
  }
  return data
}

// ── 辅助 ──────────────────────────────────────────────────────────────

/**
 * token 是否即将过期(没有 expires_at 时无从判断,返回 false)。
 *
 * @param {object | null | undefined} tokens
 * @param {number} [skewMs=30000]
 * @returns {boolean}
 */
export function tokensExpiringSoon(tokens, skewMs = 30000) {
  const at = tokens?.expires_at
  if (typeof at !== 'number' || !Number.isFinite(at)) return false
  const skew = Number.isFinite(skewMs) ? skewMs : 30000
  return at - skew <= Date.now()
}

function pickCallbackParams(url) {
  const q = url.searchParams
  if (q.has('code') || q.has('error')) return q
  // response_mode=fragment 时参数在 # 后。
  const h = new URLSearchParams(url.hash.replace(/^#/, ''))
  if (h.has('code') || h.has('error')) return h
  return q
}

/**
 * 解析授权回调。接受完整回调 URL、相对 URL、query 串(可带前导 `?`)、
 * URL 或 URLSearchParams。
 *
 * @param {string | URL | URLSearchParams} input
 * @returns {{ code?: string, state?: string, error?: string, errorDescription?: string }}
 */
export function parseAuthorizationCallback(input) {
  let params
  if (input instanceof URLSearchParams) {
    params = input
  } else if (input instanceof URL) {
    params = pickCallbackParams(input)
  } else if (typeof input === 'string') {
    const s = input.trim()
    let url = null
    try { url = new URL(s) } catch { /* 不是绝对 URL */ }
    if (url) {
      params = pickCallbackParams(url)
    } else if (s.startsWith('#')) {
      params = new URLSearchParams(s.slice(1))
    } else {
      const q = s.includes('?') ? s.slice(s.indexOf('?') + 1) : s
      params = new URLSearchParams(q.split('#', 1)[0])
    }
  } else {
    throw new TypeError('parseAuthorizationCallback: expected a URL string, query string, URL or URLSearchParams')
  }
  const get = (k) => params.get(k) ?? undefined
  return {
    code: get('code'),
    state: get('state'),
    error: get('error'),
    errorDescription: get('error_description'),
  }
}

// ── auth() 编排 ───────────────────────────────────────────────────────

function normalizeAuthOptions(options) {
  const o = isPlainObject(options) ? options : {}
  if (o.serverUrl === undefined || o.serverUrl === null || o.serverUrl === '') {
    throw new TypeError('auth: options.serverUrl is required')
  }
  const serverUrl = String(o.serverUrl)
  if (!isHttpUrl(serverUrl)) throw new TypeError('auth: options.serverUrl must be an absolute http(s) URL')
  if (o.authorizationCode !== undefined && !nonEmptyString(o.authorizationCode)) {
    throw new TypeError('auth: options.authorizationCode must be a non-empty string')
  }
  return {
    serverUrl,
    // 来自 WWW-Authenticate 的非法值直接忽略,回退到 well-known 探测。
    resourceMetadataUrl: o.resourceMetadataUrl && isHttpUrl(o.resourceMetadataUrl)
      ? new URL(String(o.resourceMetadataUrl)).href
      : undefined,
    scope: scopeString(o.scope) || undefined,
    authorizationCode: o.authorizationCode,
    state: typeof o.state === 'string' ? o.state : undefined,
    fetchFn: resolveFetch(o.fetchFn),
    protocolVersion: nonEmptyString(o.protocolVersion) ? o.protocolVersion : undefined,
    timeoutMs: Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : DEFAULT_TIMEOUT_MS,
  }
}

function isCachedDiscoveryUsable(cached, canonicalServer, resourceMetadataUrl) {
  if (!isPlainObject(cached)) return false
  if (!nonEmptyString(cached.authorizationServerUrl) || !nonEmptyString(cached.resource)) return false
  let cachedServer
  try {
    cachedServer = resourceUrlFromServerUrl(cached.serverUrl)
  } catch {
    return false
  }
  if (cachedServer !== canonicalServer) return false
  // 服务器在 challenge 里指了另一份 PRM:缓存可能已过时,重新发现。
  if (resourceMetadataUrl && cached.resourceMetadataUrl !== resourceMetadataUrl) return false
  return true
}

async function resolveDiscovery(provider, { serverUrl, resourceMetadataUrl, fetchFn, protocolVersion, timeoutMs }) {
  const canonicalServer = resourceUrlFromServerUrl(serverUrl)
  const cached = typeof provider.discoveryState === 'function' ? await provider.discoveryState() : undefined
  if (isCachedDiscoveryUsable(cached, canonicalServer, resourceMetadataUrl)) return cached

  const net = { fetchFn, protocolVersion, timeoutMs }
  const found = await findProtectedResourceMetadata(serverUrl, { ...net, resourceMetadataUrl })
  let authorizationServerUrl
  let resource
  if (found) {
    const prm = found.metadata
    if (!checkResourceAllowed({ requestedResource: canonicalServer, configuredResource: prm.resource })) {
      throw new OAuthError(
        `Protected resource metadata names resource ${stripUrlForDisplay(prm.resource)}, ` +
        `which does not cover the MCP server ${stripUrlForDisplay(canonicalServer)}`,
        { error: 'invalid_resource', endpoint: found.url },
      )
    }
    authorizationServerUrl = prm.authorization_servers.find(isHttpUrl)
    // 原样发送 PRM 的 resource:URL 序列化会给无路径的标识补 `/`,精确匹配的
    // 授权服务器会因此拒绝。
    resource = prm.resource
  } else {
    // 2025-03-26 旧版服务器没有 PRM:授权服务器就在 MCP 服务器的源上。
    authorizationServerUrl = new URL(serverUrl).origin
    resource = canonicalServer
  }
  const authorizationServerMetadata = await discoverAuthorizationServerMetadata(authorizationServerUrl, net)
  const state = { serverUrl, authorizationServerUrl, resource }
  if (found) {
    state.resourceMetadataUrl = found.url
    state.resourceMetadata = found.metadata
  }
  if (authorizationServerMetadata) state.authorizationServerMetadata = authorizationServerMetadata
  if (typeof provider.saveDiscoveryState === 'function') await provider.saveDiscoveryState(state)
  return state
}

async function readClientInformation(provider) {
  const info = typeof provider.clientInformation === 'function' ? await provider.clientInformation() : undefined
  return isPlainObject(info) && nonEmptyString(info.client_id) ? info : undefined
}

function isValidClientMetadataUrl(value) {
  try {
    const u = new URL(String(value))
    return u.protocol === 'https:' && u.pathname !== '/' && u.pathname !== ''
  } catch {
    return false
  }
}

async function resolveClientInformation(provider, { authorizationServerUrl, metadata, scope, fetchFn, timeoutMs }) {
  const existing = await readClientInformation(provider)
  if (existing) return existing

  if (metadata?.client_id_metadata_document_supported === true && provider.clientMetadataUrl) {
    if (!isValidClientMetadataUrl(provider.clientMetadataUrl)) {
      throw new OAuthError(
        'clientMetadataUrl must be an https URL with a path (it is used verbatim as the client_id)',
        { error: 'invalid_client_metadata_url' },
      )
    }
    const info = { client_id: String(provider.clientMetadataUrl) }
    if (typeof provider.saveClientInformation === 'function') await provider.saveClientInformation(info)
    return info
  }

  // 有元数据却没有 registration_endpoint:不支持 DCR。没有元数据(旧版回退)
  // 时才去猜 /register。
  if (metadata && !nonEmptyString(metadata.registration_endpoint)) {
    throw registrationUnavailable(authorizationServerUrl)
  }
  if (typeof provider.saveClientInformation !== 'function') {
    // 存不下注册结果就会每次都重新注册,在授权服务器上堆积孤儿客户端。
    throw new TypeError('provider.saveClientInformation is required for dynamic client registration')
  }
  const info = await registerClient(authorizationServerUrl, {
    metadata,
    clientMetadata: provider.clientMetadata,
    scope,
    fetchFn,
    timeoutMs,
  })
  await provider.saveClientInformation(info)
  return info
}

function isRejectedClient(err) {
  return err instanceof OAuthError && (err.error === 'invalid_client' || err.error === 'unauthorized_client')
}

async function verifyCallbackState(provider, state) {
  if (state === undefined) return
  const expected = typeof provider.expectedState === 'function' ? await provider.expectedState() : undefined
  if (!nonEmptyString(expected) || expected !== state) {
    throw new OAuthError(
      'Authorization callback state does not match the pending authorization request',
      { error: 'state_mismatch' },
    )
  }
}

async function beginAuthorization(provider, { authorizationServerUrl, metadata, clientInformation, scope, resource }) {
  if (!provider.redirectUrl) throw redirectUrlMissing()
  if (typeof provider.saveCodeVerifier !== 'function' || typeof provider.redirectToAuthorization !== 'function') {
    throw new TypeError('provider.saveCodeVerifier and provider.redirectToAuthorization are required to start authorization')
  }
  const provided = typeof provider.state === 'function' ? await provider.state() : undefined
  const state = nonEmptyString(provided) ? provided : await randomToken()
  const { authorizationUrl, codeVerifier } = await startAuthorization(authorizationServerUrl, {
    metadata,
    clientInformation,
    redirectUrl: provider.redirectUrl,
    scope,
    state,
    resource,
  })
  await provider.saveCodeVerifier(codeVerifier)
  if (typeof provider.saveState === 'function') await provider.saveState(state)
  await provider.redirectToAuthorization(authorizationUrl)
  return 'REDIRECT'
}

/**
 * 尝试刷新。返回 'AUTHORIZED',或 null 表示应转入新的授权。
 */
async function refreshOrFallThrough(provider, { existingTokens, requestedScope, scope, ctx }) {
  // 只有 step-up 才带 scope:常规刷新沿用原授权范围,带上反而可能被拒。
  // challenge 里的 scope 已被现有授权覆盖时不算 step-up(普通的过期 401 也会带 scope)。
  const grantedScope = typeof existingTokens.scope === 'string' ? existingTokens.scope : undefined
  const stepUpScope = requestedScope && !(grantedScope !== undefined && scopeCovers(grantedScope, requestedScope))
    ? requestedScope
    : undefined
  let refreshed
  try {
    refreshed = await refreshAuthorization(ctx.authorizationServerUrl, {
      metadata: ctx.metadata,
      clientInformation: ctx.clientInformation,
      refreshToken: existingTokens.refresh_token,
      resource: ctx.resource,
      scope: stepUpScope ? scope : undefined,
      fetchFn: ctx.fetchFn,
      timeoutMs: ctx.timeoutMs,
    })
  } catch (err) {
    if (err instanceof OAuthError && err.error === 'invalid_grant') {
      if (typeof provider.invalidateCredentials === 'function') await provider.invalidateCredentials('tokens')
      return null
    }
    // 刷新不能扩大授权范围的服务器会回 invalid_scope:改走重新授权。
    if (err instanceof OAuthError && err.error === 'invalid_scope' && stepUpScope) return null
    throw err
  }
  // RFC 6749 §5.1:响应省略 scope 表示与请求的相同 —— step-up 时是这次发的并集,
  // 常规刷新时是原授权范围。补上它,下一次 step-up 判断才有依据。
  if (refreshed.scope === undefined) {
    const implied = stepUpScope ? scope : grantedScope
    if (implied) refreshed = { ...refreshed, scope: implied }
  }
  await provider.saveTokens(refreshed)
  // 服务器悄悄按旧范围签发(RFC 6749 §5.1 要求此时回 scope):step-up 没成,
  // 新 token 照存(旧 refresh_token 可能已轮换作废),再走重新授权。
  if (stepUpScope && typeof refreshed.scope === 'string' && !scopeCovers(refreshed.scope, stepUpScope)) {
    return null
  }
  return 'AUTHORIZED'
}

async function authOnce(provider, opts) {
  const { authorizationCode, fetchFn, timeoutMs } = opts
  const discovery = await resolveDiscovery(provider, opts)
  const { authorizationServerUrl, resource } = discovery
  const metadata = discovery.authorizationServerMetadata
  const grantType = provider.grantType === 'client_credentials' ? 'client_credentials' : 'authorization_code'

  if (metadata && grantType === 'authorization_code') assertPkceSupported(metadata, authorizationServerUrl)

  // challenge 里的 scope 是满足当前请求的权威集合;与配置的 scope 取并集,
  // 都没有时退回 PRM 的 scopes_supported,仍为空则不发 scope。
  const stepUpScope = opts.scope
  const scope = scopeString(provider.scope, stepUpScope)
    || scopeString(discovery.resourceMetadata?.scopes_supported)
    || undefined

  if (authorizationCode !== undefined) {
    await verifyCallbackState(provider, opts.state)
    // 授权码绑定在发起授权的那个客户端上,此时再注册新客户端没有意义。
    const clientInformation = await readClientInformation(provider)
    if (!clientInformation) {
      throw new OAuthError(
        'No stored OAuth client information to exchange the authorization code with; start the authorization again',
        { error: 'client_information_missing' },
      )
    }
    if (!provider.redirectUrl) throw redirectUrlMissing()
    const codeVerifier = typeof provider.codeVerifier === 'function' ? await provider.codeVerifier() : undefined
    if (!nonEmptyString(codeVerifier)) {
      throw new OAuthError(
        'No stored PKCE code verifier for this authorization; start the authorization again',
        { error: 'code_verifier_missing' },
      )
    }
    let tokens
    try {
      tokens = await exchangeAuthorization(authorizationServerUrl, {
        metadata,
        clientInformation,
        authorizationCode,
        codeVerifier,
        redirectUri: provider.redirectUrl,
        resource,
        fetchFn,
        timeoutMs,
      })
    } catch (err) {
      // 授权码已随这次请求作废,不能换个客户端重试;只清掉坏客户端,让下次重新注册。
      if (isRejectedClient(err) && typeof provider.invalidateCredentials === 'function') {
        await provider.invalidateCredentials('client')
      }
      throw err
    }
    await provider.saveTokens(tokens)
    // verifier 一次性:换完即清,缩短它在存储里的寿命。清理失败不影响结果。
    try { await provider.invalidateCredentials?.('verifier') } catch { /* 忽略 */ }
    return 'AUTHORIZED'
  }

  let restarted = false
  for (;;) {
    const stored = typeof provider.tokens === 'function' ? await provider.tokens() : undefined
    const existingTokens = isPlainObject(stored) ? stored : undefined
    // 没有可刷新的 token 又没有回调地址:注定要失败,别先去注册一个客户端。
    if (grantType === 'authorization_code' && !existingTokens?.refresh_token && !provider.redirectUrl) {
      throw redirectUrlMissing()
    }
    const clientInformation = await resolveClientInformation(provider, {
      authorizationServerUrl,
      metadata,
      scope,
      fetchFn,
      timeoutMs,
    })
    const ctx = { authorizationServerUrl, metadata, clientInformation, resource, fetchFn, timeoutMs }
    try {
      if (grantType === 'client_credentials') {
        const tokens = await requestClientCredentials(authorizationServerUrl, {
          metadata,
          clientInformation,
          scope,
          resource,
          fetchFn,
          timeoutMs,
        })
        await provider.saveTokens(tokens)
        return 'AUTHORIZED'
      }
      if (nonEmptyString(existingTokens?.refresh_token)) {
        const outcome = await refreshOrFallThrough(provider, {
          existingTokens,
          requestedScope: stepUpScope,
          scope,
          ctx,
        })
        if (outcome) return outcome
      }
    } catch (err) {
      // 客户端被授权服务器拒认(注册被删、secret 轮换):清掉客户端与 token,
      // 从注册开始重来一次;第二次仍失败就交给调用方。
      if (!restarted && isRejectedClient(err)) {
        restarted = true
        if (typeof provider.invalidateCredentials === 'function') {
          await provider.invalidateCredentials('client')
          await provider.invalidateCredentials('tokens')
        }
        continue
      }
      throw err
    }
    return beginAuthorization(provider, { authorizationServerUrl, metadata, clientInformation, scope, resource })
  }
}

// 每个 provider 一条队列:并发的 401 会同时触发 auth(),两次刷新若并行,
// 轮换型 refresh_token 会让后一次撞上 invalid_grant,进而清掉 token 逼用户重新
// 授权;两次并行的授权启动会互相覆盖 code_verifier。完全相同的并发调用直接
// 共享同一个结果。
const authQueues = new WeakMap()

function runSerialized(provider, key, task) {
  let slot = authQueues.get(provider)
  if (!slot) {
    slot = { tail: Promise.resolve(), pending: new Map() }
    authQueues.set(provider, slot)
  }
  const shared = slot.pending.get(key)
  if (shared) return shared
  const run = slot.tail.then(task)
  slot.pending.set(key, run)
  const settle = () => {
    if (slot.pending.get(key) === run) slot.pending.delete(key)
  }
  slot.tail = run.then(settle, settle)
  return run
}

/**
 * MCP 授权编排入口。
 *
 * @param {object} provider  见 provider.js `createOAuthProvider` 的返回对象契约
 * @param {{
 *   serverUrl: string | URL,
 *   resourceMetadataUrl?: string | URL,
 *   scope?: string | string[],
 *   authorizationCode?: string,
 *   state?: string,
 *   fetchFn?: Function,
 *   protocolVersion?: string,
 *   timeoutMs?: number,
 * }} options
 *   - `resourceMetadataUrl` / `scope`:取自 401 / 403 的 WWW-Authenticate
 *   - `authorizationCode`:授权回调里的 code;此时只做换码
 *   - `state`:授权回调里的 state;给出时与 `provider.expectedState()` 比对,
 *     不一致抛 `state_mismatch`(宿主应当传)
 * @returns {Promise<'AUTHORIZED' | 'REDIRECT'>}
 */
export async function auth(provider, options = {}) {
  if (!provider || typeof provider !== 'object') throw new TypeError('auth: provider must be an object')
  if (typeof provider.saveTokens !== 'function') throw new TypeError('auth: provider.saveTokens is required')
  const opts = normalizeAuthOptions(options)
  // 换码不进队列:宿主可能在 redirectToAuthorization 的回调里等用户回跳后直接
  // 换码,排队会让内外两次 auth() 互相等待。
  if (opts.authorizationCode !== undefined) return authOnce(provider, opts)
  const key = [
    resourceUrlFromServerUrl(opts.serverUrl),
    opts.resourceMetadataUrl ?? '',
    opts.scope ?? '',
  ].join('\n')
  return runSerialized(provider, key, () => authOnce(provider, opts))
}
