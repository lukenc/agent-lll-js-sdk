import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  GOLDEN_API_KEY,
  GOLDEN_HEADERS,
  OPENAI_HTTP_ERROR_GOLDEN,
  OPENAI_INCOMPLETE_STREAM_GOLDEN,
  OPENAI_STREAM_GOLDEN,
  OPENAI_SYNC_GOLDENS,
  OPENAI_TOLERANT_STREAM_GOLDEN,
} from '../__fixtures__/openai-chat-golden.js'
import {
  LlmApiError,
  LlmStreamIncompleteError,
  openAIChatCompletionsAdapter,
  openAIChatTelemetrySystem,
  parseOpenAIChatSseLine,
} from './openai-chat-completions.js'

// Validates: Requirements 2.18, 3.7, 14.1, 14.6, 14.8, 20.15, 20.21, 21.5, 21.6

const clone = value => JSON.parse(JSON.stringify(value))

function sourceBody(fixture) {
  return clone(fixture.sourceBody ?? fixture.inputBody)
}

function collectFixtureStream(fixture, options) {
  const accumulator = openAIChatCompletionsAdapter.createStreamAccumulator()
  const events = []
  for (const line of fixture.sseLines) {
    const parsed = parseOpenAIChatSseLine(line)
    if (parsed == null) continue
    events.push(...accumulator.accept(parsed.value))
  }
  const response = accumulator.finish(options)
  events.push({ type: 'done', response })
  return events
}

describe('built-in OpenAI Chat Completions request adapter', () => {
  it('is frozen, declares the existing runtime capabilities, and retains no provider state', () => {
    assert.equal(Object.isFrozen(openAIChatCompletionsAdapter), true)
    assert.equal(openAIChatCompletionsAdapter.protocol, 'openai-chat-completions')
    assert.deepEqual(openAIChatCompletionsAdapter.capabilities, {
      historyModes: ['full-history'],
      continuationIds: false,
      tools: { localFunction: true, server: false },
      inputModalities: ['text', 'image'],
      toolResultModalities: ['text', 'image'],
      providerState: { opaqueReplay: 'none', retentionHook: false },
      stream: {
        itemLifecycle: true,
        textDelta: true,
        reasoningDelta: true,
        localToolArgumentsDelta: true,
      },
    })
    assert.deepEqual(openAIChatCompletionsAdapter.retention.describeBindings(), [])
    assert.equal(openAIChatCompletionsAdapter.retention.validateReplay({ any: 'value' }), undefined)
    assert.equal(openAIChatCompletionsAdapter.projections.visibleReasoning({}), undefined)
  })

  for (const [name, fixture] of Object.entries(OPENAI_SYNC_GOLDENS)) {
    it(`preserves exact ${name} request bytes and final message projection`, () => {
      const body = sourceBody(fixture)
      const before = clone(body)
      const request = openAIChatCompletionsAdapter.prepareRequest({
        apiKey: GOLDEN_API_KEY,
        body,
        stream: false,
      })

      assert.equal(request.method, 'POST')
      assert.deepEqual(request.headers, GOLDEN_HEADERS)
      assert.equal(JSON.stringify(request.wireBody), fixture.expectedRequestBytes)
      assert.deepEqual(body, before, 'adapter projection must not mutate the caller body')
    })
  }

  it('keeps max_tokens absent by default and includes only an explicit value', () => {
    const omitted = openAIChatCompletionsAdapter.prepareRequest({
      apiKey: GOLDEN_API_KEY,
      body: sourceBody(OPENAI_SYNC_GOLDENS.plaintext),
      stream: false,
    }).wireBody
    const explicit = openAIChatCompletionsAdapter.prepareRequest({
      apiKey: GOLDEN_API_KEY,
      body: sourceBody(OPENAI_SYNC_GOLDENS.explicitMaxTokens),
      stream: false,
    }).wireBody

    assert.equal(Object.hasOwn(omitted, 'max_tokens'), false)
    assert.equal(explicit.max_tokens, 37)
  })

  it('preserves exact stream_options insertion and merge order', () => {
    const merged = openAIChatCompletionsAdapter.prepareRequest({
      apiKey: GOLDEN_API_KEY,
      body: sourceBody(OPENAI_STREAM_GOLDEN),
      stream: true,
    })
    const tolerant = openAIChatCompletionsAdapter.prepareRequest({
      apiKey: GOLDEN_API_KEY,
      body: sourceBody(OPENAI_TOLERANT_STREAM_GOLDEN),
      stream: true,
    })
    const inserted = openAIChatCompletionsAdapter.prepareRequest({
      apiKey: GOLDEN_API_KEY,
      body: sourceBody(OPENAI_INCOMPLETE_STREAM_GOLDEN),
      stream: true,
    })

    assert.equal(JSON.stringify(merged.wireBody), OPENAI_STREAM_GOLDEN.expectedRequestBytes)
    assert.equal(JSON.stringify(tolerant.wireBody), OPENAI_TOLERANT_STREAM_GOLDEN.expectedRequestBytes)
    assert.equal(JSON.stringify(inserted.wireBody), OPENAI_INCOMPLETE_STREAM_GOLDEN.expectedRequestBytes)
  })
})

