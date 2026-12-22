import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { createModelRequest } from './model-io/model-request.js'
import { TelemetryBus, newSpanId, newTraceId } from './telemetry.js'
import {
  invokeModel,
  iterateModel,
  syncChat,
} from './llm-client.js'

// Validates: Requirements 1.10, 1.11, 14.2, 14.9, 14.10,
// 19.1, 19.9, 21.1, 21.2, 21.3

const ORIGINAL_FETCH = globalThis.fetch
const ENDPOINT = {
  url: 'https://api.openai.com/v1/chat/completions',
  apiKey: 'sk-internal-test',
}
const TARGET = {
  protocol: 'openai-chat-completions',
  protocolOptions: {},
}

function jsonResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(
    typeof value === 'string' ? value : JSON.stringify(value),
    {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    },
  )
}

function sseResponse(records) {
  const bytes = new TextEncoder().encode(records.join('\n\n') + '\n\n')
  const splitAt = Math.max(1, Math.floor(bytes.length / 3))
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, splitAt))
      controller.enqueue(bytes.slice(splitAt, splitAt * 2))
      controller.enqueue(bytes.slice(splitAt * 2))
      controller.close()
    },
  })
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function telemetryFixture(operationName) {
  const bus = new TelemetryBus()
  const events = []
  bus.on('llm.call', event => events.push(event))
  return {
    events,
    telemetry: {
      ctx: {
        traceId: newTraceId(),
        parentSpanId: newSpanId(),
        operationName,
        bus,
      },
    },
  }
}

function toolRequest(model = 'gpt-internal') {
  return createModelRequest({
    model,
    instructions: [{
      scope: 'conversation',
      role: 'system',
      content: 'Use tools when needed.',
    }],
    input: [{ kind: 'message', role: 'user', content: 'Weather in Paris?' }],
    tools: [{
      name: 'lookup_weather',
      description: 'Look up weather by city.',
      inputSchema: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
      },
    }],
    generation: {
      maxOutputTokens: 64,
      temperature: 0.2,
      reasoningEffort: 'medium',
    },
  })
}

