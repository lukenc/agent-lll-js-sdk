/**
 * PKCE(RFC 7636)与随机串。
 *
 * 只用 WebCrypto:浏览器直接有 `globalThis.crypto`;Node 18 默认没有全局
 * crypto,才动态加载 `node:crypto` 的 webcrypto —— 顶层静态 import 会让
 * 浏览器打包失败。
 */

let nodeCryptoPromise = null

/** @returns {Promise<Crypto>} */
export async function getWebCrypto() {
  const g = globalThis.crypto
  if (g && g.subtle && typeof g.getRandomValues === 'function') return g
  if (!nodeCryptoPromise) {
    nodeCryptoPromise = import('node:crypto')
      .then((m) => m.webcrypto)
      .catch(() => null)
  }
  const wc = await nodeCryptoPromise
  if (!wc || !wc.subtle) {
    // 浏览器里非安全上下文(纯 http 且非 localhost)拿不到 crypto.subtle。
    throw new Error('WebCrypto is not available; OAuth PKCE requires a secure context (https or localhost)')
  }
  return wc
}

/**
 * base64url 无填充(RFC 4648 §5)。不用 Buffer,浏览器同样可用。
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function base64UrlEncode(bytes) {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * 生成 base64url 随机串(用作 OAuth `state`)。
 *
 * @param {number} [bytes=32]  随机字节数
 * @returns {Promise<string>}
 */
export async function randomToken(bytes = 32) {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > 1024) {
    throw new RangeError('randomToken: bytes must be an integer between 1 and 1024')
  }
  const wc = await getWebCrypto()
  return base64UrlEncode(wc.getRandomValues(new Uint8Array(bytes)))
}

/**
 * S256 challenge:base64url(SHA-256(ASCII(verifier)))。
 *
 * @param {string} verifier
 * @returns {Promise<string>}
 */
export async function computeCodeChallenge(verifier) {
  const wc = await getWebCrypto()
  const digest = await wc.subtle.digest('SHA-256', new TextEncoder().encode(String(verifier)))
  return base64UrlEncode(new Uint8Array(digest))
}

/**
 * 生成一对 PKCE 参数。
 *
 * verifier 取 48 个随机字节的 base64url:恰好 64 字符,字符集
 * `[A-Za-z0-9-_]` 是 RFC 7636 unreserved 集合的子集,且每个字符均匀分布
 * (按字节取模会有偏差,这里不需要拒绝采样)。
 *
 * @returns {Promise<{ verifier: string, challenge: string, method: 'S256' }>}
 */
export async function generatePkce() {
  const wc = await getWebCrypto()
  const verifier = base64UrlEncode(wc.getRandomValues(new Uint8Array(48)))
  const challenge = await computeCodeChallenge(verifier)
  return { verifier, challenge, method: 'S256' }
}
