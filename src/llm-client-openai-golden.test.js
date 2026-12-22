import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  LlmApiError,
  LlmStreamIncompleteError,
  streamChat,
  streamChatIter,
  syncChat,
} from './llm-client.js'
import { toWireMessages } from './content/projection.js'
import { fillReasoningEcho } from './reasoning.js'
import {
  GOLDEN_API_KEY,
  GOLDEN_HEADERS,
  GOLDEN_URL,
  OPENAI_HTTP_ERROR_GOLDEN,
  OPENAI_INCOMPLETE_STREAM_GOLDEN,
  OPENAI_RETRY_GOLDEN,
  OPENAI_STREAM_GOLDEN,
  OPENAI_SYNC_GOLDENS,
  OPENAI_TOLERANT_STREAM_GOLDEN,
} from './__fixtures__/openai-chat-golden.js'

// These tests deliberately exercise the public low-level functions and capture
// their fetch arguments. Expected JSON is stored as literal bytes in the
// fixture module, rather than rebuilt through the future adapter design.
//
// Validates: Requirements 2.18, 14.1, 14.2, 16.11, 21.1, 21.5, 21.6

const ORIGINAL_FETCH = globalThis.fetch
const clone = (value) => JSON.parse(JSON.stringify(value))

function jsonResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function textResponse(body, { status, headers = {} }) {
  return new Response(body, { status, headers })
}

