import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'

import {
  createMessageInput,
  createModelRequest,
} from './model-io/model-request.js'
import {
  computeRetryDelayMs,
  isRetryableError,
  iterateModel,
  withRetry,
} from './llm-client.js'
import { AnthropicApiError } from './protocols/anthropic/errors.js'

const PROPERTY_SEED = 18071009
const PROPERTY_RUNS = 120
const RETRY_AFTER_CAP_MS = 60_000
const BACKOFF_CAP_MS = 8_000
const ORIGINAL_FETCH = globalThis.fetch

const ENDPOINT = Object.freeze({
  url: 'https://api.anthropic.com/v1/messages',
  apiKey: 'property-retry-key',
})
const TARGET = Object.freeze({
  protocol: 'anthropic-messages',
  protocolOptions: Object.freeze({ version: '2026-10-21' }),
})
const REQUEST = createModelRequest({
  model: 'claude-property-retry',
  instructions: [],
  input: [createMessageInput({ role: 'user', content: 'retry property' })],
  tools: [],
  generation: {},
  target: TARGET,
})

const directiveArbitrary = fc.oneof(
  fc.constant({ raw: undefined, decision: null }),
  fc.constantFrom('true', 'TRUE', 'TrUe').map(raw => ({ raw, decision: true })),
  fc.constantFrom('false', 'FALSE', 'FaLsE').map(raw => ({ raw, decision: false })),
  fc.constantFrom('later', 'yes', 'no', '1', '0', 'true-ish').map(raw => ({ raw, decision: null })),
)

const networkFailureArbitrary = fc.constantFrom(
  'fetch-failed',
  'terminated',
  'cause',
  'programmer-type-error',
  'plain-error',
)

const retryAfterArbitrary = fc.oneof(
  fc.record({
    kind: fc.constant('milliseconds'),
    value: fc.integer({ min: 0, max: 180_000 }),
  }).map(({ kind, value }) => ({
    kind,
    raw: String(value),
    valid: true,
    expectedMs: Math.min(value, RETRY_AFTER_CAP_MS),
  })),
  fc.record({
    kind: fc.constant('seconds'),
    value: fc.integer({ min: 0, max: 180 }),
  }).map(({ kind, value }) => ({
    kind,
    raw: String(value),
    valid: true,
    expectedMs: Math.min(value * 1_000, RETRY_AFTER_CAP_MS),
  })),
  fc.record({
    kind: fc.constantFrom('milliseconds', 'seconds'),
    raw: fc.constantFrom('', '-1', '1e3', '2 seconds', 'NaN', 'Infinity', '--2', '0x10'),
  }).map(({ kind, raw }) => ({ kind, raw, valid: false, expectedMs: null })),
)

const safeStreamTextArbitrary = fc
  .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'), {
    minLength: 1,
    maxLength: 20,
  })
  .map(characters => characters.join(''))

const scenarioArbitrary = fc.record({
  directive: directiveArbitrary,
  status: fc.integer({ min: 100, max: 599 }),
  networkFailure: networkFailureArbitrary,
  attemptFailure: fc.constantFrom('api', 'network'),
  maxRetries: fc.integer({ min: 0, max: 4 }),
  retryAfter: retryAfterArbitrary,
  delayAttempt: fc.integer({ min: 0, max: 20 }),
  baseDelayMs: fc.integer({ min: 0, max: 20_000 }),
  jitterSource: fc.double({ min: 0, max: 1, noNaN: true }),
  abortTiming: fc.constantFrom('before', 'during', 'none'),
  streamEventVisible: fc.boolean(),
  streamText: safeStreamTextArbitrary,
})

function statusIsRetryable(status) {
  return status === 408
    || status === 409
    || status === 429
    || (status >= 500 && status <= 599)
}

function createAnthropicError(status, directive, fields = {}) {
  return new AnthropicApiError({
    status,
    type: 'property_error',
    message: 'generated retry failure',
    ...(directive.raw === undefined ? {} : { shouldRetry: directive.raw }),
    ...fields,
  })
}

