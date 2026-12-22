/**
 * HTTP 类传输(Streamable HTTP / legacy SSE)共用的请求头与鉴权逻辑。
 *
 * 三件事:
 *   1. `headers` 可以是对象,也可以是 `() => object | Promise<object>` —— 每次请求现取,
 *      宿主自己管 token 时不用重连就能换新;
 *   2. 配了 `authProvider`(见 `../auth/provider.js` 的契约)时,每次请求带上
 *      `Authorization: Bearer <access_token>`,快过期且有 refresh_token 就先刷新;
 *   3. 收到 401,或 403 + `error="insufficient_scope"`(追加授权)时,按
 *      `WWW-Authenticate` 走一遍 OAuth:能静默拿到新 token(刷新 / client_credentials)
 *      就让调用方重试一次;需要用户去浏览器授权时抛 `MCPAuthRequiredError`,
 *      其中带着授权页地址。
 *
 * OAuth 实现按需动态加载:只连不需要鉴权的服务端时不会加载它。
 */

import { MCPAuthRequiredError } from '../errors.js'

/**
 * @param {{
 *   url: string,
 *   headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>),
 *   authProvider?: object,
 *   fetchFn?: typeof fetch,
 * }} options
 */
export function createHttpAuth({ url, headers, authProvider, fetchFn }) {
  const provider = authProvider && typeof authProvider === 'object' ? authProvider : null
  /** 正在进行的鉴权流程:并发请求同时 401 时只跑一遍。 */
  let inflight = null

  async function loadAuth() {
    return import('../auth/index.js')
  }

  /**
   * 生成本次请求的头。`extra` 是传输层自己的头(Content-Type / Accept / 会话头),
   * 用户头先放、传输头后放 —— 协议必需的头不允许被用户覆盖。
   *
   * @param {Record<string, string>} extra
   * @returns {Promise<Headers>}
   */
  async function buildHeaders(extra = {}) {
    const out = new Headers()
    const user = typeof headers === 'function' ? await headers() : headers
    if (user && typeof user === 'object') {
      for (const [k, v] of Object.entries(user)) {
        if (v !== undefined && v !== null) out.set(k, String(v))
      }
    }
    if (provider) {
      const token = await currentAccessToken()
      if (token) out.set('Authorization', `Bearer ${token}`)
    }
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== null) out.set(k, String(v))
    }
    return out
  }

  async function currentAccessToken() {
    let tokens = await provider.tokens?.()
    if (tokens?.refresh_token) {
      const { tokensExpiringSoon } = await loadAuth()
      if (tokensExpiringSoon(tokens)) {
        try {
          await runAuth({})
          tokens = await provider.tokens?.()
        } catch {
          // 预刷新失败不在这里报:带着旧 token 发出去,401 会走正式的挑战流程。
        }
      }
    }
    return tokens?.access_token
  }

  /**
   * 跑一次 `auth()`;并发调用复用同一个 Promise。
   *
   * @param {{ resourceMetadataUrl?: string, scope?: string }} hint
   * @returns {Promise<'AUTHORIZED' | 'REDIRECT'>}
   */
  function runAuth(hint) {
    if (inflight) return inflight
    inflight = (async () => {
      const { auth } = await loadAuth()
      return auth(provider, {
        serverUrl: url,
        resourceMetadataUrl: hint.resourceMetadataUrl,
        scope: hint.scope,
        fetchFn,
      })
    })().finally(() => { inflight = null })
    return inflight
  }

  /**
   * 判断响应是否是鉴权挑战。
   *
   * @param {Response} response
   * @returns {Promise<null | { reason: 'unauthorized' | 'insufficient_scope', resourceMetadataUrl?: string, scope?: string }>}
   */
  async function readChallenge(response) {
    if (response.status !== 401 && response.status !== 403) return null
    const raw = response.headers.get('www-authenticate')
    const { parseWWWAuthenticate } = await loadAuth()
    const parsed = parseWWWAuthenticate(raw)
    const params = parsed?.params ?? {}
    if (response.status === 403) {
      // 403 只有 insufficient_scope 才是"可以通过追加授权解决"的;其他 403 是真拒绝。
      if (params.error !== 'insufficient_scope') return null
      return { reason: 'insufficient_scope', resourceMetadataUrl: params.resource_metadata, scope: params.scope }
    }
    return { reason: 'unauthorized', resourceMetadataUrl: params.resource_metadata, scope: params.scope }
  }

  /**
   * 处理一次鉴权挑战。返回 `true` 表示已拿到可用凭据、调用方应重试一次;
   * 需要用户介入时抛 `MCPAuthRequiredError`。
   *
   * @param {{ reason: string, resourceMetadataUrl?: string, scope?: string }} challenge
   * @returns {Promise<true>}
   */
  async function handleChallenge(challenge) {
    if (!provider) {
      throw new MCPAuthRequiredError({ serverUrl: url, reason: challenge.reason, scope: challenge.scope })
    }
    const outcome = await runAuth(challenge)
    if (outcome === 'AUTHORIZED') return true
    throw new MCPAuthRequiredError({
      serverUrl: url,
      reason: challenge.reason,
      scope: challenge.scope,
      authorizationUrl: provider.lastAuthorizationUrl ?? undefined,
    })
  }

  return {
    enabled: Boolean(provider),
    buildHeaders,
    readChallenge,
    handleChallenge,
  }
}

/**
 * 把一个 fetch 响应体读完丢掉,释放 keep-alive 连接;失败无所谓。
 *
 * @param {Response} response
 */
export async function drainResponse(response) {
  try {
    if (response && typeof response.arrayBuffer === 'function') await response.arrayBuffer()
  } catch {
    // best-effort
  }
}
