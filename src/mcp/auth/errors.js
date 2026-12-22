/**
 * MCP OAuth 错误类。
 *
 * 与 `../errors.js` 同一纪律:构造函数只接收白名单标量字段,绝不接收原始
 * options / 请求体 —— 否则 client_secret、token、授权码、code_verifier 会顺着
 * `err.message` 或可枚举字段漏进日志。调用方拼 message 时同样只用端点(去掉
 * query)与错误码,不拼任何凭据。
 */

/**
 * 把 URL 收敛成 `scheme://host/path`:去掉 userinfo、query、fragment。
 * MCP 端点常把 API Key 放在 query 里,错误信息里只留能定位问题的部分。
 *
 * @param {string | URL} url
 * @returns {string}
 */
export function stripUrlForDisplay(url) {
  const raw = String(url ?? '')
  try {
    const u = new URL(raw)
    return `${u.protocol}//${u.host}${u.pathname}`
  } catch {
    return raw.split(/[?#]/, 1)[0]
  }
}

/**
 * OAuth 流程中的失败:授权服务器返回的标准错误(`invalid_grant` 等),
 * 以及本地判定的失败(`pkce_not_supported`、`invalid_resource`、
 * `client_registration_unavailable`、`network_error`、`timeout` 等)。
 */
export class OAuthError extends Error {
  /**
   * @param {string} message  人类可读描述,调用方保证不含凭据
   * @param {{
   *   error?: string,
   *   errorDescription?: string,
   *   status?: number,
   *   endpoint?: string,
   *   cause?: Error,
   * }} [fields]
   *   - `error`: OAuth 错误码或本地错误码
   *   - `errorDescription`: 服务器给的 error_description(已脱敏)
   *   - `status`: HTTP 状态码
   *   - `endpoint`: 出错的端点;构造时再去一次 query,防调用方漏剥
   *   - `cause`: 仅接受 Error 实例(网络层原始错误),便于诊断 ECONNREFUSED 之类
   */
  constructor(message, fields = {}) {
    const f = fields && typeof fields === 'object' ? fields : {}
    super(
      String(message ?? 'OAuth error'),
      f.cause instanceof Error ? { cause: f.cause } : undefined,
    )
    this.name = 'OAuthError'
    this.error = typeof f.error === 'string' && f.error ? f.error : 'unknown_error'
    if (typeof f.errorDescription === 'string') this.errorDescription = f.errorDescription
    if (Number.isInteger(f.status)) this.status = f.status
    if (typeof f.endpoint === 'string' && f.endpoint) this.endpoint = stripUrlForDisplay(f.endpoint)
  }
}
