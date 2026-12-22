import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import {
  createMessageInput,
  createModelInstruction,
  createModelRequest,
} from './model-io/model-request.js'
import {
  computeRetryDelayMs,
  invokeModel,
  iterateModel,
  LlmApiError,
  streamChatIter,
  syncChat,
} from './llm-client.js'
import { AnthropicApiError } from './protocols/anthropic/errors.js'

// Validates: Requirements 2.1-2.4, 6.1, 13.1-13.4

const ORIGINAL_FETCH = globalThis.fetch
const ENDPOINT = Object.freeze({
  url: 'https://api.anthropic.com/v1/messages',
  apiKey: 'anthropic-transport-test-key',
})
const TARGET = Object.freeze({
  protocol: 'anthropic-messages',
  protocolOptions: Object.freeze({ version: '2026-10-21' }),
})

function request(overrides = {}) {
  return createModelRequest({
    model: 'claude-transport-test',
    instructions: [createModelInstruction({
      role: 'system',
      content: 'Answer directly.',
    })],
    input: [createMessageInput({ role: 'user', content: 'hello' })],
    tools: [],
    generation: {},
    target: TARGET,
    ...overrides,
  })
}

function rawResponse(overrides = {}) {
  return {
    id: 'msg_transport_sync',
    type: 'message',
    role: 'assistant',
    model: 'claude-transport-result',
    content: [{ type: 'text', text: 'hello back' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 7, output_tokens: 3 },
    ...overrides,
  }
}

function jsonResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function namedSseResponse(records, { headers = {} } = {}) {
  const source = records.map(({ event, data }) => [
    `event: ${event}`,
    `data: ${JSON.stringify({ type: event, ...data })}`,
    '',
  ].join('\n')).join('\n') + '\n'
  const bytes = new TextEncoder().encode(source)
  const cuts = [
    Math.max(1, Math.floor(bytes.length / 5)),
    Math.max(2, Math.floor(bytes.length / 2)),
  ]
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, cuts[0]))
      controller.enqueue(bytes.slice(cuts[0], cuts[1]))
      controller.enqueue(bytes.slice(cuts[1]))
      controller.close()
    },
  })
  return new Response(body, {
    headers: { 'content-type': 'text/event-stream', ...headers },
  })
}

