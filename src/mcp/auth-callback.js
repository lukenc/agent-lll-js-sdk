/**
 * 本机回环 OAuth 回调接收器(Node 专用,`node:http` 动态加载)。
 *
 * CLI / 桌面宿主没有自己的 Web 页面接授权回调,就在 127.0.0.1 上临时起一个监听,
 * 把它的地址当 `redirect_uri`(OAuth 2.1 允许回环地址用任意端口)。用户在浏览器里
 * 点完"允许",授权服务器把浏览器重定向回来,这里拿到 `code` / `state`。
 *
 * ```js
 * const cb = await createLoopbackOAuthCallback()
 * const provider = createOAuthProvider({ redirectUrl: cb.redirectUrl, onAuthorizationUrl: openBrowser })
 * // ... 连接时抛 MCPAuthRequiredError 后:
 * const callbackUrl = await cb.waitForCallback()
 * await finishMcpAuth({ url, authProvider: provider, callbackUrl })
 * ```
 */

/**
 * @param {{ port?: number, host?: string, path?: string, successHtml?: string }} [options]
 * @returns {Promise<{ redirectUrl: string, waitForCallback: (opts?: { timeoutMs?: number, signal?: AbortSignal }) => Promise<string>, close: () => Promise<void> }>}
 */
export async function createLoopbackOAuthCallback(options = {}) {
  const { createServer } = await import('node:http')
  const host = options.host ?? '127.0.0.1'
  const path = options.path ?? '/callback'
  const successHtml = options.successHtml ?? DEFAULT_SUCCESS_HTML

  /** 已到达但还没人取走的回调(按到达顺序)。 */
  const arrived = []
  /** 正在等的调用方。 */
  const waiters = []

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${host}`)
    if (url.pathname !== path) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not found')
      return
    }
    const full = `http://${req.headers.host ?? host}${url.pathname}${url.search}`
    const ok = !url.searchParams.has('error')
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(ok ? successHtml : DEFAULT_ERROR_HTML)
    const waiter = waiters.shift()
    if (waiter) waiter.resolve(full)
    else arrived.push(full)
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.unref?.()
  const { port } = server.address()
  const redirectUrl = `http://${host}:${port}${path}`

  return {
    redirectUrl,
    waitForCallback({ timeoutMs = 5 * 60 * 1000, signal } = {}) {
      if (arrived.length > 0) return Promise.resolve(arrived.shift())
      return new Promise((resolve, reject) => {
        const entry = {
          resolve: (v) => { cleanup(); resolve(v) },
          reject: (e) => { cleanup(); reject(e) },
        }
        const timer = setTimeout(() => entry.reject(new Error('timed out waiting for the OAuth callback')), timeoutMs)
        const onAbort = () => {
          const err = new Error('aborted')
          err.name = 'AbortError'
          entry.reject(err)
        }
        function cleanup() {
          clearTimeout(timer)
          signal?.removeEventListener?.('abort', onAbort)
          const i = waiters.indexOf(entry)
          if (i !== -1) waiters.splice(i, 1)
        }
        signal?.addEventListener?.('abort', onAbort, { once: true })
        waiters.push(entry)
      })
    },
    close() {
      for (const w of waiters.splice(0)) w.reject(new Error('OAuth callback listener closed'))
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

const DEFAULT_SUCCESS_HTML = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>授权完成</title>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.6">
<h1 style="font-size:1.25rem">授权完成</h1><p>可以关闭这个页面，回到应用继续。</p></body></html>`

const DEFAULT_ERROR_HTML = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>未授权</title>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.6">
<h1 style="font-size:1.25rem">没有完成授权</h1><p>可以关闭这个页面，回到应用重试。</p></body></html>`


// 文件型 token 存储已移到 `storage.js`(与其它环境适配器放在一起),这里保留导出以免破坏引用。
export { createFileAuthStorage } from './auth/storage.js'
