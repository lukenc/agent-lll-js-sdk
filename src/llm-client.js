/**
 * LLM 通信层 — SSE 流式请求 + 工具调用增量拼接
 * 对应 Java 框架的 LlmClient + SseStreamProcessor + StreamingFcCollector
 *
 * 架构：streamChatIter（async generator）是流式原语，持有 reader 并逐 chunk yield。
 * streamChat 是对它的便捷包装，收集所有事件后返回完整响应。
 */

import { newSpanId, extractUsage } from './telemetry.js'
import {
  abortableDelay,
  abortableOperation,
  normalizeAbortError,
  readStreamChunk,
  throwIfSignalAborted,
} from './abort.js'
import { createModelTurnResult } from './model-io/model-result.js'
import { validateModelStreamEvent } from './model-io/stream-events.js'
import { validateModelRequest } from './model-io/model-request.js'
import { preflightAdapterCapabilities } from './protocols/capabilities.js'
import {
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  normalizeProtocol,
  resolveProtocolAdapter,
} from './protocols/index.js'
import {
  LlmApiError,
  LlmStreamIncompleteError,
  createOpenAIChatStreamAccumulator,
  openAIChatTelemetrySystem,
  parseOpenAIChatHttpError,
  parseOpenAIChatResponse,
  parseOpenAIChatSseLine,
  prepareOpenAIChatRequest,
} from './protocols/openai-chat-completions.js'

export { LlmApiError, LlmStreamIncompleteError }

// ---------------------------------------------------------------------------
// Internal helpers — llm.call event construction.
// ---------------------------------------------------------------------------

function _classifyError(err) {
  if (err instanceof LlmApiError) return 'api_error'
  if (err && err.name === 'AbortError') return 'aborted'
  return 'exception'
}

/**
 * Accept only bounded, printable request identifiers at the common telemetry
 * boundary. Protocol adapters are responsible for extracting/scrubbing their
 * own identifiers; this second guard prevents an unsafe adapter value from
 * becoming a telemetry attribute.
 */
function _safeTelemetryRequestId(value) {
  return typeof value === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value)
    && !/^sk-/i.test(value)
    ? value
    : undefined
}

/** Build an OTel GenAI-shaped `llm.call` payload. */
function _buildLlmCallPayload({
  ctx,
  spanId,
  url,
  body,
  durationMs,
  responseModel,
  finishReasons,
  usage,
  requestId,
  ok,
  error,
  telemetrySystem,
}) {
  const u = usage ?? {
    input_tokens: null,
    output_tokens: null,
    cached_tokens: null,
    reasoning_tokens: null,
  }
  const payload = {
    'gen_ai.system': telemetrySystem ?? openAIChatTelemetrySystem(url),
    'gen_ai.request.model': body?.model ?? null,
    'gen_ai.request.max_tokens': body?.max_tokens ?? body?.max_completion_tokens ?? null,
    'gen_ai.response.model': responseModel ?? null,
    'gen_ai.response.finish_reasons': finishReasons ?? [],
    'gen_ai.usage.input_tokens': u.input_tokens,
    'gen_ai.usage.output_tokens': u.output_tokens,
    'gen_ai.usage.cached_tokens': u.cached_tokens,
    'gen_ai.usage.reasoning_tokens': u.reasoning_tokens,
    'gen_ai.client.operation.duration': durationMs,
    'gen_ai.operation.name': ctx.operationName,
    ok,
    traceId: ctx.traceId,
    spanId,
    parentSpanId: ctx.parentSpanId ?? null,
  }
  const safeRequestId = _safeTelemetryRequestId(requestId)
  if (safeRequestId !== undefined) {
    payload['gen_ai.response.request_id'] = safeRequestId
  }
  if (!ok) payload.error = error
  return payload
}