function successfulStreamRecords(text = 'streamed answer') {
  return [
    {
      event: 'message_start',
      data: {
        message: {
          id: 'msg_transport_stream',
          type: 'message',
          role: 'assistant',
          model: 'claude-transport-stream-result',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 11, output_tokens: 0 },
        },
      },
    },
    {
      event: 'content_block_start',
      data: { index: 0, content_block: { type: 'text', text: '' } },
    },
    {
      event: 'content_block_delta',
      data: { index: 0, delta: { type: 'text_delta', text } },
    },
    { event: 'content_block_stop', data: { index: 0 } },
    {
      event: 'message_delta',
      data: {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 4 },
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

function telemetryCapture(operationName = 'agent.chat') {
  const events = []
  let startedSpanId = null
  const traceId = 'a'.repeat(32)
  const parentSpanId = 'b'.repeat(16)
  return {
    events,
    traceId,
    parentSpanId,
    get startedSpanId() { return startedSpanId },
    telemetry: {
      ctx: {
        operationName,
        traceId,
        parentSpanId,
        bus: {
          emit(type, payload) {
            if (type === 'llm.call') events.push(payload)
          },
        },
      },
      onLlmSpanStart(spanId) { startedSpanId = spanId },
    },
  }
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

describe('Anthropic protocol-neutral sync HTTP transport', () => {
  it('POSTs adapter headers/body to /v1/messages and decodes ModelTurnResult JSON', async () => {
    const requests = []
    globalThis.fetch = async (url, init) => {
      requests.push({ url, ...init })
      return jsonResponse(rawResponse(), {
        headers: { 'request-id': 'req_transport_sync' },
      })
    }

    const result = await invokeModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: 'node',
    })

    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://api.anthropic.com/v1/messages')
    assert.equal(requests[0].method, 'POST')
    assert.deepEqual(requests[0].headers, {
      'Content-Type': 'application/json',
      'x-api-key': ENDPOINT.apiKey,
      'anthropic-version': '2026-10-21',
    })
    const expectedBody = {
      model: 'claude-transport-test',
      max_tokens: 4096,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'hello' }],
      }],
      system: [{ type: 'text', text: 'Answer directly.' }],
    }
    assert.equal(requests[0].body, JSON.stringify(expectedBody))
    assert.deepEqual(JSON.parse(requests[0].body), expectedBody)

    assert.equal(Object.hasOwn(result, 'choices'), false)
    assert.equal(result.text, 'hello back')
    assert.equal(result.model, 'claude-transport-result')
    assert.equal(result.responseId, 'msg_transport_sync')
    assert.equal(result.requestId, 'req_transport_sync')
    assert.equal(result.providerMetadata.request_id, 'req_transport_sync')
    assert.deepEqual(result.termination, {
      kind: 'stop',
      providerReason: 'end_turn',
    })
    assert.deepEqual(result.usage, {
      input_tokens: 7,
      output_tokens: 3,
      cached_tokens: null,
      reasoning_tokens: null,
    })
    assert.equal(result.providerState.protocol, 'anthropic-messages')
  })

  it('normalizes ordered text, tool, opaque blocks, termination, usage, and identities', async () => {
    globalThis.fetch = async () => jsonResponse(rawResponse({
      id: 'msg_transport_rich',
      model: 'claude-transport-rich-result',
      content: [
        { type: 'text', text: 'before ' },
        { type: 'tool_use', id: 'toolu_transport', name: 'lookup', input: { z: 2, a: 1 } },
        { type: 'future_block', opaque: { retained: true } },
        { type: 'text', text: 'after' },
      ],
      stop_reason: 'model_context_window_exceeded',
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 3,
        cache_read_input_tokens: 2,
        output_tokens: 7,
        output_tokens_details: { thinking_tokens: 4 },
      },
    }), {
      headers: { 'request-id': 'req_transport_rich' },
    })

    const result = await invokeModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: 'node',
    })

    assert.equal(result.text, 'before after')
    assert.deepEqual(result.items.map(item => item.kind), [
      'message',
      'local_tool_call',
      'opaque',
      'message',
    ])
    assert.deepEqual(result.toolCalls, [{
      id: 'toolu_transport',
      name: 'lookup',
      arguments: { a: 1, z: 2 },
      argumentsJson: '{"a":1,"z":2}',
      executable: true,
    }])
    assert.deepEqual(result.termination, {
      kind: 'length',
      providerReason: 'model_context_window_exceeded',
    })
    assert.deepEqual(result.usage, {
      input_tokens: 15,
      output_tokens: 7,
      cached_tokens: 2,
      reasoning_tokens: 4,
    })
    assert.equal(result.model, 'claude-transport-rich-result')
    assert.equal(result.responseId, 'msg_transport_rich')
    assert.equal(result.requestId, 'req_transport_rich')
    assert.deepEqual(
      result.providerState.replay.payload.blocks.map(block => block.type),
      ['text', 'tool_use', 'future_block', 'text'],
    )
  })

  it('sets direct-browser access only when the browser request carries Origin', async () => {
    const requests = []
    globalThis.fetch = async (url, init) => {
      requests.push({ url, ...init })
      return jsonResponse(rawResponse())
    }

    await invokeModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: 'node',
    })
    await invokeModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: { kind: 'browser', origin: false },
    })
    await invokeModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: { kind: 'browser', origin: true },
    })

    assert.equal(
      Object.hasOwn(requests[0].headers, 'anthropic-dangerous-direct-browser-access'),
      false,
    )
    assert.equal(
      Object.hasOwn(requests[1].headers, 'anthropic-dangerous-direct-browser-access'),
      false,
    )
    assert.equal(
      requests[2].headers['anthropic-dangerous-direct-browser-access'],
      'true',
    )
  })
})

