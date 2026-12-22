/**
 * streamChatIter 流完整性校验（对齐 openai-node 语义层检测）：
 * 正常完成的 OpenAI 兼容流，最后一个内容 chunk 必带非空 finish_reason，
 * 之后才是 data: [DONE]。连接被服务端/代理干净关闭时没有这两样——
 * 旧实现把这当正常结束，截断被静默当成功。
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  streamChatIter, LlmStreamIncompleteError,
  withRetry, isRetryableError, computeRetryDelayMs, LlmApiError,
} from './llm-client.js'
import { AnthropicApiError } from './protocols/anthropic/errors.js'

const ORIGINAL_FETCH = globalThis.fetch

/** 把 SSE 行数组变成一个流式 Response（模拟服务端）。 */
function sseResponse(lines, { status = 200, headers = {} } = {}) {
  const stream = new ReadableStream({
    start(controller) {
      for (const l of lines) controller.enqueue(new TextEncoder().encode(l + '\n'))
      controller.close()
    },
  })
  return new Response(stream, { status, headers })
}

function stubFetch(...responses) {
  let i = 0
  globalThis.fetch = async () => {
    if (i >= responses.length) throw new Error(`fetch stub exhausted (call #${i + 1})`)
    return responses[i++]
  }
}

async function collect(iter) {
  const events = []
  for await (const ev of iter) events.push(ev)
  return events
}

const DELTA = 'data: {"choices":[{"delta":{"content":"你好"}}]}'
const FINISH = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}'
const USAGE_TAIL = 'data: {"usage":{"prompt_tokens":1,"completion_tokens":2},"choices":[]}'
const DONE = 'data: [DONE]'

describe('streamChatIter completeness validation', () => {
  afterEach(() => { globalThis.fetch = ORIGINAL_FETCH })

  it('complete stream (finish_reason present) passes and yields done', async () => {
    stubFetch(sseResponse([DELTA, FINISH, USAGE_TAIL, DONE]))
    const events = await collect(streamChatIter({ url: 'http://x', apiKey: 'k', body: {} }))
    const done = events.find(e => e.type === 'done')
    assert.ok(done)
    assert.equal(done.response.choices[0].finish_reason, 'stop')
  })

  it('stream cut before finish_reason throws LlmStreamIncompleteError, deltas already yielded', async () => {
    stubFetch(sseResponse([DELTA]))  // 连接被干净关闭：无 finish、无 [DONE]
    const events = []
    await assert.rejects(
      async () => { for await (const ev of streamChatIter({ url: 'http://x', apiKey: 'k', body: {} })) events.push(ev) },
      (err) => {
        assert.ok(err instanceof LlmStreamIncompleteError)
        assert.equal(err.name, 'LlmStreamIncompleteError')
        assert.equal(err.chunkCount, 1)
        assert.equal(err.partialContentLength, '你好'.length)
        return true
      },
    )
    // 已收到的 delta 不回收（与 openai-node/Anthropic 一致）
    assert.deepEqual(events, [{ type: 'delta', content: '你好' }])
  })

  it('validateCompletion: false restores old tolerant behavior', async () => {
    stubFetch(sseResponse([DELTA]))
    const events = await collect(
      streamChatIter({ url: 'http://x', apiKey: 'k', body: {}, validateCompletion: false }),
    )
    const done = events.find(e => e.type === 'done')
    assert.ok(done, 'must complete without throwing')
    assert.equal(done.response.choices[0].finish_reason, null)
  })

  it('zero-chunk stream always throws, regardless of validateCompletion', async () => {
    stubFetch(sseResponse([]))
    await assert.rejects(
      collect(streamChatIter({ url: 'http://x', apiKey: 'k', body: {}, validateCompletion: false })),
      (err) => err instanceof LlmStreamIncompleteError && err.chunkCount === 0,
    )
  })

  it('usage tail frame (empty choices) does not trigger a false positive', async () => {
    stubFetch(sseResponse([DELTA, FINISH, USAGE_TAIL]))  // 无 [DONE] 也行：finish 已到
    const events = await collect(streamChatIter({ url: 'http://x', apiKey: 'k', body: {} }))
    assert.ok(events.find(e => e.type === 'done'))
  })
})