function sseResponse(lines, { status = 200, headers = {} } = {}) {
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n`))
      controller.close()
    },
  })
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream', ...headers },
  })
}

function captureFetch(...responseFactories) {
  const requests = []
  let index = 0
  globalThis.fetch = async (url, init) => {
    requests.push({
      url,
      method: init.method,
      headers: { ...init.headers },
      body: init.body,
    })
    const factory = responseFactories[index++]
    if (factory == null) throw new Error(`fetch fixture exhausted at call ${index}`)
    return typeof factory === 'function' ? factory() : factory
  }
  return requests
}

function assertGoldenRequest(actual, expectedBytes) {
  assert.deepEqual(actual, {
    url: GOLDEN_URL,
    method: 'POST',
    headers: GOLDEN_HEADERS,
    body: expectedBytes,
  })
}

async function collect(iterable) {
  const events = []
  for await (const event of iterable) events.push(event)
  return events
}

function prepareSyncBody(name, fixture) {
  if (name === 'reasoningEcho') {
    const source = clone(fixture.sourceBody)
    const before = clone(source)
    const messages = fillReasoningEcho(source.messages)
    assert.deepEqual(source, before, 'reasoning echo must not mutate canonical history')
    assert.deepEqual(messages, fixture.expectedProjectedMessages)
    return { ...source, messages }
  }
  if (name === 'toolImage') {
    const source = clone(fixture.sourceBody)
    const before = clone(source)
    const messages = toWireMessages(source.messages)
    assert.deepEqual(source, before, 'tool-image projection must not mutate canonical history')
    assert.deepEqual(messages, fixture.expectedProjectedMessages)
    return { ...source, messages }
  }
  return clone(fixture.inputBody)
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

describe('OpenAI low-level sync golden compatibility', () => {
  for (const [name, fixture] of Object.entries(OPENAI_SYNC_GOLDENS)) {
    it(`captures exact ${name} request bytes, Bearer auth, and public response`, async () => {
      const requests = captureFetch(() => jsonResponse(fixture.providerResponse))
      const inputBody = prepareSyncBody(name, fixture)

      const result = await syncChat({
        url: GOLDEN_URL,
        apiKey: GOLDEN_API_KEY,
        body: inputBody,
      })

      assert.equal(requests.length, 1)
      assertGoldenRequest(requests[0], fixture.expectedRequestBytes)
      assert.deepEqual(result, fixture.providerResponse)
    })
  }
})

describe('OpenAI low-level stream golden compatibility', () => {
  it('streamChatIter captures merged include_usage bytes and exact public events', async () => {
    const fixture = OPENAI_STREAM_GOLDEN
    const requests = captureFetch(() => sseResponse(fixture.sseLines))

    const events = await collect(streamChatIter({
      url: GOLDEN_URL,
      apiKey: GOLDEN_API_KEY,
      body: clone(fixture.inputBody),
    }))

    assert.equal(requests.length, 1)
    assertGoldenRequest(requests[0], fixture.expectedRequestBytes)
    assert.deepEqual(events, fixture.expectedEvents)
  })

  it('streamChat captures exact callbacks, final response, and outbound body', async () => {
    const fixture = OPENAI_STREAM_GOLDEN
    const requests = captureFetch(() => sseResponse(fixture.sseLines))
    const callbacks = { deltas: [], reasoning: [], toolCalls: [] }

    const result = await streamChat({
      url: GOLDEN_URL,
      apiKey: GOLDEN_API_KEY,
      body: clone(fixture.inputBody),
      onDelta: (delta) => callbacks.deltas.push(delta),
      onReasoning: (reasoning) => callbacks.reasoning.push(reasoning),
      onToolCall: (index, toolCall) => callbacks.toolCalls.push([index, toolCall]),
    })

    assert.equal(requests.length, 1)
    assertGoldenRequest(requests[0], fixture.expectedRequestBytes)
    assert.deepEqual(callbacks, fixture.expectedCallbacks)
    assert.deepEqual(result, fixture.expectedEvents.at(-1).response)
  })

  it('preserves explicit include_usage:false and validateCompletion:false tolerance', async () => {
    const fixture = OPENAI_TOLERANT_STREAM_GOLDEN
    const requests = captureFetch(() => sseResponse(fixture.sseLines))

    const events = await collect(streamChatIter({
      url: GOLDEN_URL,
      apiKey: GOLDEN_API_KEY,
      body: clone(fixture.inputBody),
      validateCompletion: false,
    }))

    assert.equal(requests.length, 1)
    assertGoldenRequest(requests[0], fixture.expectedRequestBytes)
    assert.deepEqual(events, fixture.expectedEvents)
  })

  it('keeps delivered deltas and throws the exact incomplete-stream error without retrying', async () => {
    const fixture = OPENAI_INCOMPLETE_STREAM_GOLDEN
    const requests = captureFetch(() => sseResponse(fixture.sseLines))
    const delivered = []
    let thrown

    try {
      for await (const event of streamChatIter({
        url: GOLDEN_URL,
        apiKey: GOLDEN_API_KEY,
        body: clone(fixture.inputBody),
      })) {
        delivered.push(event)
      }
    } catch (error) {
      thrown = error
    }

    assert.equal(requests.length, 1, 'a stream that delivered content must not be replayed')
    assertGoldenRequest(requests[0], fixture.expectedRequestBytes)
    assert.deepEqual(delivered, fixture.expectedDeliveredEvents)
    assert.ok(thrown instanceof LlmStreamIncompleteError)
    assert.deepEqual({
      name: thrown.name,
      message: thrown.message,
      chunkCount: thrown.chunkCount,
      partialContentLength: thrown.partialContentLength,
    }, fixture.expectedError)
  })
})

describe('OpenAI low-level error and retry golden compatibility', () => {
  it('syncChat preserves the exact non-retryable LlmApiError and request', async () => {
    const fixture = OPENAI_HTTP_ERROR_GOLDEN
    const requests = captureFetch(() => textResponse(fixture.responseBody, {
      status: fixture.status,
      headers: fixture.responseHeaders,
    }))

    await assert.rejects(
      syncChat({
        url: GOLDEN_URL,
        apiKey: GOLDEN_API_KEY,
        body: clone(fixture.inputBody),
      }),
      (error) => {
        assert.ok(error instanceof LlmApiError)
        assert.deepEqual({
          name: error.name,
          message: error.message,
          status: error.status,
          body: error.body,
          headers: error.headers,
        }, fixture.expectedError)
        return true
      },
    )

    assert.equal(requests.length, 1)
    assertGoldenRequest(requests[0], fixture.expectedSyncRequestBytes)
  })

  it('streamChatIter preserves the exact non-retryable LlmApiError and request', async () => {
    const fixture = OPENAI_HTTP_ERROR_GOLDEN
    const requests = captureFetch(() => textResponse(fixture.responseBody, {
      status: fixture.status,
      headers: fixture.responseHeaders,
    }))

    await assert.rejects(
      collect(streamChatIter({
        url: GOLDEN_URL,
        apiKey: GOLDEN_API_KEY,
        body: clone(fixture.inputBody),
      })),
      (error) => {
        assert.ok(error instanceof LlmApiError)
        assert.deepEqual({
          name: error.name,
          message: error.message,
          status: error.status,
          body: error.body,
          headers: error.headers,
        }, fixture.expectedError)
        return true
      },
    )

    assert.equal(requests.length, 1)
    assertGoldenRequest(requests[0], fixture.expectedStreamRequestBytes)
  })

  it('syncChat retries a 429 once and replays identical OpenAI bytes and auth', async () => {
    const fixture = OPENAI_RETRY_GOLDEN
    const requests = captureFetch(
      () => textResponse(fixture.firstResponse.body, {
        status: fixture.firstResponse.status,
        headers: fixture.firstResponse.headers,
      }),
      () => jsonResponse(fixture.providerResponse),
    )

    const result = await syncChat({
      url: GOLDEN_URL,
      apiKey: GOLDEN_API_KEY,
      body: clone(fixture.inputBody),
    })

    assert.equal(requests.length, 2)
    for (const request of requests) assertGoldenRequest(request, fixture.expectedRequestBytes)
    assert.deepEqual(result, fixture.providerResponse)
  })
})
