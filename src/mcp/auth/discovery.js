/**
 * MCP 授权发现:受保护资源元数据(RFC 9728)→ 授权服务器元数据
 * (RFC 8414 / OpenID Connect Discovery 1.0),以及资源标识(RFC 8707)。
 *
 * 候选 URL 逐个尝试的规则(PRM 与 AS 共用):
 *   - 2xx 且是可用的 JSON 文档 → 采用
 *   - 2xx 但不是 JSON / 缺必填字段 → 视为"此处没有",试下一个
 *     (SPA 兜底路由会对任意路径回 200 + HTML)
 *   - 4xx → 试下一个。不只认 404:把所有路由都挡在鉴权后面的网关会对
 *     well-known 回 401/403,参考实现同样按 4xx 继续
 *   - 5xx → 抛 OAuthError(`metadata_discovery_failed`),服务端故障不应被
 *     静默降级成"没有元数据"
 *   - 网络错误 → 试下一个;全部候选都是网络错误才抛(`network_error`)
 *   - 超时 → 立即抛:同一主机上的下一个路径大概率同样挂起
 */

import { OAuthError, stripUrlForDisplay } from './errors.js'
import {
  DEFAULT_TIMEOUT_MS,
  discardBody,
  isPlainObject,
  readJsonBody,
  resolveFetch,
  sendRequest,
} from './request.js'

function isHttpUrl(value) {
  try {
    const u = new URL(String(value))
    return u.protocol === 'https:' || u.protocol === 'http:'
  } catch {
    return false
  }
}

function trimTrailingSlash(pathname) {
  return pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
}

/**
 * MCP 服务器 URL → 规范资源标识(RFC 8707 §2 / MCP 规范 "Canonical Server URI")。
 *
 * - scheme、host 小写,默认端口省略(交给 URL 解析器完成)
 * - 去掉 fragment、userinfo 与 query:RFC 8707 要求不含 fragment、建议不含
 *   query;MCP 端点常把 API Key 放 query 里,带上就会把它发给授权服务器
 * - 路径保留;仅当路径恰好是 `/` 时去掉,与规范推荐的无尾斜杠形式一致
 *
 * @param {string | URL} serverUrl
 * @returns {string}
 */
export function resourceUrlFromServerUrl(serverUrl) {
  const u = new URL(String(serverUrl))
  if (u.pathname === '/' || u.pathname === '') return `${u.protocol}//${u.host}`
  return `${u.protocol}//${u.host}${u.pathname}`
}

/**
 * PRM 声明的 `resource` 是否覆盖当前要访问的 MCP 服务器:同源,且 PRM 路径是
 * 服务器路径的前缀(按路径段比较,`/api` 不覆盖 `/api123`)。
 *
 * @param {{ requestedResource: string | URL, configuredResource: string | URL }} args
 *   - requestedResource: 由服务器 URL 得出的资源标识
 *   - configuredResource: PRM 里的 `resource`
 * @returns {boolean}
 */
export function checkResourceAllowed({ requestedResource, configuredResource } = {}) {
  let requested
  let configured
  try {
    requested = new URL(String(requestedResource))
    configured = new URL(String(configuredResource))
  } catch {
    return false
  }
  if (requested.origin !== configured.origin) return false
  // 两边都补成以 `/` 结尾再比前缀,才是"按段"比较。
  const req = requested.pathname.endsWith('/') ? requested.pathname : `${requested.pathname}/`
  const conf = configured.pathname.endsWith('/') ? configured.pathname : `${configured.pathname}/`
  return req.startsWith(conf)
}

/**
 * PRM 候选 URL,按尝试顺序:
 *   1. WWW-Authenticate 给出的 `resource_metadata`(若有且是 http(s) URL)
 *   2. `<origin>/.well-known/oauth-protected-resource<path>`(路径非 `/` 时)
 *   3. `<origin>/.well-known/oauth-protected-resource`
 *
 * @param {string | URL} serverUrl
 * @param {string | URL} [resourceMetadataUrl]
 * @returns {string[]}
 */
export function protectedResourceMetadataUrls(serverUrl, resourceMetadataUrl) {
  const u = new URL(String(serverUrl))
  const out = []
  if (resourceMetadataUrl && isHttpUrl(resourceMetadataUrl)) {
    out.push(new URL(String(resourceMetadataUrl)).href)
  }
  const path = trimTrailingSlash(u.pathname)
  if (path) {
    const suffixed = new URL(`/.well-known/oauth-protected-resource${path}`, u.origin)
    // RFC 9728 §3.1:资源标识里的 query 随路径一起保留(同源请求,不外泄)。
    suffixed.search = u.search
    out.push(suffixed.href)
  }
  out.push(new URL('/.well-known/oauth-protected-resource', u.origin).href)
  return [...new Set(out)]
}

/**
 * 授权服务器元数据候选 URL(MCP 2025-11-25 "Authorization Server Metadata Discovery"):
 *   issuer 带路径(如 /tenant1):
 *     1. /.well-known/oauth-authorization-server/tenant1
 *     2. /.well-known/openid-configuration/tenant1
 *     3. /tenant1/.well-known/openid-configuration
 *   issuer 不带路径:
 *     1. /.well-known/oauth-authorization-server
 *     2. /.well-known/openid-configuration
 *
 * @param {string | URL} issuerUrl
 * @returns {string[]}
 */
export function authorizationServerMetadataUrls(issuerUrl) {
  const u = new URL(String(issuerUrl))
  const path = trimTrailingSlash(u.pathname)
  if (!path) {
    return [
      new URL('/.well-known/oauth-authorization-server', u.origin).href,
      new URL('/.well-known/openid-configuration', u.origin).href,
    ]
  }
  return [
    new URL(`/.well-known/oauth-authorization-server${path}`, u.origin).href,
    new URL(`/.well-known/openid-configuration${path}`, u.origin).href,
    new URL(`${path}/.well-known/openid-configuration`, u.origin).href,
  ]
}