describe('Anthropic normalized sync telemetry', () => {
  it('reports partial usage, divergent models, normalized termination, identity, and a safe request id', async () => {
    const observed = telemetryCapture('agent.intent')
    const endpoint = { ...ENDPOINT, url: 'https://gateway.example/v1/messages' }
    globalThis.fetch = async () => jsonResponse(rawResponse({
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 4,
        cache_read_input_tokens: 3,
      },
    }), {
      headers: { 'request-id': 'req_sync_telemetry' },
    })

    const result = await invokeModel({
      endpoint,
      target: TARGET,
      request: request(),
      runtime: 'node',
      telemetry: observed.telemetry,
    })

    assert.deepEqual(result.usage, {
      input_tokens: 17,
      output_tokens: null,
      cached_tokens: 3,
      reasoning_tokens: null,
    })
    assert.equal(observed.events.length, 1)
    const event = observed.events[0]
    assert.equal(event['gen_ai.system'], 'anthropic')
    assert.equal(event['gen_ai.request.model'], 'claude-transport-test')
    assert.equal(event['gen_ai.response.model'], 'claude-transport-result')
    assert.deepEqual(event['gen_ai.response.finish_reasons'], ['stop'])
    assert.equal(event['gen_ai.usage.input_tokens'], 17)
    assert.equal(event['gen_ai.usage.output_tokens'], null)
    assert.equal(event['gen_ai.usage.cached_tokens'], 3)
    assert.equal(event['gen_ai.usage.reasoning_tokens'], null)
    assert.equal(event['gen_ai.response.request_id'], 'req_sync_telemetry')
    assert.equal(event['gen_ai.operation.name'], 'agent.intent')
    assert.equal(event.traceId, observed.traceId)
    assert.equal(event.parentSpanId, observed.parentSpanId)
    assert.equal(event.spanId, observed.startedSpanId)
    assert.match(event.spanId, /^[0-9a-f]{16}$/)
    assert.ok(event['gen_ai.client.operation.duration'] >= 0)
    assert.equal(event.ok, true)
  })

  it('omits provider-controlled request ids that fail the safe scalar contract', async () => {
    const observed = telemetryCapture()
    globalThis.fetch = async () => jsonResponse(rawResponse(), {
      headers: { 'request-id': 'unsafe request id' },
    })

    const result = await invokeModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: 'node',
      telemetry: observed.telemetry,
    })

    assert.equal(result.requestId, undefined)
    assert.equal(
      Object.hasOwn(observed.events[0], 'gen_ai.response.request_id'),
      false,
    )
  })

  it('uses the final retry attempt request id in failure telemetry', async () => {
    const observed = telemetryCapture()
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return jsonResponse({
        type: 'error',
        error: { type: 'overloaded_error', message: `attempt ${calls}` },
      }, {
        status: 503,
        headers: {
          'request-id': `req_retry_${calls}`,
          'x-should-retry': 'true',
          'retry-after-ms': '0',
        },
      })
    }

    await assert.rejects(
      invokeModel({
        endpoint: ENDPOINT,
        target: TARGET,
        request: request(),
        runtime: 'node',
        telemetry: observed.telemetry,
      }),
      error => error instanceof LlmApiError && error.requestId === 'req_retry_4',
    )

    assert.equal(calls, 4)
    assert.equal(observed.events.length, 1)
    assert.equal(observed.events[0].ok, false)
    assert.equal(observed.events[0]['gen_ai.response.request_id'], 'req_retry_4')
    assert.equal(observed.events[0].error.type, 'api_error')
  })
})