describe('isRetryableError', () => {
  const cases = [
    [new LlmApiError(408, ''), true],
    [new LlmApiError(409, ''), true],
    [new LlmApiError(429, ''), true],
    [new LlmApiError(500, ''), true],
    [new LlmApiError(503, ''), true],
    [new LlmApiError(400, ''), false],
    [new LlmApiError(401, ''), false],
    [new LlmApiError(404, ''), false],
    [new TypeError('fetch failed'), true],            // undici 网络层错误
    [new LlmStreamIncompleteError({ chunkCount: 3, partialContentLength: 9 }), false], // 2xx 后不重放
  ]
  for (const [err, expected] of cases) {
    it(`${err.constructor.name}(${err.status ?? err.message}) → ${expected}`, () => {
      assert.equal(isRetryableError(err), expected)
    })
  }

  it('AbortError is never retryable', () => {
    const abort = new Error('aborted')
    abort.name = 'AbortError'
    assert.equal(isRetryableError(abort), false)
  })

  it('Anthropic x-should-retry directives override status defaults', () => {
    assert.equal(isRetryableError(new AnthropicApiError({
      status: 503,
      type: 'overloaded_error',
      message: 'busy',
      shouldRetry: 'false',
    })), false)
    assert.equal(isRetryableError(new AnthropicApiError({
      status: 400,
      type: 'invalid_request_error',
      message: 'retry explicitly requested',
      shouldRetry: 'TRUE',
    })), true)
  })

  it('invalid Anthropic directives fall back to bounded status rules', () => {
    assert.equal(isRetryableError(new AnthropicApiError({
      status: 503,
      type: 'overloaded_error',
      message: 'busy',
      shouldRetry: 'later',
    })), true)
    assert.equal(isRetryableError(new AnthropicApiError({
      status: 400,
      type: 'invalid_request_error',
      message: 'bad request',
      shouldRetry: 'later',
    })), false)
  })

  it('does not apply Anthropic directives to legacy OpenAI errors', () => {
    assert.equal(isRetryableError(new LlmApiError(503, '', {
      'x-should-retry': 'false',
    })), true)
  })

  // Finding I-2: `err instanceof TypeError` used to retry ANY TypeError,
  // including deterministic programmer errors thrown inside the retried
  // closure (e.g. JSON.stringify(BigInt)) — turning an instant failure into
  // ~7s of pointless backoff. Narrowed to network-shaped TypeErrors: undici
  // network failures carry a message like 'fetch failed' / 'terminated', or
  // a `.cause` (the underlying errno/socket error); plain programmer
  // TypeErrors carry neither.
  it('plain programmer TypeError (no network signature) is not retryable', () => {
    const err = new TypeError('Cannot read properties of undefined (reading \'foo\')')
    assert.equal(isRetryableError(err), false)
  })

  it('TypeError with a `.cause` (undici network failure shape) is retryable', () => {
    const err = Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNRESET') })
    assert.equal(isRetryableError(err), true)
  })

  it('TypeError with "terminated" message (no .cause) is retryable', () => {
    const err = new TypeError('terminated')
    assert.equal(isRetryableError(err), true)
  })
})