/**
 * GET 一个元数据候选。
 *
 * @returns {Promise<{ kind: 'document', doc: object } | { kind: 'absent' } | { kind: 'network', error: OAuthError }>}
 */
async function fetchMetadataCandidate(url, { fetchFn, protocolVersion, timeoutMs }) {
  const baseHeaders = { Accept: 'application/json' }
  const headers = protocolVersion
    ? { ...baseHeaders, 'MCP-Protocol-Version': String(protocolVersion) }
    : baseHeaders
  let res
  try {
    res = await sendRequest(fetchFn, url, { method: 'GET', headers }, timeoutMs)
  } catch (err) {
    if (!(err instanceof OAuthError) || err.error !== 'network_error') throw err
    if (!protocolVersion) return { kind: 'network', error: err }
    // 浏览器里 MCP-Protocol-Version 这种自定义头会触发 CORS 预检;
    // 预检不放行时表现为网络错误,去掉它再试一次。
    try {
      res = await sendRequest(fetchFn, url, { method: 'GET', headers: baseHeaders }, timeoutMs)
    } catch (err2) {
      if (err2 instanceof OAuthError && err2.error === 'network_error') return { kind: 'network', error: err2 }
      throw err2
    }
  }
  if (res.ok) {
    const doc = await readJsonBody(res, url)
    return isPlainObject(doc) ? { kind: 'document', doc } : { kind: 'absent' }
  }
  await discardBody(res)
  if (res.status >= 500) {
    throw new OAuthError(
      `Metadata discovery failed: HTTP ${res.status} from ${stripUrlForDisplay(url)}`,
      { error: 'metadata_discovery_failed', status: res.status, endpoint: String(url) },
    )
  }
  return { kind: 'absent' }
}

async function probeCandidates(urls, accept, net, what) {
  let networkFailures = 0
  let lastNetworkError = null
  for (const url of urls) {
    const r = await fetchMetadataCandidate(url, net)
    if (r.kind === 'network') {
      networkFailures++
      lastNetworkError = r.error
      continue
    }
    if (r.kind === 'document') {
      const metadata = accept(r.doc)
      if (metadata) return { metadata, url }
    }
  }
  if (urls.length > 0 && networkFailures === urls.length) {
    throw new OAuthError(
      `Could not reach any ${what} endpoint (last tried ${stripUrlForDisplay(urls[urls.length - 1])})`,
      { error: 'network_error', endpoint: urls[urls.length - 1], cause: lastNetworkError ?? undefined },
    )
  }
  return undefined
}

function normalizeNet(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  return {
    fetchFn: resolveFetch(o.fetchFn),
    protocolVersion: typeof o.protocolVersion === 'string' && o.protocolVersion ? o.protocolVersion : undefined,
    timeoutMs: Number.isFinite(o.timeoutMs) ? o.timeoutMs : DEFAULT_TIMEOUT_MS,
  }
}

// PRM 可用的条件:有 `resource`,且 `authorization_servers` 至少一个可解析的 URL。
// 缺 authorization_servers 的文档对客户端没有用处(不知道去哪授权),按"此处
// 没有"处理并继续下一个候选;全部不可用则返回 undefined,由调用方走旧版回退。
function acceptProtectedResourceMetadata(doc) {
  if (typeof doc.resource !== 'string' || !doc.resource) return undefined
  if (!Array.isArray(doc.authorization_servers)) return undefined
  if (!doc.authorization_servers.some(isHttpUrl)) return undefined
  return doc
}

function acceptAuthorizationServerMetadata(doc) {
  const hasEndpoint = (typeof doc.authorization_endpoint === 'string' && doc.authorization_endpoint)
    || (typeof doc.token_endpoint === 'string' && doc.token_endpoint)
  return hasEndpoint ? doc : undefined
}

/**
 * 与 `discoverProtectedResourceMetadata` 相同,但同时返回命中的 URL,供
 * `auth()` 缓存发现结果时记录。
 *
 * @returns {Promise<{ metadata: object, url: string } | undefined>}
 */
export async function findProtectedResourceMetadata(serverUrl, opts = {}) {
  const urls = protectedResourceMetadataUrls(serverUrl, opts?.resourceMetadataUrl)
  return probeCandidates(urls, acceptProtectedResourceMetadata, normalizeNet(opts), 'protected resource metadata')
}

/**
 * 发现 MCP 服务器的受保护资源元数据(RFC 9728)。
 *
 * @param {string | URL} serverUrl
 * @param {{
 *   resourceMetadataUrl?: string | URL,
 *   fetchFn?: Function,
 *   protocolVersion?: string,
 *   timeoutMs?: number,
 * }} [opts]
 * @returns {Promise<object | undefined>}  找不到可用文档时 undefined
 */
export async function discoverProtectedResourceMetadata(serverUrl, opts = {}) {
  const found = await findProtectedResourceMetadata(serverUrl, opts)
  return found?.metadata
}

/**
 * 发现授权服务器元数据(RFC 8414 / OIDC Discovery),按规范顺序尝试。
 *
 * @param {string | URL} issuerUrl
 * @param {{ fetchFn?: Function, protocolVersion?: string, timeoutMs?: number }} [opts]
 * @returns {Promise<object | undefined>}
 */
export async function discoverAuthorizationServerMetadata(issuerUrl, opts = {}) {
  const urls = authorizationServerMetadataUrls(issuerUrl)
  const found = await probeCandidates(
    urls,
    acceptAuthorizationServerMetadata,
    normalizeNet(opts),
    'authorization server metadata',
  )
  return found?.metadata
}
