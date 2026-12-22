/**
 * MCP Streamable HTTP Transport —— 单端点 POST + 可选 SSE 响应流,对齐 MCP 2025-11-25。
 *
 * ## 消息流
 *
 * - 每条 client → server 消息是一次独立的 `POST <url>`;响应三种合法形态:
 *   1. `application/json`:一条 JSON-RPC 消息;
 *   2. `text/event-stream`:SSE 流,承载本次请求的响应,以及服务端借这条流发来的
 *      相关请求 / 通知(进度、日志、sampling、elicitation …);
 *   3. `202 Accepted` 空体:对通知 / 响应的确认。
 * - `notifications/initialized` 发送成功后,再开一条 `GET <url>` 的**独立 SSE 流**,
 *   接收与任何请求都无关的服务端消息(`tools/list_changed` 等)。服务端回 405 表示
 *   不提供,安静放弃;流断开按退避重连。没有这条流,服务端在请求之外推的通知全部丢失。
 *
 * ## 断点续传(规范 "Resumability and Redelivery")
 *
 * SSE 事件带 `id` 时记下最后一个。请求对应的流在收到响应**之前**断开(网络抖动,或
 * 2025-11-25 允许的"服务端主动断流、客户端轮询"),就带 `Last-Event-ID` 发 `GET` 续上
 * 那条流,间隔优先用服务端 `retry:` 给的值。独立 GET 流重连同样带 `Last-Event-ID`。
 * 只有 `data` 为空的事件(服务端的"预热"事件)只记 id,不当消息解析。
 *
 * ## 会话
 *
 * `initialize` 响应头里的 `MCP-Session-Id` 记下,之后所有请求都带上它和协商出的
 * `MCP-Protocol-Version`;`close()` 尽力发 `DELETE` 结束会话。带着会话 id 的请求收到
 * **404** 表示会话已失效:清掉会话 id、停掉独立流,抛 `code === 'MCP_SESSION_EXPIRED'`
 * 的错误 —— 不关闭传输,由 `MCP_Client` 重新 `initialize` 后重发(规范要求)。
 *
 * ## 鉴权
 *
 * 见 `./http-auth.js`:`headers` 可为函数;`authProvider` 时自动带 Bearer、401 / 403
 * `insufficient_scope` 走 OAuth,需要用户授权时抛 `MCPAuthRequiredError`(不关闭传输)。
 *
 * ## 错误分类
 *
 * - fetch 抛错(DNS / 网络)→ `onError({ kind: 'transport_error' })` + `fireClose`,并重抛;
 * - 其他非 2xx → 同上,错误对象带 `status`(`createMCPClient` 的自动回退要看它);
 * - SSE 帧解码失败 → `onError({ kind: 'malformed_frame' })`,不关闭;
 * - `AbortError`(close() / 用户 signal)→ 静默。
 */

import { codec } from '../codec.js'
import { MCPAuthRequiredError } from '../errors.js'
import { _setBuiltinTransport } from './index.js'
import { createSseParser } from './sse-parser.js'
import { createHttpAuth, drainResponse } from './http-auth.js'

/**
 * 合并用户 signal 与内部 signal。
 *
 * @param {AbortSignal | undefined} userSignal
 * @param {AbortSignal} internalSignal
 * @returns {AbortSignal}
 */
function mergeSignals(userSignal, internalSignal) {
  if (!userSignal || typeof userSignal.addEventListener !== 'function') {
    return internalSignal
  }
  const controller = new AbortController()
  if (userSignal.aborted) {
    try { controller.abort(userSignal.reason) } catch { controller.abort() }
    return controller.signal
  }
  if (internalSignal.aborted) {
    try { controller.abort(internalSignal.reason) } catch { controller.abort() }
    return controller.signal
  }
  const forwardUser = () => {
    try { controller.abort(userSignal.reason) } catch { controller.abort() }
  }
  const forwardInternal = () => {
    try { controller.abort(internalSignal.reason) } catch { controller.abort() }
  }
  try { userSignal.addEventListener('abort', forwardUser, { once: true }) } catch { /* 非标准 signal */ }
  try { internalSignal.addEventListener('abort', forwardInternal, { once: true }) } catch { /* 同上 */ }
  return controller.signal
}

/** 可被 abort 打断的 sleep。 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return }
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      try { signal?.removeEventListener('abort', done) } catch { /* ignore */ }
      resolve()
    }
    try { signal?.addEventListener('abort', done, { once: true }) } catch { /* ignore */ }
  })
}