function createNetworkFailure(kind) {
  switch (kind) {
    case 'fetch-failed': return new TypeError('fetch failed')
    case 'terminated': return new TypeError('terminated')
    case 'cause': return Object.assign(new TypeError('socket closed'), { cause: new Error('ECONNRESET') })
    case 'programmer-type-error': return new TypeError('Cannot read properties of undefined')
    case 'plain-error': return new Error('connection failed without a network TypeError shape')
    default: throw new TypeError(`unknown generated network failure ${kind}`)
  }
}

function networkFailureIsRetryable(kind) {
  return kind === 'fetch-failed' || kind === 'terminated' || kind === 'cause'
}

function namedSseResponse(records, headers = {}) {
  const source = records.map(({ event, data }) => [
    `event: ${event}`,
    `data: ${JSON.stringify({ type: event, ...data })}`,
    '',
  ].join('\n')).join('\n') + '\n'
  const bytes = new TextEncoder().encode(source)
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
  return new Response(body, {
    headers: { 'content-type': 'text/event-stream', ...headers },
  })
}

function messageStartRecord() {
  return {
    event: 'message_start',
    data: {
      message: {
        id: 'msg_property_retry',
        type: 'message',
        role: 'assistant',
        model: 'claude-property-retry',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
  }
}

function visiblePrefixRecords(text) {
  return [
    messageStartRecord(),
    {
      event: 'content_block_start',
      data: { index: 0, content_block: { type: 'text', text: '' } },
    },
    {
      event: 'content_block_delta',
      data: { index: 0, delta: { type: 'text_delta', text } },
    },
  ]
}

function successfulStreamRecords(text) {
  return [
    ...visiblePrefixRecords(text),
    { event: 'content_block_stop', data: { index: 0 } },
    {
      event: 'message_delta',
      data: {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    },
    { event: 'message_stop', data: {} },
  ]
}

async function collect(iterable) {
  const events = []
  for await (const event of iterable) events.push(event)
  return events
}

async function verifyAbortTiming(abortTiming) {
  const controller = new AbortController()
  let calls = 0

  if (abortTiming === 'before') {
    controller.abort(new Error('aborted before retry'))
    await assert.rejects(
      withRetry(async () => {
        calls++
        throw new TypeError('fetch failed')
      }, { signal: controller.signal, maxRetries: 4, baseDelayMs: 0 }),
      error => error?.name === 'AbortError' && error.message === 'aborted before retry',
    )
    assert.equal(calls, 0)
    return
  }

  if (abortTiming === 'during') {
    const pending = withRetry(async () => {
      calls++
      throw createAnthropicError(429, { raw: 'true' }, { retryAfterMs: '60000' })
    }, { signal: controller.signal, maxRetries: 4 })
    queueMicrotask(() => controller.abort(new Error('aborted during retry delay')))
    await assert.rejects(
      pending,
      error => error?.name === 'AbortError' && error.message === 'aborted during retry delay',
    )
    assert.equal(calls, 1)
    return
  }

  const result = await withRetry(async () => {
    calls++
    if (calls === 1) {
      throw createAnthropicError(429, { raw: 'true' }, { retryAfterMs: '0' })
    }
    return 'completed'
  }, { signal: controller.signal, maxRetries: 1 })
  assert.equal(result, 'completed')
  assert.equal(calls, 2)
}

async function verifyStreamReplayBoundary(streamEventVisible, streamText) {
  let calls = 0
  const failureRecords = [
    ...(streamEventVisible ? visiblePrefixRecords(streamText) : [messageStartRecord()]),
    {
      event: 'error',
      data: { error: { type: 'overloaded_error', message: 'generated stream failure' } },
    },
  ]

  globalThis.fetch = async () => {
    calls++
    if (calls === 1) {
      return namedSseResponse(failureRecords, {
        'x-should-retry': 'true',
        'retry-after-ms': '0',
      })
    }
    return namedSseResponse(successfulStreamRecords(`retry-${streamText}`))
  }

  const delivered = []
  if (streamEventVisible) {
    await assert.rejects(
      async () => {
        for await (const event of iterateModel({
          endpoint: ENDPOINT,
          target: TARGET,
          request: REQUEST,
          runtime: 'node',
        })) delivered.push(event)
      },
      error => error instanceof AnthropicApiError && error.type === 'overloaded_error',
    )
    assert.equal(calls, 1, 'a consumer-visible stream event must disable replay')
    assert.equal(delivered.some(event => event.type === 'item.delta'), true)
    assert.equal(delivered.some(event => event.type === 'result'), false)
    return
  }

  delivered.push(...await collect(iterateModel({
    endpoint: ENDPOINT,
    target: TARGET,
    request: REQUEST,
    runtime: 'node',
  })))
  assert.equal(calls, 2, 'a retryable failure before visible output may reconnect')
  assert.equal(delivered.filter(event => event.type === 'result').length, 1)
  assert.deepEqual(
    delivered.filter(event => event.type === 'item.delta').map(event => event.delta),
    [{ kind: 'text', text: `retry-${streamText}` }],
  )
}

// Feature: anthropic-messages-protocol, Property 18: Retry decisions obey provider directives and remain bounded
// **Validates: Requirements 10.5, 10.6, 10.7, 10.8, 10.9**
test(`Property 18: Retry decisions obey provider directives and remain bounded (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, async () => {
  try {
    await fc.assert(
      fc.asyncProperty(scenarioArbitrary, async scenario => {
        const apiError = createAnthropicError(scenario.status, scenario.directive)
        const expectedApiDecision = scenario.directive.decision
          ?? statusIsRetryable(scenario.status)
        assert.equal(
          isRetryableError(apiError),
          expectedApiDecision,
          'provider directives must override, otherwise exact status defaults apply',
        )

        const networkError = createNetworkFailure(scenario.networkFailure)
        assert.equal(
          isRetryableError(networkError),
          networkFailureIsRetryable(scenario.networkFailure),
          'only network-shaped failures may use the network fallback',
        )

        const attemptError = scenario.attemptFailure === 'api' ? apiError : networkError
        const retryable = isRetryableError(attemptError)
        let attempts = 0
        await assert.rejects(
          withRetry(async () => {
            attempts++
            throw attemptError
          }, { maxRetries: scenario.maxRetries, baseDelayMs: 0 }),
          error => error === attemptError,
        )
        assert.equal(
          attempts,
          retryable ? scenario.maxRetries + 1 : 1,
          'attempt count must never exceed the configured retry bound',
        )

        const delayFields = scenario.retryAfter.kind === 'milliseconds'
          ? { retryAfterMs: scenario.retryAfter.raw }
          : { retryAfter: scenario.retryAfter.raw }
        const delayError = createAnthropicError(429, { raw: 'true' }, delayFields)
        const originalRandom = Math.random
        let delay
        try {
          Math.random = () => scenario.jitterSource
          delay = computeRetryDelayMs(
            delayError,
            scenario.delayAttempt,
            scenario.baseDelayMs,
          )
        } finally {
          Math.random = originalRandom
        }

        if (scenario.retryAfter.valid) {
          assert.equal(delay, scenario.retryAfter.expectedMs)
          assert.ok(delay <= RETRY_AFTER_CAP_MS)
        } else {
          const nominal = Math.min(
            scenario.baseDelayMs * Math.pow(2, scenario.delayAttempt),
            BACKOFF_CAP_MS,
          )
          const expectedDelay = nominal * (1 - 0.25 * scenario.jitterSource)
          assert.equal(delay, expectedDelay)
          assert.ok(delay >= nominal * 0.75 && delay <= nominal)
          assert.ok(delay <= BACKOFF_CAP_MS)
        }

        await verifyAbortTiming(scenario.abortTiming)
        await verifyStreamReplayBoundary(
          scenario.streamEventVisible,
          scenario.streamText,
        )
      }),
      { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
    )
  } finally {
    globalThis.fetch = ORIGINAL_FETCH
  }
})