describe('Anthropic protocol-neutral named-SSE HTTP transport', () => {
  it('sends stream:true and yields semantic events ending in one result', async () => {
    const requests = []
    globalThis.fetch = async (url, init) => {
      requests.push({ url, ...init })
      return namedSseResponse([
        {
          event: 'message_start',
          data: {
            message: {
              id: 'msg_transport_stream',
              type: 'message',
              role: 'assistant',
              model: 'claude-transport-stream-result',
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 11, output_tokens: 0 },
            },
          },
        },
        {
          event: 'content_block_start',
          data: { index: 0, content_block: { type: 'text', text: '' } },
        },
        {
          event: 'content_block_delta',
          data: { index: 0, delta: { type: 'text_delta', text: 'streamed answer' } },
        },
        { event: 'content_block_stop', data: { index: 0 } },
        {
          event: 'message_delta',
          data: {
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 4 },
          },
        },
        { event: 'message_stop', data: {} },
      ])
    }

    const events = await collect(iterateModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: 'node',
    }))

    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, ENDPOINT.url)
    assert.equal(requests[0].method, 'POST')
    assert.deepEqual(requests[0].headers, {
      'Content-Type': 'application/json',
      'x-api-key': ENDPOINT.apiKey,
      'anthropic-version': '2026-10-21',
    })
    const expectedBody = {
      model: 'claude-transport-test',
      max_tokens: 4096,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'hello' }],
      }],
      system: [{ type: 'text', text: 'Answer directly.' }],
      stream: true,
    }
    assert.equal(requests[0].body, JSON.stringify(expectedBody))
    assert.deepEqual(JSON.parse(requests[0].body), expectedBody)
    assert.equal(Object.hasOwn(JSON.parse(requests[0].body), 'stream_options'), false)

    assert.deepEqual(
      events.filter(event => event.type === 'item.delta').map(event => event.delta),
      [{ kind: 'text', text: 'streamed answer' }],
    )
    assert.equal(events.filter(event => event.type === 'item.start').length, 1)
    assert.equal(events.filter(event => event.type === 'item.done').length, 1)
    assert.equal(events.filter(event => event.type === 'usage').length, 1)
    assert.equal(events.filter(event => event.type === 'result').length, 1)
    assert.equal(events.at(-1).type, 'result')
    assert.equal(events.at(-1).result.text, 'streamed answer')
    assert.deepEqual(events.at(-1).result.usage, {
      input_tokens: 11,
      output_tokens: 4,
      cached_tokens: null,
      reasoning_tokens: null,
    })
  })

  it('normalizes reasoning, text, tool arguments, cumulative usage, and terminal result', async () => {
    globalThis.fetch = async () => namedSseResponse([
      {
        event: 'message_start',
        data: {
          message: {
            id: 'msg_stream_rich',
            type: 'message',
            role: 'assistant',
            model: 'claude-stream-rich-result',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: {
              input_tokens: 9,
              cache_read_input_tokens: 2,
              output_tokens: 0,
            },
          },
        },
      },
      {
        event: 'content_block_start',
        data: { index: 0, content_block: { type: 'thinking', thinking: '' } },
      },
      {
        event: 'content_block_delta',
        data: { index: 0, delta: { type: 'thinking_delta', thinking: 'considering' } },
      },
      {
        event: 'content_block_delta',
        data: { index: 0, delta: { type: 'signature_delta', signature: 'opaque-signature' } },
      },
      { event: 'content_block_stop', data: { index: 0 } },
      {
        event: 'content_block_start',
        data: { index: 1, content_block: { type: 'text', text: '' } },
      },
      {
        event: 'content_block_delta',
        data: { index: 1, delta: { type: 'text_delta', text: 'use lookup' } },
      },
      { event: 'content_block_stop', data: { index: 1 } },
      {
        event: 'content_block_start',
        data: {
          index: 2,
          content_block: { type: 'tool_use', id: 'toolu_stream', name: 'lookup', input: {} },
        },
      },
      {
        event: 'content_block_delta',
        data: {
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '{"z":2,"a":1}' },
        },
      },
      { event: 'content_block_stop', data: { index: 2 } },
      {
        event: 'message_delta',
        data: {
          delta: { stop_reason: 'tool_use', stop_sequence: null },
          usage: {
            output_tokens: 6,
            output_tokens_details: { thinking_tokens: 2 },
          },
        },
      },
      { event: 'message_stop', data: {} },
    ], {
      headers: { 'request-id': 'req_stream_rich' },
    })

    const events = await collect(iterateModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: 'node',
    }))

    assert.deepEqual(
      events.filter(event => event.type === 'item.delta').map(event => event.delta),
      [
        { kind: 'reasoning', text: 'considering' },
        { kind: 'text', text: 'use lookup' },
        { kind: 'tool_arguments', text: '{"z":2,"a":1}' },
      ],
    )
    const result = events.at(-1).result
    assert.equal(result.text, 'use lookup')
    assert.deepEqual(result.toolCalls, [{
      id: 'toolu_stream',
      name: 'lookup',
      arguments: { a: 1, z: 2 },
      argumentsJson: '{"a":1,"z":2}',
      executable: true,
    }])
    assert.deepEqual(result.termination, {
      kind: 'local_tool_calls',
      providerReason: 'tool_use',
    })
    assert.deepEqual(result.usage, {
      input_tokens: 11,
      output_tokens: 6,
      cached_tokens: 2,
      reasoning_tokens: 2,
    })
    assert.equal(result.model, 'claude-stream-rich-result')
    assert.equal(result.responseId, 'msg_stream_rich')
    assert.equal(result.requestId, 'req_stream_rich')
    assert.deepEqual(
      result.providerState.replay.payload.blocks.map(block => block.type),
      ['thinking', 'text', 'tool_use'],
    )
    assert.equal(
      result.providerState.replay.payload.blocks[0].signature,
      'opaque-signature',
    )
  })

  it('reports null usage and terminal metadata from the completed stream result', async () => {
    const observed = telemetryCapture('agent.chat')
    globalThis.fetch = async () => namedSseResponse([
      {
        event: 'message_start',
        data: {
          message: {
            id: 'msg_stream_null_usage',
            type: 'message',
            role: 'assistant',
            model: 'claude-stream-divergent-model',
            content: [],
            stop_reason: null,
            stop_sequence: null,
          },
        },
      },
      {
        event: 'content_block_start',
        data: { index: 0, content_block: { type: 'text', text: '' } },
      },
      {
        event: 'content_block_delta',
        data: { index: 0, delta: { type: 'text_delta', text: 'done' } },
      },
      { event: 'content_block_stop', data: { index: 0 } },
      {
        event: 'message_delta',
        data: { delta: { stop_reason: 'end_turn', stop_sequence: null } },
      },
      { event: 'message_stop', data: {} },
    ], {
      headers: { 'x-oneapi-request-id': 'req_stream_telemetry' },
    })

    const events = await collect(iterateModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: 'node',
      telemetry: observed.telemetry,
    }))

    const result = events.at(-1).result
    assert.deepEqual(result.usage, {
      input_tokens: null,
      output_tokens: null,
      cached_tokens: null,
      reasoning_tokens: null,
    })
    assert.equal(observed.events.length, 1)
    const event = observed.events[0]
    assert.equal(event['gen_ai.system'], 'anthropic')
    assert.equal(event['gen_ai.request.model'], 'claude-transport-test')
    assert.equal(event['gen_ai.response.model'], 'claude-stream-divergent-model')
    assert.deepEqual(event['gen_ai.response.finish_reasons'], ['stop'])
    assert.equal(event['gen_ai.usage.input_tokens'], null)
    assert.equal(event['gen_ai.usage.output_tokens'], null)
    assert.equal(event['gen_ai.usage.cached_tokens'], null)
    assert.equal(event['gen_ai.usage.reasoning_tokens'], null)
    assert.equal(event['gen_ai.response.request_id'], 'req_stream_telemetry')
    assert.equal(event.traceId, observed.traceId)
    assert.equal(event.parentSpanId, observed.parentSpanId)
    assert.equal(event.spanId, observed.startedSpanId)
    assert.ok(event['gen_ai.client.operation.duration'] >= 0)
    assert.equal(event.ok, true)
  })
})