function isAbortError(err) {
  return Boolean(err) && (err.name === 'AbortError' || err.code === 'ABORT_ERR')
}

/**
 * Streamable HTTP transport 工厂。
 *
 * 选项:
 *   - `url`(必填)
 *   - `headers?: object | () => object | Promise<object>`
 *   - `authProvider?`:OAuth provider(`createOAuthProvider()` 的返回值,或同契约的对象)
 *   - `fetch?`:自定义 fetch(代理、测试)
 *   - `signal?`:用户级取消
 *   - `standaloneStream?: boolean`(默认 true):是否开独立 GET 流
 *   - `reconnect?: { initialDelayMs = 1000, maxDelayMs = 30000, maxRetries = 5 }`:
 *     断流续传与独立流重连的退避
 *
 * @param {object} options
 */
export function httpFactory(options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('httpFactory: options must be an object')
  }
  if (typeof options.url !== 'string' || options.url.length === 0) {
    throw new TypeError('httpFactory: options.url must be a non-empty string')
  }

  const url = options.url
  const fetchFn = typeof options.fetch === 'function' ? options.fetch : globalThis.fetch
  const userSignal = options.signal
  const httpAuth = createHttpAuth({
    url,
    headers: options.headers,
    authProvider: options.authProvider,
    fetchFn,
  })
  const standaloneStreamEnabled = options.standaloneStream !== false
  const reconnect = {
    initialDelayMs: positiveOr(options.reconnect?.initialDelayMs, 1000),
    maxDelayMs: positiveOr(options.reconnect?.maxDelayMs, 30000),
    maxRetries: positiveOr(options.reconnect?.maxRetries, 5),
  }

  /** close() 时 abort 所有在途 fetch / reader。 */
  const abortController = new AbortController()
  const lifetimeSignal = mergeSignals(userSignal, abortController.signal)

  let onMessageCb = null
  let onErrorCb = null
  let onCloseCb = null

  let closed = false
  let closeReason = null
  let closePromise = null
  /** `initialize` 响应头里的会话 id。 */
  let sessionId = null
  /**
   * 会话已失效、尚未重新 initialize。期间除 initialize 外的消息一律直接按"会话失效"
   * 失败 —— 不带会话 id 发出去只会换来 400,进而把整个传输关掉。
   */
  let sessionLost = false
  /** 协商出的协议版本,用于后续的 `MCP-Protocol-Version` 头。 */
  let protocolVersion = null

  /** 独立 GET 流的控制器;会话失效 / close 时 abort。 */
  let standaloneController = null
  /** 独立流跨重连保留的最后事件 id。 */
  let standaloneLastEventId

  function fireClose(reason) {
    if (closed) return
    closed = true
    closeReason = reason ?? null
    try { abortController.abort() } catch { /* 已 abort */ }
    if (onCloseCb) {
      try { onCloseCb(closeReason ?? undefined) } catch { /* 吞掉用户回调异常 */ }
    }
  }

  function fireError(err) {
    if (onErrorCb) {
      try { onErrorCb(err) } catch { /* 吞掉 */ }
    }
  }

  function deliver(msg) {
    if (onMessageCb) {
      try { onMessageCb(msg) } catch { /* 吞掉用户回调异常 */ }
    }
  }

  function isInitializeMessage(msg) {
    return Boolean(msg) && typeof msg === 'object' && msg.method === 'initialize'
  }

  function captureSessionId(sentMsg, response) {
    if (!isInitializeMessage(sentMsg)) return
    const next = response.headers.get('mcp-session-id')
    sessionId = typeof next === 'string' && next.length > 0 ? next : null
    sessionLost = false
  }

  function captureProtocolVersion(sentMsg, receivedMsg) {
    if (!isInitializeMessage(sentMsg)) return
    if (sentMsg.id == null || receivedMsg?.id !== sentMsg.id) return
    const next = receivedMsg?.result?.protocolVersion
    if (typeof next === 'string' && next.length > 0) protocolVersion = next
  }

  /** 会话类头:initialize 自身不带(它就是来建立会话的)。 */
  function sessionHeaders(msg) {
    if (isInitializeMessage(msg)) return {}
    const h = {}
    if (sessionId) h['MCP-Session-Id'] = sessionId
    if (protocolVersion) h['MCP-Protocol-Version'] = protocolVersion
    return h
  }

  function httpError(response, prefix = 'http transport') {
    const err = new Error(`${prefix}: HTTP ${response.status} ${response.statusText}`)
    err.status = response.status
    return err
  }

  function sessionExpiredError() {
    const err = new Error('http transport: session expired (HTTP 404)')
    err.code = 'MCP_SESSION_EXPIRED'
    err.status = 404
    return err
  }

  /**
   * 发一次带鉴权的请求;401 / 403 insufficient_scope 时走一次 OAuth 再重试一次。
   *
   * @param {string} method
   * @param {Record<string, string>} extraHeaders
   * @param {string | undefined} body
   * @param {AbortSignal} signal
   * @returns {Promise<Response>}
   */
  async function authedFetch(method, extraHeaders, body, signal) {
    for (let attempt = 0; ; attempt++) {
      const response = await fetchFn(url, {
        method,
        headers: await httpAuth.buildHeaders(extraHeaders),
        body,
        signal,
      })
      const challenge = await httpAuth.readChallenge(response)
      if (!challenge) return response
      await drainResponse(response)
      if (attempt > 0) {
        // 刚拿到的新 token 仍被拒:不再循环,交给宿主处理。
        throw new MCPAuthRequiredError({ serverUrl: url, reason: challenge.reason, scope: challenge.scope })
      }
      await httpAuth.handleChallenge(challenge)
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // SSE 流消费(POST 响应流 / 续传流 / 独立流共用)
  // ─────────────────────────────────────────────────────────────────────

  /**
   * 消费一条 SSE 响应,逐事件解码投递。
   *
   * @param {Response} response
   * @param {{ sentMsg?: object, onEvent?: (msg: object) => void }} ctx
   * @returns {Promise<{ lastEventId?: string, retryMs?: number, error?: unknown }>}
   *   正常结束 `error` 为 undefined;abort 时返回 `{ aborted: true }`
   */
  async function consumeSse(response, ctx) {
    if (!response.body || typeof response.body.getReader !== 'function') {
      return { error: new Error('http transport: SSE response has no body') }
    }
    const parser = createSseParser()
    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let streamError

    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          parser.push(decoder.decode(value, { stream: true }))
        }
        parser.push(decoder.decode())
      } catch (err) {
        streamError = err
      } finally {
        try { parser.close() } catch { /* 已关闭 */ }
      }
    })()

    for await (const evt of parser.events) {
      // streamable-http 只认 `message` 与缺省事件名;其他名字静默忽略。
      if (evt.event !== undefined && evt.event !== 'message') continue
      // 预热事件:只有 id 没有数据,用于之后续传。
      if (evt.data === '') continue
      let msg
      try {
        msg = codec.decodeLine(evt.data)
      } catch (err) {
        fireError({ kind: 'malformed_frame', cause: err })
        continue
      }
      if (ctx.sentMsg) captureProtocolVersion(ctx.sentMsg, msg)
      ctx.onEvent?.(msg)
      deliver(msg)
    }
    await pump

    if (streamError && isAbortError(streamError)) return { aborted: true }
    return { lastEventId: parser.lastEventId, retryMs: parser.retryMs, error: streamError }
  }

  /** 第 n 次重试的等待时间:服务端给了 retry 就用它,否则指数退避。 */
  function backoffDelay(attempt, retryMs) {
    if (typeof retryMs === 'number') return retryMs
    return Math.min(reconnect.initialDelayMs * Math.pow(1.5, attempt), reconnect.maxDelayMs)
  }

  /**
   * POST 请求的 SSE 响应流:后台消费;流在收到对应响应前断开,就带 Last-Event-ID 续传。
   *
   * @param {Response} response
   * @param {object} sentMsg
   */
  function handlePostStream(response, sentMsg) {
    const expectsResponse = sentMsg && sentMsg.id !== undefined && sentMsg.id !== null && typeof sentMsg.method === 'string'
    let gotResponse = false
    const onEvent = (msg) => {
      if (expectsResponse && msg && msg.id === sentMsg.id && ('result' in msg || 'error' in msg)) {
        gotResponse = true
      }
    }

    ;(async () => {
      let outcome = await consumeSse(response, { sentMsg, onEvent })
      let attempt = 0
      while (!closed && !outcome.aborted && expectsResponse && !gotResponse) {
        if (!outcome.lastEventId || attempt >= reconnect.maxRetries) {
          // 没有事件 id 就无从续传:响应丢了,让在途请求走超时。流异常断开时按旧语义关闭。
          fireError({
            kind: 'transport_error',
            cause: outcome.error ?? new Error('http transport: response stream ended before the response arrived'),
          })
          if (outcome.error) fireClose({ kind: 'transport_error', cause: outcome.error })
          return
        }
        await sleep(backoffDelay(attempt, outcome.retryMs), lifetimeSignal)
        if (closed) return
        attempt++
        let resumed
        try {
          resumed = await authedFetch('GET', {
            Accept: 'text/event-stream',
            ...sessionHeaders(sentMsg),
            'Last-Event-ID': outcome.lastEventId,
          }, undefined, lifetimeSignal)
        } catch (err) {
          if (isAbortError(err)) return
          outcome = { lastEventId: outcome.lastEventId, retryMs: outcome.retryMs, error: err }
          continue
        }
        if (!resumed.ok || !isEventStream(resumed)) {
          await drainResponse(resumed)
          if (resumed.status === 405 || resumed.status === 404) {
            fireError({ kind: 'transport_error', cause: httpError(resumed, 'http transport: cannot resume stream') })
            return
          }
          outcome = { lastEventId: outcome.lastEventId, retryMs: outcome.retryMs, error: httpError(resumed) }
          continue
        }
        const next = await consumeSse(resumed, { sentMsg, onEvent })
        outcome = { ...next, lastEventId: next.lastEventId ?? outcome.lastEventId, retryMs: next.retryMs ?? outcome.retryMs }
      }
    })().catch((err) => {
      if (!closed && !isAbortError(err)) fireError({ kind: 'transport_error', cause: err })
    })
  }

  // ─────────────────────────────────────────────────────────────────────
  // 独立 GET 流
  // ─────────────────────────────────────────────────────────────────────

  function startStandaloneStream() {
    if (!standaloneStreamEnabled || closed || standaloneController) return
    const controller = new AbortController()
    standaloneController = controller
    const signal = mergeSignals(lifetimeSignal, controller.signal)

    ;(async () => {
      let failures = 0
      let retryMs
      while (!closed && !signal.aborted) {
        let response
        try {
          const headers = { Accept: 'text/event-stream', ...sessionHeaders({}) }
          if (standaloneLastEventId) headers['Last-Event-ID'] = standaloneLastEventId
          response = await authedFetch('GET', headers, undefined, signal)
        } catch (err) {
          if (isAbortError(err) || signal.aborted) return
          if (err instanceof MCPAuthRequiredError) {
            fireError({ kind: 'auth_required', cause: err })
            return
          }
          if (++failures > reconnect.maxRetries) {
            fireError({ kind: 'transport_error', cause: err })
            return
          }
          await sleep(backoffDelay(failures, retryMs), signal)
          continue
        }

        // 405:服务端不提供独立流;404:会话已失效,等重新 initialize 后再开。
        if (response.status === 405 || response.status === 404) {
          await drainResponse(response)
          return
        }
        if (!response.ok || !isEventStream(response)) {
          await drainResponse(response)
          if (++failures > reconnect.maxRetries) {
            fireError({ kind: 'transport_error', cause: httpError(response, 'http transport: standalone stream') })
            return
          }
          await sleep(backoffDelay(failures, retryMs), signal)
          continue
        }

        failures = 0
        const outcome = await consumeSse(response, {})
        if (outcome.aborted || signal.aborted || closed) return
        if (outcome.lastEventId) standaloneLastEventId = outcome.lastEventId
        if (typeof outcome.retryMs === 'number') retryMs = outcome.retryMs
        // 服务端断开(正常或异常)都重连;间隔优先用服务端 retry。
        await sleep(backoffDelay(0, retryMs), signal)
      }
    })()
      .catch((err) => {
        if (!closed && !isAbortError(err)) fireError({ kind: 'transport_error', cause: err })
      })
      .finally(() => {
        if (standaloneController === controller) standaloneController = null
      })
  }

  function stopStandaloneStream() {
    const controller = standaloneController
    standaloneController = null
    standaloneLastEventId = undefined
    try { controller?.abort() } catch { /* ignore */ }
  }

  // ─────────────────────────────────────────────────────────────────────
  // 公共方法
  // ─────────────────────────────────────────────────────────────────────

  async function send(msg) {
    if (closed) {
      throw new Error('http transport: closed')
    }
    const body = codec.encode(msg)
    const signal = lifetimeSignal
    if (sessionLost && !isInitializeMessage(msg)) throw sessionExpiredError()
    // 记下发出时用的会话:并发请求里只有第一个 404 会清会话,其余的照样要按失效处理。
    const sentSessionId = isInitializeMessage(msg) ? null : sessionId

    let response
    try {
      response = await authedFetch('POST', {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...sessionHeaders(msg),
      }, body, signal)
    } catch (err) {
      // 鉴权失败只让这一次请求失败,连接保留(宿主授权后还能继续用)。
      if (isAbortError(err) || err instanceof MCPAuthRequiredError) throw err
      fireError({ kind: 'transport_error', cause: err })
      fireClose({ kind: 'transport_error', cause: err })
      throw err
    }

    // 会话失效:不关闭,交给 client 重新握手。
    if (response.status === 404 && sentSessionId) {
      await drainResponse(response)
      if (sessionId === sentSessionId) {
        sessionId = null
        sessionLost = true
        stopStandaloneStream()
      }
      throw sessionExpiredError()
    }

    if (!response.ok) {
      await drainResponse(response)
      const err = httpError(response)
      fireError({ kind: 'transport_error', cause: err })
      fireClose({ kind: 'transport_error', cause: err })
      throw err
    }

    captureSessionId(msg, response)

    if (msg && msg.method === 'notifications/initialized') {
      // 会话就绪后开独立流(重新握手后也会走到这里)。
      startStandaloneStream()
    }

    if (isEventStream(response)) {
      handlePostStream(response, msg)
      return
    }

    const contentType = String(response.headers.get('content-type') ?? '').toLowerCase()
    if (contentType.includes('application/json')) {
      let text
      try {
        text = await response.text()
      } catch (err) {
        if (isAbortError(err)) return
        fireError({ kind: 'transport_error', cause: err })
        fireClose({ kind: 'transport_error', cause: err })
        throw err
      }
      if (text.length === 0) return
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch (err) {
        fireError({ kind: 'malformed_frame', cause: err })
        return
      }
      // 兼容旧服务端的批量响应(2025-06-18 起规范已移除批量)。
      const list = Array.isArray(parsed) ? parsed : [parsed]
      for (const item of list) {
        let decoded
        try {
          decoded = codec.decodeLine(JSON.stringify(item))
        } catch (err) {
          fireError({ kind: 'malformed_frame', cause: err })
          continue
        }
        captureProtocolVersion(msg, decoded)
        deliver(decoded)
      }
      return
    }

    await drainResponse(response)
  }

  async function terminateSession() {
    if (!sessionId) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      try { controller.abort() } catch { /* ignore */ }
    }, 2000)
    try {
      const response = await fetchFn(url, {
        method: 'DELETE',
        headers: await httpAuth.buildHeaders({ ...sessionHeaders({}) }),
        signal: controller.signal,
      })
      await drainResponse(response)
    } catch {
      // 结束会话是尽力而为,本地关闭照常完成。
    } finally {
      clearTimeout(timer)
    }
  }

  function onMessage(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('http transport: onMessage callback must be a function')
    }
    onMessageCb = cb
  }

  function onError(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('http transport: onError callback must be a function')
    }
    onErrorCb = cb
  }

  function onClose(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('http transport: onClose callback must be a function')
    }
    onCloseCb = cb
    if (closed) {
      const reason = closeReason
      queueMicrotask(() => {
        try { cb(reason ?? undefined) } catch { /* 吞掉 */ }
      })
    }
  }

  function close() {
    if (closePromise) return closePromise
    closePromise = (async () => {
      if (closed) return
      const shouldTerminate = Boolean(sessionId)
      stopStandaloneStream()
      fireClose({ reason: 'client-initiated' })
      if (shouldTerminate) await terminateSession()
    })()
    return closePromise
  }

  return {
    send,
    onMessage,
    onError,
    onClose,
    close,
    /** 只读诊断信息(测试 / 面板用)。 */
    get sessionId() { return sessionId },
    get protocolVersion() { return protocolVersion },
  }
}

function isEventStream(response) {
  return String(response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')
}

function positiveOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

// 自注册:'http' 与 'streamable-http' 绑同一个 factory。
_setBuiltinTransport('http', httpFactory)
_setBuiltinTransport('streamable-http', httpFactory)