function _assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label} must be a plain object`)
  }
}

function _normalizeEndpoint(endpoint) {
  _assertPlainObject(endpoint, 'endpoint')
  if (typeof endpoint.url !== 'string' || endpoint.url.length === 0) {
    throw new TypeError('endpoint.url must be a non-empty string')
  }
  if (typeof endpoint.apiKey !== 'string') {
    throw new TypeError('endpoint.apiKey must be a string')
  }
  return endpoint
}

function _resolveModelInvocation({ request, target, stream }) {
  validateModelRequest(request)
  const selectedTarget = target ?? request.target ?? {
    protocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
    protocolOptions: {},
  }
  _assertPlainObject(selectedTarget, 'target')
  const protocol = normalizeProtocol(selectedTarget.protocol)
  const protocolOptions = selectedTarget.protocolOptions ?? {}
  _assertPlainObject(protocolOptions, 'target.protocolOptions')

  if (target && request.target && request.target.protocol !== protocol) {
    throw new TypeError('target.protocol must match ModelRequest.target.protocol')
  }

  const normalizedTarget = { protocol, protocolOptions }
  const adapter = resolveProtocolAdapter(protocol)
  if (adapter === null || typeof adapter !== 'object' || Array.isArray(adapter)) {
    throw new TypeError('selected protocol adapter must be an object')
  }
  for (const hook of ['prepareRequest', 'parseResponse', 'createStreamAccumulator', 'parseHttpError']) {
    if (typeof adapter[hook] !== 'function') {
      throw new TypeError(`selected protocol adapter.${hook} must be a function`)
    }
  }
  if (typeof adapter.telemetrySystem !== 'function') {
    throw new TypeError('selected protocol adapter.telemetrySystem must be a function')
  }

  preflightAdapterCapabilities(adapter.capabilities, request, {
    stream: stream
      ? {
          itemLifecycle: true,
          textDelta: true,
          reasoningDelta: true,
          localToolArgumentsDelta: true,
        }
      : false,
  })
  return { adapter, target: normalizedTarget }
}

async function _dispatchModelRequestOnce({
  endpoint,
  adapter,
  target,
  request,
  stream,
  runtime,
  signal,
}) {
  throwIfSignalAborted(signal)
  const prepared = await adapter.prepareRequest({
    apiKey: endpoint.apiKey,
    request,
    target,
    stream,
    runtime,
  })
  _assertPlainObject(prepared, 'adapter prepared request')
  if (typeof prepared.method !== 'string' || prepared.method.length === 0) {
    throw new TypeError('adapter prepared request.method must be a non-empty string')
  }
  _assertPlainObject(prepared.headers, 'adapter prepared request.headers')
  throwIfSignalAborted(signal)

  let response
  try {
    response = await fetch(endpoint.url, {
      method: prepared.method,
      headers: prepared.headers,
      body: JSON.stringify(prepared.wireBody),
      signal,
    })
  } catch (error) {
    throw normalizeAbortError(error, signal) ?? error
  }
  throwIfSignalAborted(signal)
  if (!response.ok) {
    const error = await abortableOperation(adapter.parseHttpError({
      response,
      request,
      target,
      requestContext: prepared.requestContext ?? null,
    }), signal, () => response.body?.cancel())
    throwIfSignalAborted(signal)
    throw error
  }
  return { response, prepared }
}

function _modelTelemetryBody(request) {
  return {
    model: request.model,
    ...(request.generation?.maxOutputTokens !== undefined
      ? { max_tokens: request.generation.maxOutputTokens }
      : {}),
  }
}

function _modelFinishReasons(result, adapter) {
  if (typeof adapter?.telemetryFinishReasons === 'function') {
    const reasons = adapter.telemetryFinishReasons(result)
    if (!Array.isArray(reasons)) {
      throw new TypeError('adapter.telemetryFinishReasons must return an array')
    }
    return reasons.filter(reason => typeof reason === 'string')
  }
  const reason = result?.termination?.providerReason ?? result?.termination?.kind
  return typeof reason === 'string' ? [reason] : []
}

function _emitModelTelemetry({
  ctx,
  spanId,
  startedAt,
  adapter,
  endpoint,
  request,
  result,
  usage,
  requestId,
  ok,
  error,
}) {
  if (!ctx) return
  ctx.bus.emit(
    'llm.call',
    _buildLlmCallPayload({
      ctx,
      spanId,
      url: endpoint.url,
      body: _modelTelemetryBody(request),
      durationMs: performance.now() - startedAt,
      responseModel: result?.model ?? null,
      finishReasons: result ? _modelFinishReasons(result, adapter) : [],
      usage: result?.usage ?? usage ?? null,
      requestId: result?.requestId ?? requestId,
      ok,
      error,
      telemetrySystem: adapter.telemetrySystem(endpoint.url),
    })
  )
}

function _toEventArray(value, label) {
  if (value === undefined || value === null) return []
  const events = Array.isArray(value) ? value : [value]
  for (const event of events) validateModelStreamEvent(event)
  return events
}

/**
 * Decode protocol-neutral SSE frames. The transport owns only SSE framing;
 * JSON and event semantics remain in the selected protocol adapter.
 */
async function* _iterateSseFrames(body, { signal } = {}) {
  if (!body || typeof body.getReader !== 'function') {
    throw new TypeError('stream response body must provide getReader()')
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let eventName = ''
  let dataLines = []

  const takeFrame = () => {
    if (dataLines.length === 0) {
      eventName = ''
      return null
    }
    const frame = {
      event: eventName || null,
      data: dataLines.join('\n'),
    }
    eventName = ''
    dataLines = []
    return frame
  }

  const acceptLine = line => {
    const frames = []
    if (line.endsWith('\r')) line = line.slice(0, -1)
    if (line === '') {
      const frame = takeFrame()
      if (frame) frames.push(frame)
      return frames
    }
    if (line.startsWith(':')) return frames

    const separator = line.indexOf(':')
    const field = separator === -1 ? line : line.slice(0, separator)
    let value = separator === -1 ? '' : line.slice(separator + 1)
    if (value.startsWith(' ')) value = value.slice(1)

    if (field === 'event') {
      if (dataLines.length > 0) {
        const frame = takeFrame()
        if (frame) frames.push(frame)
      }
      eventName = value
    } else if (field === 'data') {
      // Retain the historical tolerance for data-only providers that omit the
      // blank line between JSON records. Named events keep standard multiline
      // data behavior until their terminating blank line.
      if (!eventName && dataLines.length > 0) {
        const frame = takeFrame()
        if (frame) frames.push(frame)
      }
      dataLines.push(value)
    }
    return frames
  }

  try {
    while (true) {
      const { done, value } = await readStreamChunk(reader, signal)
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        for (const frame of acceptLine(line)) yield frame
      }
    }

    buffer += decoder.decode()
    if (buffer) {
      for (const frame of acceptLine(buffer)) yield frame
    }
    const finalFrame = takeFrame()
    if (finalFrame) yield finalFrame
  } finally {
    reader.releaseLock()
  }
}

/**
 * Internal synchronous model invocation. The request/result boundary is
 * protocol-neutral; the selected adapter exclusively owns wire encoding,
 * response decoding, HTTP errors, capabilities, and telemetry identity.
 */
export async function invokeModel({
  endpoint,
  target,
  request,
  signal,
  telemetry,
  runtime,
}) {
  endpoint = _normalizeEndpoint(endpoint)
  const invocation = _resolveModelInvocation({ request, target, stream: false })
  const { adapter } = invocation
  const ctx = telemetry?.ctx || null
  const spanId = ctx ? newSpanId() : null
  if (ctx) telemetry.onLlmSpanStart?.(spanId)
  const startedAt = ctx ? performance.now() : 0

  try {
    const result = await withRetry(async () => {
      const { response, prepared } = await _dispatchModelRequestOnce({
        endpoint,
        adapter,
        target: invocation.target,
        request,
        stream: false,
        runtime,
        signal,
      })
      let parsed
      try {
        parsed = await abortableOperation(adapter.parseResponse({
          response,
          headers: response.headers,
          request,
          target: invocation.target,
          requestContext: prepared.requestContext ?? null,
        }), signal, () => response.body?.cancel())
      } catch (error) {
        throw normalizeAbortError(error, signal) ?? error
      }
      throwIfSignalAborted(signal)
      return createModelTurnResult(parsed)
    }, { signal })
    _emitModelTelemetry({
      ctx,
      spanId,
      startedAt,
      adapter,
      endpoint,
      request,
      result,
      ok: true,
    })
    return result
  } catch (err) {
    _emitModelTelemetry({
      ctx,
      spanId,
      startedAt,
      adapter,
      endpoint,
      request,
      requestId: err?.requestId,
      ok: false,
      error: {
        type: _classifyError(err),
        message: err?.message || String(err),
      },
    })
    throw err
  }
}

/**
 * Internal streaming model invocation. All yielded values are
 * ModelStreamEvent objects, and a successful stream ends with exactly one
 * terminal result event.
 */
export async function* iterateModel({
  endpoint,
  target,
  request,
  signal,
  telemetry,
  runtime,
  validateCompletion = true,
}) {
  endpoint = _normalizeEndpoint(endpoint)
  const invocation = _resolveModelInvocation({ request, target, stream: true })
  const { adapter } = invocation
  const ctx = telemetry?.ctx || null
  const spanId = ctx ? newSpanId() : null
  if (ctx) telemetry.onLlmSpanStart?.(spanId)
  const startedAt = ctx ? performance.now() : 0
  let latestUsage = null
  let consumerVisible = false
  let telemetryEmitted = false

  try {
    for (let attempt = 0; ; attempt++) {
      latestUsage = null
      let terminalResult = null
      let sawResult = false

      const consume = async value => {
        const visible = []
        for (const event of _toEventArray(await value, 'adapter stream events')) {
          if (sawResult) {
            throw new TypeError('model stream events must end after their single result event')
          }
          if (event.type === 'usage') latestUsage = event.usage
          if (event.type === 'result') {
            sawResult = true
            terminalResult = createModelTurnResult(event.result)
          } else {
            visible.push(event)
          }
        }
        return visible
      }

      try {
        const { response, prepared } = await _dispatchModelRequestOnce({
          endpoint,
          adapter,
          target: invocation.target,
          request,
          stream: true,
          runtime,
          signal,
        })
        const accumulator = adapter.createStreamAccumulator({
          headers: response.headers,
          request,
          target: invocation.target,
          requestContext: prepared.requestContext ?? null,
          validateCompletion,
        })
        if (
          accumulator === null
          || typeof accumulator !== 'object'
          || typeof accumulator.accept !== 'function'
          || typeof accumulator.finish !== 'function'
        ) {
          throw new TypeError('adapter.createStreamAccumulator must return accept/finish methods')
        }

        for await (const frame of _iterateSseFrames(response.body, { signal })) {
          for (const event of await consume(accumulator.accept(frame))) {
            consumerVisible = true
            yield event
          }
        }
        for (const event of await consume(accumulator.finish({ validateCompletion }))) {
          consumerVisible = true
          yield event
        }

        if (!terminalResult) {
          throw new TypeError('model stream ended without its required result event')
        }

        _emitModelTelemetry({
          ctx,
          spanId,
          startedAt,
          adapter,
          endpoint,
          request,
          result: terminalResult,
          ok: true,
        })
        telemetryEmitted = true
        consumerVisible = true
        yield { type: 'result', result: terminalResult }
        return
      } catch (error) {
        const err = normalizeAbortError(error, signal) ?? error
        if (!consumerVisible && attempt < 3 && isRetryableError(err)) {
          await abortableDelay(computeRetryDelayMs(err, attempt), signal)
          continue
        }
        throw err
      }
    }
  } catch (err) {
    if (!telemetryEmitted) {
      _emitModelTelemetry({
        ctx,
        spanId,
        startedAt,
        adapter,
        endpoint,
        request,
        usage: latestUsage,
        requestId: err?.requestId,
        ok: false,
        error: {
          type: _classifyError(err),
          message: err?.message || String(err),
        },
      })
    }
    throw err
  }
}

function _assertLegacyProtocol(protocol) {
  const selected = normalizeProtocol(protocol)
  if (selected !== OPENAI_CHAT_COMPLETIONS_PROTOCOL) {
    throw new TypeError(
      `Low-level legacy projection for protocol ${JSON.stringify(selected)} is not available yet`,
    )
  }
}

/**
 * 流式异步生成器 — 逐 chunk yield 事件，真正实现流式推送。
 * 持有底层 reader，通过 try/finally 保证取消或异常时释放资源。
 *
 * @param {object} opts
 * @param {string} opts.url - API endpoint
 * @param {string} opts.apiKey - Bearer token
 * @param {object} opts.body - 请求体（含 messages, model, tools 等）
 * @param {AbortSignal} [opts.signal] - 取消信号
 * @param {{ ctx: object|null, onLlmSpanStart?: (spanId: string) => void }} [opts.telemetry]
 *   - When `telemetry.ctx` is falsy, no bus events or span callbacks fire.
 *   - When present, one `llm.call` event is emitted on success/failure, and
 *     `onLlmSpanStart(spanId)` is invoked right before HTTP dispatch so the
 *     caller (Agent) can wire child tool-call spans to this call.
 * @param {boolean} [opts.validateCompletion=true] - 是否要求流以非空
 *   finish_reason 收尾（否则抛 LlmStreamIncompleteError）。零 chunk 流恒为
 *   错误，不受此开关影响。设 false 恢复旧的宽容行为，用于合法不发
 *   finish_reason 的 provider。
 * @yields {{ type: 'delta'|'reasoning'|'tool_call'|'usage'|'done', ... }}
 *   - { type: 'delta', content: string }
 *   - { type: 'reasoning', content: string }
 *   - { type: 'tool_call', index: number, toolCall: object }
 *   - { type: 'usage', usage: Usage_Object } — emitted at most once per stream
 *   - { type: 'done', response: object } — 最终重构的非流式等价响应（含 usage）
 */
export async function* streamChatIter({
  url,
  apiKey,
  body,
  signal,
  telemetry,
  validateCompletion = true,
  protocol,
}) {
  _assertLegacyProtocol(protocol)
  const ctx = telemetry?.ctx || null
  // Stopwatch + span id are only meaningful when ctx is present. Keep the
  // zero-telemetry path free of observable side effects.
  const startPerfNow = ctx ? performance.now() : 0
  let spanId = null
  if (ctx) {
    spanId = newSpanId()
    telemetry.onLlmSpanStart?.(spanId)
  }

  const accumulator = createOpenAIChatStreamAccumulator()

  try {
    // 只对初始连接重试，流开始后不重试（已经 yield 了部分数据）
    const response = await withRetry(async () => {
      const request = prepareOpenAIChatRequest({
        apiKey,
        body,
        stream: true,
        projectMessages: false,
      })
      const resp = await fetch(url, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(request.wireBody),
        signal,
      })

      if (!resp.ok) {
        throw await abortableOperation(
          parseOpenAIChatHttpError(resp),
          signal,
          () => resp.body?.cancel(),
        )
      }

      return resp
    }, { signal })

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    try {
      while (true) {
        const { done, value } = await readStreamChunk(reader, signal)
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop()

        for (const line of lines) {
          const parsed = parseOpenAIChatSseLine(line)
          if (parsed == null) continue
          for (const event of accumulator.accept(parsed.value)) yield event
        }
      }
    } finally {
      reader.releaseLock()
    }

    const reconstructed = accumulator.finish({ validateCompletion })

    // Success path — emit `llm.call` right before the terminal `done` yield
    // so the span appears in the trace in the expected order.
    if (ctx) {
      const durationMs = performance.now() - startPerfNow
      const finishReasons = accumulator.finishReason != null ? [accumulator.finishReason] : []
      ctx.bus.emit(
        'llm.call',
        _buildLlmCallPayload({
          ctx,
          spanId,
          url,
          body,
          durationMs,
          responseModel: accumulator.responseModel,
          finishReasons,
          usage: accumulator.usage,
          ok: true,
        })
      )
    }

    yield { type: 'done', response: reconstructed }
  } catch (err) {
    if (ctx) {
      const durationMs = performance.now() - startPerfNow
      const finishReasons = accumulator.finishReason != null ? [accumulator.finishReason] : []
      ctx.bus.emit(
        'llm.call',
        _buildLlmCallPayload({
          ctx,
          spanId,
          url,
          body,
          durationMs,
          responseModel: accumulator.responseModel,
          finishReasons,
          // Usage may still be populated if a usage chunk arrived before the
          // failure (unlikely but possible); otherwise nulls.
          usage: accumulator.usage,
          ok: false,
          error: {
            type: _classifyError(err),
            message: err?.message || String(err),
          },
        })
      )
    }
    throw err
  }
}

/**
 * 发送 SSE 流式请求，返回完整的非流式等价响应 JSON。
 * 基于 streamChatIter 实现，收集所有事件后返回。
 *
 * @param {object} opts
 * @param {string} opts.url - API endpoint
 * @param {string} opts.apiKey - Bearer token
 * @param {object} opts.body - 请求体（含 messages, model, tools 等）
 * @param {AbortSignal} [opts.signal] - 取消信号
 * @param {object} [opts.telemetry] - See `streamChatIter`.
 * @param {boolean} [opts.validateCompletion=true] - See `streamChatIter`.
 * @param {function} [opts.onDelta] - 文本增量回调 (delta: string) => void
 * @param {function} [opts.onReasoning] - 思考过程增量回调
 * @param {function} [opts.onToolCall] - 工具调用增量回调 (index, toolCall) => void
 * @returns {Promise<object>} 重构后的非流式响应 JSON
 */
export async function streamChat({
  url,
  apiKey,
  body,
  signal,
  telemetry,
  validateCompletion,
  protocol,
  onDelta,
  onReasoning,
  onToolCall,
}) {
  let response = null
  for await (const event of streamChatIter({
    url,
    apiKey,
    body,
    signal,
    telemetry,
    validateCompletion,
    protocol,
  })) {
    switch (event.type) {
      case 'delta': onDelta?.(event.content); break
      case 'reasoning': onReasoning?.(event.content); break
      case 'tool_call': onToolCall?.(event.index, event.toolCall); break
      case 'done': response = event.response; break
      // 'usage' events are silently consumed here — callers that need the
      // Usage_Object should either use `streamChatIter` directly or read the
      // `usage` field on the returned response object.
    }
  }
  return response ?? { choices: [{ message: {} }] }
}

/**
 * 同步请求（非流式）
 *
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} opts.apiKey
 * @param {object} opts.body
 * @param {AbortSignal} [opts.signal]
 * @param {{ ctx: object|null, onLlmSpanStart?: (spanId: string) => void }} [opts.telemetry]
 *   Same shape and semantics as `streamChatIter`. When `telemetry.ctx` is
 *   falsy, this function is byte-for-byte equivalent to the pre-telemetry
 *   implementation.
 */
export async function syncChat({ url, apiKey, body, signal, telemetry, protocol }) {
  _assertLegacyProtocol(protocol)
  const ctx = telemetry?.ctx || null

  // Fast path — zero telemetry overhead and identical observable behavior to
  // the original implementation. Guarded explicitly so the emit-and-rethrow
  // wrapper below does not run.
  if (!ctx) {
    return withRetry(async () => {
      const request = prepareOpenAIChatRequest({
        apiKey,
        body,
        stream: false,
        projectMessages: false,
      })
      const response = await fetch(url, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(request.wireBody),
        signal,
      })

      if (!response.ok) {
        throw await abortableOperation(
          parseOpenAIChatHttpError(response),
          signal,
          () => response.body?.cancel(),
        )
      }

      return abortableOperation(
        parseOpenAIChatResponse(response),
        signal,
        () => response.body?.cancel(),
      )
    }, { signal })
  }

  const spanId = newSpanId()
  telemetry.onLlmSpanStart?.(spanId)
  const startPerfNow = performance.now()

  try {
    const raw = await withRetry(async () => {
      const request = prepareOpenAIChatRequest({
        apiKey,
        body,
        stream: false,
        projectMessages: false,
      })
      const response = await fetch(url, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(request.wireBody),
        signal,
      })

      if (!response.ok) {
        throw await abortableOperation(
          parseOpenAIChatHttpError(response),
          signal,
          () => response.body?.cancel(),
        )
      }

      return abortableOperation(
        parseOpenAIChatResponse(response),
        signal,
        () => response.body?.cancel(),
      )
    }, { signal })

    const durationMs = performance.now() - startPerfNow
    const usage = extractUsage(raw)
    const finishReasons = (raw?.choices ?? [])
      .map(c => c?.finish_reason)
      .filter(r => typeof r === 'string')

    ctx.bus.emit(
      'llm.call',
      _buildLlmCallPayload({
        ctx,
        spanId,
        url,
        body,
        durationMs,
        responseModel: raw?.model ?? null,
        finishReasons,
        usage,
        ok: true,
      })
    )

    return raw
  } catch (err) {
    const durationMs = performance.now() - startPerfNow
    ctx.bus.emit(
      'llm.call',
      _buildLlmCallPayload({
        ctx,
        spanId,
        url,
        body,
        durationMs,
        responseModel: null,
        finishReasons: [],
        usage: null,
        ok: false,
        error: {
          type: _classifyError(err),
          message: err?.message || String(err),
        },
      })
    )
    throw err
  }
}

const RETRY_BACKOFF_CAP_MS = 8_000
const RETRY_AFTER_CAP_MS = 60_000

/**
 * 是否可安全重试 — 对齐 openai-node / anthropic-sdk 共同策略：
 * 408/409/429/5xx 与网络层错误（undici 的 TypeError: fetch failed）重试；
 * 4xx 其余、Abort、以及流开始后的截断（LlmStreamIncompleteError —
 * 部分数据已交付消费方，重放不安全）不重试。
 *
 * TypeError 单独判定时收窄到"网络形状"的 TypeError：undici 在网络层失败
 * （连接被拒绝/DNS 失败/连接中途终止等）时抛的 TypeError 消息含
 * 'fetch failed' / 'terminated'，且通常挂有 `.cause`（底层 errno/socket
 * 错误）。不收窄会把调用方闭包里任意确定性的程序员错误（例如对 BigInt
 * 调用 JSON.stringify 抛出的 TypeError）也当成"网络抖动"重试三次，把瞬时
 * 失败拖成 ~7s 的无意义退避。
 */
export function isRetryableError(err) {
  if (err?.name === 'AbortError') return false
  if (err instanceof LlmStreamIncompleteError) return false
  if (err instanceof LlmApiError) {
    const directive = providerRetryDirective(err)
    if (directive !== null) return directive
    return err.status === 408
      || err.status === 409
      || err.status === 429
      || (err.status >= 500 && err.status <= 599)
  }
  return (
    err instanceof TypeError
    && (err.message.includes('fetch failed') || err.message.includes('terminated') || err.cause != null)
  )
}

function readErrorHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined
  const direct = headers[name]
  if (direct !== undefined) return direct
  const key = Object.keys(headers).find(candidate => candidate.toLowerCase() === name)
  return key === undefined ? undefined : headers[key]
}

/** Provider explicit retry directives (Anthropic, Responses) override status defaults. */
function providerRetryDirective(err) {
  if (err?.protocol !== 'anthropic-messages' && err?.protocol !== 'openai-responses') return null
  const raw = readErrorHeader(err.headers, 'x-should-retry')
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true') return true
  if (normalized === 'false') return false
  return null
}

/**
 * 单次重试等待毫秒数。服务端 retry-after-ms（毫秒，优先）/ retry-after
 * （秒或 HTTP 日期）优先并钳制到 60s；否则 min(base·2^attempt, 8s) 乘
 * [0.75, 1.0] 的减法抖动（Stainless 公式）。
 */
export function computeRetryDelayMs(err, attempt, baseDelayMs = 500) {
  const hinted = retryAfterMs(err instanceof LlmApiError ? err.headers : null)
  if (hinted != null) return Math.min(hinted, RETRY_AFTER_CAP_MS)
  const nominal = Math.min(baseDelayMs * Math.pow(2, attempt), RETRY_BACKOFF_CAP_MS)
  return nominal * (1 - 0.25 * Math.random())
}

function retryAfterMs(headers) {
  if (!headers) return null
  const milliseconds = parseRetryDelayNumber(readErrorHeader(headers, 'retry-after-ms'))
  if (milliseconds !== null) return milliseconds

  const raw = readErrorHeader(headers, 'retry-after')
  if (raw == null) return null
  const seconds = parseRetryDelayNumber(raw)
  if (seconds !== null) return seconds * 1000

  const untilMs = Date.parse(String(raw)) - Date.now()
  return Number.isFinite(untilMs) && untilMs >= 0 ? untilMs : null
}

function parseRetryDelayNumber(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = String(value).trim()
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null
  const number = Number(text)
  return Number.isFinite(number) && number >= 0 ? number : null
}

/**
 * 指数退避重试 — 对齐 openai-node / anthropic-sdk 的可重试错误集合与退避公式。
 * @param {() => Promise<T>} fn - 要重试的异步函数
 * @param {object} [opts]
 * @param {number} [opts.maxRetries=3] - 最大重试次数
 * @param {number} [opts.baseDelayMs=500] - 基础延迟（毫秒）
 * @param {AbortSignal} [opts.signal] - 取消信号
 * @returns {Promise<T>}
 */
export async function withRetry(fn, { maxRetries = 3, baseDelayMs = 500, signal } = {}) {
  for (let attempt = 0; ; attempt++) {
    throwIfSignalAborted(signal)
    try {
      return await fn()
    } catch (error) {
      const err = normalizeAbortError(error, signal) ?? error
      if (!isRetryableError(err) || attempt >= maxRetries) throw err
      await abortableDelay(computeRetryDelayMs(err, attempt, baseDelayMs), signal)
    }
  }
}