describe('Anthropic retry, abort, and stream replay boundaries', () => {
  it('honors x-should-retry before status defaults', async () => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      if (calls === 1) {
        return jsonResponse({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'retry this response' },
        }, {
          status: 400,
          headers: {
            'x-should-retry': 'true',
            'retry-after-ms': '0',
          },
        })
      }
      return jsonResponse(rawResponse())
    }

    const result = await invokeModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: 'node',
    })
    assert.equal(result.text, 'hello back')
    assert.equal(calls, 2)

    calls = 0
    globalThis.fetch = async () => {
      calls++
      return jsonResponse({
        type: 'error',
        error: { type: 'overloaded_error', message: 'do not retry' },
      }, {
        status: 503,
        headers: { 'x-should-retry': 'false' },
      })
    }
    await assert.rejects(
      invokeModel({
        endpoint: ENDPOINT,
        target: TARGET,
        request: request(),
        runtime: 'node',
      }),
      error => error instanceof LlmApiError && error.status === 503,
    )
    assert.equal(calls, 1)
  })

  it('falls back to bounded status defaults when no retry directive is present', async () => {
    for (const status of [408, 409, 429, 500, 503]) {
      let calls = 0
      globalThis.fetch = async () => {
        calls++
        if (calls === 1) {
          return jsonResponse({
            type: 'error',
            error: { type: 'overloaded_error', message: `status ${status}` },
          }, {
            status,
            headers: { 'retry-after-ms': '0' },
          })
        }
        return jsonResponse(rawResponse({ id: `msg_status_${status}` }))
      }

      const result = await invokeModel({
        endpoint: ENDPOINT,
        target: TARGET,
        request: request(),
        runtime: 'node',
      })
      assert.equal(result.responseId, `msg_status_${status}`)
      assert.equal(calls, 2, `HTTP ${status} should retry once before success`)
    }

    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return jsonResponse({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'bad request' },
      }, { status: 400 })
    }
    await assert.rejects(
      invokeModel({
        endpoint: ENDPOINT,
        target: TARGET,
        request: request(),
        runtime: 'node',
      }),
      error => error instanceof LlmApiError && error.status === 400,
    )
    assert.equal(calls, 1, 'HTTP 400 without a directive must not retry')
  })

  it('retries a network-shaped fetch failure and replays the same request', async () => {
    const requests = []
    globalThis.fetch = async (url, init) => {
      requests.push({ url, ...init })
      if (requests.length === 1) {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: new Error('ECONNRESET'),
        })
      }
      return jsonResponse(rawResponse({ id: 'msg_network_retry' }))
    }

    const result = await invokeModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: 'node',
    })

    assert.equal(result.responseId, 'msg_network_retry')
    assert.equal(requests.length, 2)
    assert.deepEqual(
      requests.map(({ url, method, headers, body }) => ({ url, method, headers, body })),
      [0, 1].map(() => ({
        url: ENDPOINT.url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': ENDPOINT.apiKey,
          'anthropic-version': '2026-10-21',
        },
        body: JSON.stringify({
          model: 'claude-transport-test',
          max_tokens: 4096,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
          system: [{ type: 'text', text: 'Answer directly.' }],
        }),
      })),
    )
  })

  it('preserves retry hints through sanitized errors and caps server delays', async () => {
    globalThis.fetch = async () => jsonResponse({
      type: 'error',
      error: { type: 'rate_limit_error', message: 'slow down' },
    }, {
      status: 429,
      headers: {
        'x-should-retry': 'false',
        'retry-after-ms': '90001',
      },
    })

    await assert.rejects(
      invokeModel({
        endpoint: ENDPOINT,
        target: TARGET,
        request: request(),
        runtime: 'node',
      }),
      error => {
        assert.ok(error instanceof AnthropicApiError)
        assert.equal(error.headers['retry-after-ms'], '90001')
        assert.equal(computeRetryDelayMs(error, 0), 60_000)
        return true
      },
    )

    const seconds = new AnthropicApiError({
      status: 429,
      type: 'rate_limit_error',
      message: 'slow down',
      retryAfter: '90',
    })
    assert.equal(computeRetryDelayMs(seconds, 0), 60_000)
  })

  it('aborts an Anthropic retry-after sleep without starting another request', async () => {
    const controller = new AbortController()
    let calls = 0
    let markFetched
    const fetched = new Promise(resolve => { markFetched = resolve })
    globalThis.fetch = async () => {
      calls++
      markFetched()
      return jsonResponse({
        type: 'error',
        error: { type: 'rate_limit_error', message: 'wait' },
      }, {
        status: 429,
        headers: { 'retry-after-ms': '60000' },
      })
    }

    const pending = invokeModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: 'node',
      signal: controller.signal,
    })
    await fetched
    await new Promise(resolve => setTimeout(resolve, 20))
    controller.abort(new Error('retry sleep cancelled'))

    await assert.rejects(
      pending,
      error => error?.name === 'AbortError' && error.message === 'retry sleep cancelled',
    )
    assert.equal(calls, 1)
  })

  it('normalizes connect cancellation and does not retry it', async () => {
    const controller = new AbortController()
    let calls = 0
    let markStarted
    const started = new Promise(resolve => { markStarted = resolve })
    globalThis.fetch = async (_url, init) => {
      calls++
      markStarted()
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new TypeError('fetch failed'))
        if (init.signal.aborted) return onAbort()
        init.signal.addEventListener('abort', onAbort, { once: true })
      })
    }

    const pending = invokeModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: 'node',
      signal: controller.signal,
    })
    await started
    controller.abort(new Error('connect cancelled'))

    await assert.rejects(
      pending,
      error => error?.name === 'AbortError' && error.message === 'connect cancelled',
    )
    assert.equal(calls, 1)
  })

  it('retries a retryable stream error only before a visible semantic event', async () => {
    const observed = telemetryCapture()
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      if (calls === 1) {
        return namedSseResponse([
          {
            event: 'message_start',
            data: {
              message: {
                id: 'msg_retry_first',
                type: 'message',
                role: 'assistant',
                model: 'claude-transport-stream-result',
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 0 },
              },
            },
          },
          {
            event: 'error',
            data: {
              error: { type: 'overloaded_error', message: 'retry before output' },
            },
          },
        ], {
          headers: {
            'request-id': 'req_stream_retry_first',
            'x-should-retry': 'true',
            'retry-after-ms': '0',
          },
        })
      }
      return namedSseResponse(successfulStreamRecords('retried answer'), {
        headers: { 'request-id': 'req_stream_retry_final' },
      })
    }

    const events = await collect(iterateModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: request(),
      runtime: 'node',
      telemetry: observed.telemetry,
    }))
    assert.equal(calls, 2)
    assert.deepEqual(
      events.filter(event => event.type === 'item.delta').map(event => event.delta),
      [{ kind: 'text', text: 'retried answer' }],
    )
    assert.equal(events.filter(event => event.type === 'result').length, 1)
    assert.equal(observed.events.length, 1)
    assert.equal(
      observed.events[0]['gen_ai.response.request_id'],
      'req_stream_retry_final',
    )
  })

  it('never reconnects or emits result after a delivered stream event', async () => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return namedSseResponse([
        ...successfulStreamRecords('delivered').slice(0, 3),
        {
          event: 'error',
          data: {
            error: { type: 'overloaded_error', message: 'must not replay' },
          },
        },
      ], {
        headers: {
          'x-should-retry': 'true',
          'retry-after-ms': '0',
        },
      })
    }

    const delivered = []
    await assert.rejects(
      async () => {
        for await (const event of iterateModel({
          endpoint: ENDPOINT,
          target: TARGET,
          request: request(),
          runtime: 'node',
        })) delivered.push(event)
      },
      error => error instanceof LlmApiError && error.type === 'overloaded_error',
    )
    assert.equal(calls, 1)
    assert.deepEqual(
      delivered.filter(event => event.type === 'item.delta').map(event => event.delta),
      [{ kind: 'text', text: 'delivered' }],
    )
    assert.equal(delivered.some(event => event.type === 'result'), false)
  })

  it('aborts after a delivered delta without replaying or emitting result', async () => {
    const controller = new AbortController()
    let calls = 0
    let cancelled = false
    const firstChunk = new TextEncoder().encode([
      'event: message_start',
      `data: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: 'msg_post_delta_abort',
          type: 'message',
          role: 'assistant',
          model: 'claude-post-delta-abort',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      })}`,
      '',
      'event: content_block_start',
      `data: ${JSON.stringify({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })}`,
      '',
      'event: content_block_delta',
      `data: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'visible before abort' },
      })}`,
      '',
    ].join('\n') + '\n')
    let reads = 0
    const reader = {
      read() {
        reads++
        if (reads === 1) return Promise.resolve({ done: false, value: firstChunk })
        return new Promise(() => {})
      },
      cancel() {
        cancelled = true
        return Promise.resolve()
      },
      releaseLock() {},
    }
    globalThis.fetch = async () => {
      calls++
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: { getReader: () => reader },
      }
    }

    const delivered = []
    await assert.rejects(
      async () => {
        for await (const event of iterateModel({
          endpoint: ENDPOINT,
          target: TARGET,
          request: request(),
          runtime: 'node',
          signal: controller.signal,
        })) {
          delivered.push(event)
          if (event.type === 'item.delta') {
            controller.abort(new Error('post-delta cancelled'))
          }
        }
      },
      error => error?.name === 'AbortError' && error.message === 'post-delta cancelled',
    )

    assert.equal(calls, 1)
    assert.equal(cancelled, true)
    assert.deepEqual(
      delivered.filter(event => event.type === 'item.delta').map(event => event.delta),
      [{ kind: 'text', text: 'visible before abort' }],
    )
    assert.equal(delivered.some(event => event.type === 'result'), false)
  })

  it('aborts a pending stream body read, cancels the reader, and emits no result', async () => {
    const controller = new AbortController()
    let cancelled = false
    let markReading
    const reading = new Promise(resolve => { markReading = resolve })
    const reader = {
      read() {
        markReading()
        return new Promise(() => {})
      },
      cancel() {
        cancelled = true
        return Promise.resolve()
      },
      releaseLock() {},
    }
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: { getReader: () => reader },
    })

    const delivered = []
    const pending = (async () => {
      for await (const event of iterateModel({
        endpoint: ENDPOINT,
        target: TARGET,
        request: request(),
        runtime: 'node',
        signal: controller.signal,
      })) delivered.push(event)
    })()
    await reading
    controller.abort(new Error('body read cancelled'))

    await assert.rejects(
      pending,
      error => error?.name === 'AbortError' && error.message === 'body read cancelled',
    )
    assert.equal(cancelled, true)
    assert.equal(delivered.some(event => event.type === 'result'), false)
  })
})

