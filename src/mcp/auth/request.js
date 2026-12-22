/**
 * OAuth 模块内部共用的 HTTP 小工具(不对外导出)。
 *
 * 所有请求都经 `sendRequest`:统一加超时、把网络层异常映射成 `OAuthError`
 * (`network_error` / `timeout`),错误里只留去掉 query 的端点。
 */

import { OAuthError, stripUrlForDisplay } from './errors.js'

export const DEFAULT_TIMEOUT_MS = 15000

/**
 * 取得可调用的 fetch。默认值包一层箭头函数而不是直接返回 `globalThis.fetch`:
 * 浏览器里把 fetch 当作别的对象的方法调用会抛 "Illegal invocation"。
 *
 * @param {Function | undefined} fetchFn
 * @returns {(input: string, init?: object) => Promise<Response>}
 */
export function resolveFetch(fetchFn) {
  if (typeof fetchFn === 'function') return fetchFn
  if (typeof globalThis.fetch !== 'function') {
    throw new TypeError('fetch is not available in this runtime; pass options.fetchFn')
  }
  return (input, init) => globalThis.fetch(input, init)
}

function timeoutSignal(timeoutMs) {
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) return undefined
  // 老运行时没有 AbortSignal.timeout:退化为不设超时,而不是拒绝工作。
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return undefined
  return AbortSignal.timeout(timeoutMs)
}

/**
 * 把 fetch / 读 body 抛出的异常映射为 OAuthError。
 *
 * @param {unknown} err
 * @param {string | URL} url
 * @returns {OAuthError}
 */
export function transportError(err, url) {
  const endpoint = stripUrlForDisplay(url)
  const name = err && typeof err === 'object' ? err.name : undefined
  const causeName = err && typeof err === 'object' && err.cause && typeof err.cause === 'object'
    ? err.cause.name
    : undefined
  if (name === 'TimeoutError' || causeName === 'TimeoutError') {
    return new OAuthError(`Request to ${endpoint} timed out`, {
      error: 'timeout',
      endpoint,
      cause: err instanceof Error ? err : undefined,
    })
  }
  return new OAuthError(`Network error contacting ${endpoint}`, {
    error: 'network_error',
    endpoint,
    cause: err instanceof Error ? err : undefined,
  })
}

/**
 * 发一次请求;网络失败抛 OAuthError,HTTP 状态码由调用方自行判断。
 *
 * @param {Function} fetchFn  已经过 resolveFetch
 * @param {string | URL} url
 * @param {object} init
 * @param {number} [timeoutMs]
 * @returns {Promise<Response>}
 */
export async function sendRequest(fetchFn, url, init, timeoutMs) {
  const signal = timeoutSignal(timeoutMs)
  try {
    return await fetchFn(String(url), signal ? { ...init, signal } : init)
  } catch (err) {
    throw transportError(err, url)
  }
}

/**
 * 读 body 并尝试 JSON.parse;不是 JSON 返回 undefined(SPA 兜底路由常对任意
 * 路径回 200 + HTML,不能当成协议错误)。读 body 本身失败(超时/断连)才抛。
 *
 * @param {Response} res
 * @param {string | URL} url
 * @returns {Promise<unknown>}
 */
export async function readJsonBody(res, url) {
  let text
  try {
    text = await res.text()
  } catch (err) {
    throw transportError(err, url)
  }
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** 不需要的响应体主动取消,避免 Node 侧连接被挂住。 */
export async function discardBody(res) {
  try {
    await res?.body?.cancel?.()
  } catch {
    /* 已消费或不支持 cancel —— 无影响 */
  }
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * POST 请求不跟随重定向:307/308 会把带 client_secret / code_verifier 的 body
 * 原样转发到新地址,跨源时等于把凭据交给第三方。
 */
export function isRedirectResponse(res) {
  return res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)
}