async function collect(iterable) {
  const events = []
  for await (const event of iterable) events.push(event)
  return events
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

describe('legacy low-level protocol selection', () => {
  it('keeps the explicit OpenAI protocol on the exact body-input fast path', async () => {
    const requests = []
    globalThis.fetch = async (url, init) => {
      requests.push({ url, ...init })
      return jsonResponse({
        choices: [{ message: { content: 'legacy' }, finish_reason: 'stop' }],
      })
    }

    const result = await syncChat({
      url: ENDPOINT.url,
      apiKey: ENDPOINT.apiKey,
      protocol: 'openai-chat-completions',
      body: {
        model: 'gpt-legacy-fast-path',
        messages: [{ role: 'user', content: 'hello' }],
      },
    })

    assert.equal(requests.length, 1)
    assert.equal(
      requests[0].body,
      '{"model":"gpt-legacy-fast-path","messages":[{"role":"user","content":"hello"}],"stream":false}',
    )
    assert.deepEqual(result, {
      choices: [{ message: { content: 'legacy' }, finish_reason: 'stop' }],
    })
  })

  it('rejects unknown low-level protocols before fetch', async () => {
    let dispatched = false
    globalThis.fetch = async () => {
      dispatched = true
      throw new Error('must not dispatch')
    }

    await assert.rejects(
      syncChat({
        url: ENDPOINT.url,
        apiKey: ENDPOINT.apiKey,
        protocol: 'openai-responses-preview',
        body: { model: 'unused', messages: [] },
      }),
      /Expected one of: openai-chat-completions, anthropic-messages, openai-responses/,
    )
    assert.equal(dispatched, false)
  })
})

describe('invokeModel internal protocol-neutral sync boundary', () => {
  it('retries through shared transport and returns a ModelTurnResult without choices', async () => {
    const requests = []
    let call = 0
    globalThis.fetch = async (url, init) => {
      requests.push({ url, ...init })
      call++
      if (call === 1) {
        return jsonResponse('rate limited', {
          status: 429,
          headers: { 'retry-after-ms': '0' },
        })
      }
      return jsonResponse({
        id: 'chatcmpl-internal-sync',
        model: 'gpt-internal-2027-01-01',
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call-weather',
              type: 'function',
              function: {
                name: 'lookup_weather',
                arguments: '{"city":"Paris"}',
              },
            }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: {
          prompt_tokens: 20,
          completion_tokens: 7,
          prompt_tokens_details: { cached_tokens: 4 },
        },
      })
    }

    const observed = telemetryFixture('internal.invoke')
    const result = await invokeModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: toolRequest(),
      telemetry: observed.telemetry,
    })

    assert.equal(requests.length, 2)
    assert.deepEqual(requests.map(request => ({
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: request.body,
    })), [0, 1].map(() => ({
      url: ENDPOINT.url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ENDPOINT.apiKey}`,
      },
      body: '{"model":"gpt-internal","messages":[{"role":"system","content":"Use tools when needed."},{"role":"user","content":"Weather in Paris?"}],"temperature":0.2,"max_tokens":64,"reasoning_effort":"medium","tools":[{"type":"function","function":{"name":"lookup_weather","description":"Look up weather by city.","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}],"stream":false}',
    })))

    assert.equal(Object.hasOwn(result, 'choices'), false)
    assert.equal(result.text, '')
    assert.deepEqual(result.termination, {
      kind: 'local_tool_calls',
      providerReason: 'tool_calls',
    })
    assert.deepEqual(result.toolCalls, [{
      id: 'call-weather',
      name: 'lookup_weather',
      arguments: { city: 'Paris' },
      argumentsJson: '{"city":"Paris"}',
      executable: true,
    }])
    assert.deepEqual(result.usage, {
      input_tokens: 20,
      output_tokens: 7,
      cached_tokens: 4,
      reasoning_tokens: null,
    })
    assert.equal(result.model, 'gpt-internal-2027-01-01')
    assert.equal(result.responseId, 'chatcmpl-internal-sync')

    assert.equal(observed.events.length, 1)
    assert.equal(observed.events[0]['gen_ai.system'], 'openai')
    assert.equal(observed.events[0]['gen_ai.request.model'], 'gpt-internal')
    assert.equal(observed.events[0]['gen_ai.request.max_tokens'], 64)
    assert.deepEqual(observed.events[0]['gen_ai.response.finish_reasons'], ['tool_calls'])
    assert.equal(observed.events[0]['gen_ai.usage.input_tokens'], 20)
    assert.equal(observed.events[0].ok, true)
  })

  it('rejects an undeclared protocol before dispatch', async () => {
    let dispatched = false
    globalThis.fetch = async () => {
      dispatched = true
      throw new Error('must not dispatch')
    }

    await assert.rejects(
      invokeModel({
        endpoint: ENDPOINT,
        target: { protocol: 'openai-responses-preview', protocolOptions: {} },
        request: toolRequest(),
      }),
      error => {
        assert.match(error.message, /openai-responses-preview/)
        assert.match(error.message, /openai-chat-completions/)
        assert.match(error.message, /anthropic-messages/)
        assert.match(error.message, /openai-responses/)
        return true
      },
    )
    assert.equal(dispatched, false)
  })
})

describe('iterateModel internal protocol-neutral stream boundary', () => {
  it('yields ModelStreamEvent lifecycle and ends with exactly one result', async () => {
    const requests = []
    globalThis.fetch = async (url, init) => {
      requests.push({ url, ...init })
      return sseResponse([
        'data: {"model":"gpt-internal-stream","choices":[{"index":0,"delta":{"reasoning_content":"Need weather. ","content":"Checking "},"finish_reason":null}]}',
        'data: {"model":"gpt-internal-stream","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call-stream","type":"function","function":{"name":"lookup_weather","arguments":"{\\"city\\":"}}]},"finish_reason":null}]}',
        'data: {"model":"gpt-internal-stream","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Paris\\"}"}}]},"finish_reason":null}]}',
        'data: {"model":"gpt-internal-stream","choices":[],"usage":{"prompt_tokens":30,"completion_tokens":9,"completion_tokens_details":{"reasoning_tokens":3}}}',
        'data: {"model":"gpt-internal-stream","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
        'data: [DONE]',
      ])
    }

    const observed = telemetryFixture('internal.iterate')
    const events = await collect(iterateModel({
      endpoint: ENDPOINT,
      target: TARGET,
      request: toolRequest('gpt-internal-stream'),
      telemetry: observed.telemetry,
    }))

    assert.equal(requests.length, 1)
    const sent = JSON.parse(requests[0].body)
    assert.equal(sent.model, 'gpt-internal-stream')
    assert.equal(sent.stream, true)
    assert.deepEqual(sent.stream_options, { include_usage: true })

    const results = events.filter(event => event.type === 'result')
    assert.equal(results.length, 1)
    assert.strictEqual(events.at(-1), results[0], 'result must be the terminal event')
    assert.equal(events.some(event => event.type === 'done'), false)
    assert.equal(events.some(event => event.type === 'delta'), false)

    assert.deepEqual(
      events
        .filter(event => event.type === 'item.delta')
        .map(event => event.delta),
      [
        { kind: 'reasoning', text: 'Need weather. ' },
        { kind: 'text', text: 'Checking ' },
        { kind: 'tool_arguments', text: '{"city":' },
        { kind: 'tool_arguments', text: '"Paris"}' },
      ],
    )
    assert.equal(events.filter(event => event.type === 'item.start').length, 3)
    assert.equal(events.filter(event => event.type === 'item.done').length, 3)
    assert.equal(events.filter(event => event.type === 'usage').length, 1)

    const result = results[0].result
    assert.equal(result.text, 'Checking ')
    assert.equal(result.reasoningText, 'Need weather. ')
    assert.deepEqual(result.termination, {
      kind: 'local_tool_calls',
      providerReason: 'tool_calls',
    })
    assert.deepEqual(result.toolCalls[0], {
      id: 'call-stream',
      name: 'lookup_weather',
      arguments: { city: 'Paris' },
      argumentsJson: '{"city":"Paris"}',
      executable: true,
    })
    assert.deepEqual(result.usage, {
      input_tokens: 30,
      output_tokens: 9,
      cached_tokens: null,
      reasoning_tokens: 3,
    })
    assert.equal(result.model, 'gpt-internal-stream')

    assert.equal(observed.events.length, 1)
    assert.equal(observed.events[0]['gen_ai.system'], 'openai')
    assert.equal(observed.events[0]['gen_ai.response.model'], 'gpt-internal-stream')
    assert.deepEqual(observed.events[0]['gen_ai.response.finish_reasons'], ['tool_calls'])
    assert.equal(observed.events[0].ok, true)
  })

  it('does not yield a result when the provider stream is incomplete', async () => {
    globalThis.fetch = async () => sseResponse([
      'data: {"model":"gpt-internal-stream","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}',
    ])

    const delivered = []
    await assert.rejects(
      async () => {
        for await (const event of iterateModel({
          endpoint: ENDPOINT,
          target: TARGET,
          request: toolRequest('gpt-internal-stream'),
        })) {
          delivered.push(event)
        }
      },
      error => error.name === 'LlmStreamIncompleteError',
    )
    assert.equal(delivered.some(event => event.type === 'result'), false)
    assert.equal(delivered.some(event => event.type === 'item.delta'), true)
  })
})