describe('built-in OpenAI Chat Completions response and stream adapter', () => {
  it('parses sync JSON without reshaping the public provider response', async () => {
    const expected = OPENAI_SYNC_GOLDENS.tools.providerResponse
    const response = new Response(JSON.stringify(expected), {
      headers: { 'content-type': 'application/json' },
    })

    assert.deepEqual(
      await openAIChatCompletionsAdapter.parseResponse({ response }),
      expected,
    )
  })

  it('reconstructs exact reasoning, content, tools, usage, and done events', () => {
    assert.deepEqual(
      collectFixtureStream(OPENAI_STREAM_GOLDEN),
      OPENAI_STREAM_GOLDEN.expectedEvents,
    )
  })

  it('keeps tolerant completion and exact incomplete-stream diagnostics', () => {
    assert.deepEqual(
      collectFixtureStream(OPENAI_TOLERANT_STREAM_GOLDEN, { validateCompletion: false }),
      OPENAI_TOLERANT_STREAM_GOLDEN.expectedEvents,
    )

    const accumulator = openAIChatCompletionsAdapter.createStreamAccumulator()
    for (const line of OPENAI_INCOMPLETE_STREAM_GOLDEN.sseLines) {
      const parsed = parseOpenAIChatSseLine(line)
      if (parsed != null) accumulator.accept(parsed.value)
    }
    assert.throws(
      () => accumulator.finish(),
      error => {
        assert.ok(error instanceof LlmStreamIncompleteError)
        assert.deepEqual({
          name: error.name,
          message: error.message,
          chunkCount: error.chunkCount,
          partialContentLength: error.partialContentLength,
        }, OPENAI_INCOMPLETE_STREAM_GOLDEN.expectedError)
        return true
      },
    )
  })

  it('preserves the exact public HTTP error and safe response headers', async () => {
    const fixture = OPENAI_HTTP_ERROR_GOLDEN
    const response = new Response(fixture.responseBody, {
      status: fixture.status,
      headers: fixture.responseHeaders,
    })
    const error = await openAIChatCompletionsAdapter.parseHttpError({ response })

    assert.ok(error instanceof LlmApiError)
    assert.deepEqual({
      name: error.name,
      message: error.message,
      status: error.status,
      body: error.body,
      headers: error.headers,
    }, fixture.expectedError)
  })
})

describe('built-in OpenAI Chat Completions telemetry identity', () => {
  it('preserves URL-derived identities for every existing compatible provider', () => {
    const cases = [
      ['https://api.openai.com/v1/chat/completions', 'openai'],
      ['https://api.deepseek.com/chat/completions', 'deepseek'],
      ['https://api.anthropic.com/v1/messages', 'anthropic'],
      ['https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', 'qwen'],
      ['https://api.x.ai/v1/chat/completions', 'x-grok'],
      ['https://api.moonshot.cn/v1/chat/completions', 'moonshot'],
      ['https://open.bigmodel.cn/api/paas/v4/chat/completions', 'zhipu'],
      ['https://api.xiaomimimo.com/v1/chat/completions', 'xiaomi'],
      ['https://custom.example/v1/chat/completions', 'unknown'],
    ]

    for (const [url, expected] of cases) {
      assert.equal(openAIChatTelemetrySystem(url), expected)
      assert.equal(openAIChatCompletionsAdapter.telemetrySystem(url), expected)
    }
  })
})
