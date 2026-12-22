/**
 * 测试用的 fetch 替身:按 `"METHOD url"` 精确路由,记录每一次调用。
 * 未配置的路由回 404,与真实服务器"没有这个端点"一致。
 */

export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

export function text(status, body, headers = {}) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain', ...headers } })
}

/**
 * @param {Record<string, ((call: object) => Response | Promise<Response>) | undefined>} routes
 */
export function createFakeFetch(routes = {}) {
  const calls = []
  const fetchFn = async (url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase()
    const call = {
      url: String(url),
      method,
      headers: new Headers(init.headers ?? {}),
      body: init.body,
      init,
    }
    calls.push(call)
    const handler = routes[`${method} ${call.url}`]
    if (!handler) return text(404, 'not found')
    return handler(call)
  }
  return {
    fetchFn,
    calls,
    /** 只看某个 METHOD+url 的调用 */
    callsTo(method, url) {
      return calls.filter((c) => c.method === method && c.url === url)
    },
  }
}

export function formOf(call) {
  return Object.fromEntries(new URLSearchParams(String(call.body ?? '')))
}