describe('public low-level compatibility boundary', () => {
  it('does not expose Anthropic through the legacy body/choices facade yet', async () => {
    let dispatched = false
    globalThis.fetch = async () => {
      dispatched = true
      throw new Error('must not dispatch')
    }

    await assert.rejects(
      syncChat({
        url: ENDPOINT.url,
        apiKey: ENDPOINT.apiKey,
        protocol: 'anthropic-messages',
        body: { model: 'claude-transport-test', messages: [] },
      }),
      /legacy projection.*anthropic-messages.*not available yet/,
    )
    await assert.rejects(
      collect(streamChatIter({
        url: ENDPOINT.url,
        apiKey: ENDPOINT.apiKey,
        protocol: 'anthropic-messages',
        body: { model: 'claude-transport-test', messages: [] },
      })),
      /legacy projection.*anthropic-messages.*not available yet/,
    )
    assert.equal(dispatched, false)
  })
})

// Validates: Requirements 10.1-10.4, 10.11, 10.12, 13.7, 15.3
describe('Anthropic sanitized transport errors', () => {
  it('sanitizes JSON errors before exposing them or emitting failure telemetry', async () => {
    const secret = 'transport-json-secret-signature-redacted-data'
    const emitted = []
    globalThis.fetch = async () => jsonResponse({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message:
          `bad input x-api-key=${ENDPOINT.apiKey} ` +
          `signature=${secret} data=${secret}`,
        signature: secret,
        data: secret,
      },
      request_id: 'req_json_body',
      raw_request: { credential: secret },
    }, {
      status: 400,
      headers: {
        'request-id': 'req_json_header',
        'x-should-retry': 'false',
        'retry-after': '2',
        'authorization': `Bearer ${secret}`,
        'x-api-key': ENDPOINT.apiKey,
        'x-private-error': secret,
      },
    })

    let thrown
    try {
      await invokeModel({
        endpoint: ENDPOINT,
        target: TARGET,
        request: request(),
        runtime: 'node',
        telemetry: {
          ctx: {
            operationName: 'test.anthropic.error',
            traceId: 'a'.repeat(32),
            parentSpanId: null,
            bus: { emit: (type, payload) => emitted.push({ type, payload }) },
          },
        },
      })
    } catch (error) {
      thrown = error
    }

    assert.ok(thrown instanceof LlmApiError)
    assert.equal(thrown.status, 400)
    assert.equal(thrown.type, 'invalid_request_error')
    assert.equal(thrown.requestId, 'req_json_header')
    assert.equal(thrown.protocol, 'anthropic-messages')
    assert.deepEqual(thrown.headers, {
      'content-type': 'application/json',
      'request-id': 'req_json_header',
      'x-should-retry': 'false',
      'retry-after': '2',
    })
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].type, 'llm.call')
    assert.equal(emitted[0].payload.ok, false)
    assert.equal(emitted[0].payload['gen_ai.system'], 'anthropic')
    assert.equal(
      emitted[0].payload['gen_ai.response.request_id'],
      'req_json_header',
    )

    const exposed = JSON.stringify({
      message: thrown.message,
      body: thrown.body,
      headers: thrown.headers,
      telemetry: emitted,
    })
    assert.equal(exposed.includes(secret), false)
    assert.equal(exposed.includes(ENDPOINT.apiKey), false)
    assert.ok(thrown.body.length <= 2048)
  })

  it('bounds and sanitizes non-JSON and oversized HTTP error bodies', async () => {
    const secret = 'transport-non-json-secret-sentinel'
    const oversized = [
      'gateway rejected request',
      `Authorization: Bearer ${secret}`,
      `data:image/png;base64,${'Q'.repeat(300)}`,
      'z'.repeat(30_000),
    ].join('\n')
    globalThis.fetch = async () => new Response(oversized, {
      status: 422,
      headers: {
        'content-type': 'text/plain',
        'request-id': 'req_non_json_transport',
        'set-cookie': `session=${secret}`,
      },
    })

    await assert.rejects(
      invokeModel({
        endpoint: ENDPOINT,
        target: TARGET,
        request: request(),
        runtime: 'node',
      }),
      error => {
        assert.ok(error instanceof LlmApiError)
        assert.equal(error.status, 422)
        assert.equal(error.type, 'unknown_error')
        assert.equal(error.requestId, 'req_non_json_transport')
        assert.deepEqual(error.headers, {
          'content-type': 'text/plain',
          'request-id': 'req_non_json_transport',
        })
        assert.ok(error.body.length <= 2048)
        assert.equal(error.body.includes(secret), false)
        assert.match(JSON.parse(error.body).error.message, /^gateway rejected request/)
        return true
      },
    )
  })

  it('keeps the sanitized request id on named-SSE failure telemetry', async () => {
    const secret = 'transport-stream-telemetry-secret'
    const observed = telemetryCapture('agent.chat')
    globalThis.fetch = async () => namedSseResponse([{
      event: 'error',
      data: {
        error: {
          type: 'overloaded_error',
          message: `temporary failure signature=${secret}`,
        },
      },
    }], {
      headers: {
        'request-id': 'req_stream_failure_telemetry',
        'x-should-retry': 'false',
      },
    })

    await assert.rejects(
      collect(iterateModel({
        endpoint: ENDPOINT,
        target: TARGET,
        request: request(),
        runtime: 'node',
        telemetry: observed.telemetry,
      })),
      error => error instanceof LlmApiError
        && error.requestId === 'req_stream_failure_telemetry',
    )

    assert.equal(observed.events.length, 1)
    assert.equal(observed.events[0].ok, false)
    assert.equal(observed.events[0].error.type, 'api_error')
    assert.equal(
      observed.events[0]['gen_ai.response.request_id'],
      'req_stream_failure_telemetry',
    )
    assert.equal(JSON.stringify(observed.events[0]).includes(secret), false)
  })

  it('applies the same safe fields to a named-SSE error after delivered deltas', async () => {
    const secret = 'transport-stream-secret-signature-redacted-data'
    globalThis.fetch = async () => namedSseResponse([
      {
        event: 'message_start',
        data: {
          message: {
            id: 'msg_stream_error',
            type: 'message',
            role: 'assistant',
            model: 'claude-stream-error',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        },
      },
      {
        event: 'content_block_start',
        data: { index: 0, content_block: { type: 'text', text: '' } },
      },
      {
        event: 'content_block_delta',
        data: { index: 0, delta: { type: 'text_delta', text: 'delivered' } },
      },
      {
        event: 'error',
        data: {
          error: {
            type: 'overloaded_error',
            message: `temporary failure ${secret}`,
            signature: secret,
            data: secret,
          },
        },
      },
    ], {
      headers: {
        'request-id': 'req_stream_transport',
        'x-should-retry': 'true',
        'authorization': `Bearer ${secret}`,
      },
    })

    const delivered = []
    let thrown
    try {
      for await (const event of iterateModel({
        endpoint: ENDPOINT,
        target: TARGET,
        request: request(),
        runtime: 'node',
      })) {
        delivered.push(event)
      }
    } catch (error) {
      thrown = error
    }

    assert.ok(thrown instanceof LlmApiError)
    assert.equal(thrown.status, 200)
    assert.equal(thrown.type, 'overloaded_error')
    assert.equal(thrown.requestId, 'req_stream_transport')
    assert.equal(thrown.protocol, 'anthropic-messages')
    assert.deepEqual(thrown.headers, {
      'content-type': 'text/event-stream',
      'request-id': 'req_stream_transport',
      'x-should-retry': 'true',
    })
    assert.equal(thrown.message.includes(secret), false)
    assert.equal(thrown.body.includes(secret), false)
    assert.deepEqual(
      delivered.filter(event => event.type === 'item.delta').map(event => event.delta),
      [{ kind: 'text', text: 'delivered' }],
    )
    assert.equal(delivered.some(event => event.type === 'result'), false)
  })
})