describe('computeRetryDelayMs', () => {
  it('exponential backoff: min(500·2^n, 8000) with subtractive jitter ×[0.75,1.0]', () => {
    for (const [attempt, nominal] of [[0, 500], [1, 1000], [2, 2000], [4, 8000], [10, 8000]]) {
      const d = computeRetryDelayMs(new LlmApiError(500, ''), attempt)
      assert.ok(d >= nominal * 0.75 && d <= nominal, `attempt ${attempt}: ${d} vs nominal ${nominal}`)
    }
  })

  it('retry-after-ms header wins (float milliseconds)', () => {
    const err = new LlmApiError(429, '', { 'retry-after-ms': '123.4' })
    assert.equal(computeRetryDelayMs(err, 0), 123.4)
  })

  it('retry-after numeric seconds', () => {
    const err = new LlmApiError(429, '', { 'retry-after': '2' })
    assert.equal(computeRetryDelayMs(err, 0), 2000)
  })

  it('retry-after HTTP-date is honored (approximately)', () => {
    const err = new LlmApiError(429, '', { 'retry-after': new Date(Date.now() + 5000).toUTCString() })
    const d = computeRetryDelayMs(err, 0)
    assert.ok(d > 2000 && d <= 5000, String(d))  // toUTCString 秒级精度，宽松下界
  })

  it('retry-after above 60s is clamped to 60s', () => {
    const seconds = new LlmApiError(429, '', { 'retry-after': '600' })
    const milliseconds = new LlmApiError(429, '', { 'retry-after-ms': '600001' })
    assert.equal(computeRetryDelayMs(seconds, 0), 60_000)
    assert.equal(computeRetryDelayMs(milliseconds, 0), 60_000)
  })

  it('partially numeric retry-after values are invalid and use backoff', () => {
    const err = new LlmApiError(429, '', { 'retry-after': '2 seconds' })
    assert.equal(computeRetryDelayMs(err, 0, 0), 0)
  })

  it('garbage / negative retry-after falls back to backoff', () => {
    for (const bad of [{ 'retry-after': 'soon' }, { 'retry-after': '-5' }]) {
      const d = computeRetryDelayMs(new LlmApiError(429, '', bad), 0)
      assert.ok(d >= 375 && d <= 500, String(d))
    }
  })
})

describe('withRetry', () => {
  it('retries network TypeError then succeeds', async () => {
    let calls = 0
    const result = await withRetry(async () => {
      calls++
      if (calls === 1) throw new TypeError('fetch failed')
      return 'ok'
    }, { baseDelayMs: 1 })
    assert.equal(result, 'ok')
    assert.equal(calls, 2)
  })

  it('bounds repeated network retries to maxRetries', async () => {
    let calls = 0
    await assert.rejects(
      withRetry(async () => {
        calls++
        throw new TypeError('terminated')
      }, { maxRetries: 2, baseDelayMs: 0 }),
      error => error instanceof TypeError && error.message === 'terminated',
    )
    assert.equal(calls, 3)
  })

  it('does not retry 400', async () => {
    let calls = 0
    await assert.rejects(
      withRetry(async () => { calls++; throw new LlmApiError(400, 'bad') }, { baseDelayMs: 1 }),
      (err) => err.status === 400,
    )
    assert.equal(calls, 1)
  })

  it('429 with headers reaches success on second attempt', async () => {
    let calls = 0
    const result = await withRetry(async () => {
      calls++
      if (calls === 1) throw new LlmApiError(429, '', { 'retry-after-ms': '1' })
      return 'ok'
    }, { baseDelayMs: 1 })
    assert.equal(result, 'ok')
  })

  it('aborts retry-after sleep immediately with a normalized AbortError', async () => {
    const controller = new AbortController()
    let calls = 0
    const pending = withRetry(async () => {
      calls++
      throw new LlmApiError(429, '', { 'retry-after-ms': '60000' })
    }, { signal: controller.signal })

    queueMicrotask(() => controller.abort(new Error('stop retry sleep')))
    await assert.rejects(
      pending,
      error => error?.name === 'AbortError' && error.message === 'stop retry sleep',
    )
    assert.equal(calls, 1)
  })

  it('LlmApiError from a real 429 Response carries lowercase headers', async () => {
    const make = () => sseResponse([], { status: 429, headers: { 'Retry-After-Ms': '1' } })
    stubFetch(make(), make(), make(), make())
    await assert.rejects(
      collect(streamChatIter({ url: 'http://x', apiKey: 'k', body: {} })),
      (err) => {
        assert.ok(err instanceof LlmApiError)
        assert.equal(err.status, 429)
        assert.equal(err.headers['retry-after-ms'], '1')
        return true
      },
    )
  })
})
