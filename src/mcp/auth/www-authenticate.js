/**
 * `WWW-Authenticate` 解析(RFC 9110 §11.6.1 / RFC 6750 §3)。
 *
 * 服务端 401 / 403 的 challenge 里携带 `resource_metadata`(RFC 9728 §5.1)
 * 与 `scope`、`error`。正则逐字段抠取在三种情况下会错:引号内含逗号、
 * 反斜杠转义、同一个头里有多个 challenge(Node / fetch 会把多个
 * `WWW-Authenticate` 头用 ", " 合并)。所以这里按语法逐字符扫描。
 *
 * 语法要点:
 *   challenge  = auth-scheme [ 1*SP ( token68 / #auth-param ) ]
 *   auth-param = token BWS "=" BWS ( token / quoted-string )
 * 逗号既分隔参数也分隔 challenge:逗号后是 `name =` 就是参数,
 * 否则是新的 scheme。
 */

const TCHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/
const TOKEN68 = /[A-Za-z0-9\-._~+/]+=*/y

function isWs(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
}

/**
 * 解析出头里的全部 challenge。
 *
 * @param {string | string[] | null | undefined} headerValue
 * @returns {Array<{ scheme: string, params: Record<string, string>, token68?: string }>}
 */
export function parseAuthChallenges(headerValue) {
  const s = Array.isArray(headerValue) ? headerValue.join(', ') : headerValue
  if (typeof s !== 'string') return []
  const n = s.length
  const out = []
  let current = null
  let i = 0

  const skipWs = () => { while (i < n && isWs(s[i])) i++ }
  const readToken = () => {
    const start = i
    while (i < n && TCHAR.test(s[i])) i++
    return s.slice(start, i)
  }
  const readQuoted = () => {
    i++ // 开引号
    let v = ''
    while (i < n) {
      const ch = s[i]
      if (ch === '\\' && i + 1 < n) { v += s[i + 1]; i += 2; continue }
      if (ch === '"') { i++; return v }
      v += ch
      i++
    }
    return v // 未闭合:取到结尾,宽容处理
  }
  // 不合规但常见:未加引号的 URL 值。读到逗号或空白为止。
  const readBare = () => {
    const start = i
    while (i < n && s[i] !== ',' && !isWs(s[i])) i++
    return s.slice(start, i)
  }

  while (i < n) {
    skipWs()
    if (i >= n) break
    if (s[i] === ',') { i++; continue }
    const name = readToken()
    if (!name) { i++; continue } // 非法字符:跳过一个,继续扫描
    const afterName = i
    skipWs()
    if (s[i] === '=') {
      i++
      skipWs()
      const value = s[i] === '"' ? readQuoted() : readBare()
      if (current) {
        const key = name.toLowerCase()
        // RFC 要求参数名不重复;重复时以第一个为准,不让后来者覆盖。
        if (!Object.prototype.hasOwnProperty.call(current.params, key)) current.params[key] = value
      }
      continue
    }
    current = { scheme: name.toLowerCase() === 'bearer' ? 'Bearer' : name, params: {} }
    out.push(current)
    i = afterName
    if (i < n && isWs(s[i])) {
      skipWs()
      TOKEN68.lastIndex = i
      const m = TOKEN68.exec(s)
      if (m) {
        let k = i + m[0].length
        while (k < n && isWs(s[k])) k++
        // token68 之后只能是结尾或逗号;`realm="x"` 这类会在 `=` 后接值,不满足。
        if (k >= n || s[k] === ',') {
          current.token68 = m[0]
          i = k
        }
      }
    }
  }
  return out
}

/**
 * 取 Bearer challenge;没有 Bearer 时退回第一个 challenge。
 *
 * @param {string | string[] | null | undefined} headerValue
 * @returns {null | { scheme: string, params: Record<string, string>, token68?: string }}
 *   params 的键已小写:realm / resource_metadata / scope / error / error_description / ...
 */
export function parseWWWAuthenticate(headerValue) {
  const challenges = parseAuthChallenges(headerValue)
  if (challenges.length === 0) return null
  return challenges.find((c) => c.scheme === 'Bearer') ?? challenges[0]
}
