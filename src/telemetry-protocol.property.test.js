import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'

import { invokeModel, iterateModel } from './llm-client.js'
import {
  createMessageInput,
  createModelRequest,
} from './model-io/model-request.js'
import {
  ANTHROPIC_MESSAGES_PROTOCOL,
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  resolveProtocolAdapter,
} from './protocols/index.js'

const PROPERTY_SEED_ENV = 'PROPERTY19_SEED'
const PROPERTY_RUNS = 120
const ORIGINAL_FETCH = globalThis.fetch

const SAFE_ID_TAIL_CHARACTERS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._:/-']
const SAFE_ID_BODY_CHARACTERS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789']
const URL_PATH_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789-']

const safeRequestIdArbitrary = fc
  .array(fc.constantFrom(...SAFE_ID_TAIL_CHARACTERS), { maxLength: 199 })
  .map(characters => `R${characters.join('')}`)

const unsafeRequestIdArbitrary = fc.oneof(
  fc.array(fc.constantFrom(...SAFE_ID_BODY_CHARACTERS), { minLength: 1, maxLength: 48 })
    .map(characters => `sk-${characters.join('')}`),
  fc.array(fc.constantFrom(...SAFE_ID_BODY_CHARACTERS), { minLength: 1, maxLength: 48 })
    .map(characters => `-${characters.join('')}`),
  fc.array(fc.constantFrom(...SAFE_ID_BODY_CHARACTERS), { minLength: 1, maxLength: 48 })
    .map(characters => `unsafe request ${characters.join('')}`),
  fc.array(fc.constantFrom(...SAFE_ID_BODY_CHARACTERS), { minLength: 1, maxLength: 48 })
    .map(characters => `R${characters.join('')}\ninvalid`),
  fc.array(fc.constantFrom(...SAFE_ID_BODY_CHARACTERS), { minLength: 1, maxLength: 48 })
    .map(characters => `R${characters.join('')}é`),
  fc.constant('R'.repeat(201)),
  fc.constant(''),
)

const urlKindArbitrary = fc.constantFrom(
  'openai',
  'deepseek',
  'anthropic',
  'qwen',
  'x-grok',
  'moonshot',
  'zhipu',
  'xiaomi',
  'unknown',
)

const customUrlArbitrary = fc.record({
  kind: urlKindArbitrary,
  path: fc.array(fc.constantFrom(...URL_PATH_CHARACTERS), {
    minLength: 1,
    maxLength: 24,
  }).map(characters => characters.join('')),
}).map(({ kind, path }) => {
  const hosts = {
    openai: 'proxy.api.openai.com',
    deepseek: 'edge.api.deepseek.com',
    anthropic: 'relay.api.anthropic.com',
    qwen: 'proxy.dashscope.aliyuncs.com',
    'x-grok': 'edge.api.x.ai',
    moonshot: 'proxy.api.moonshot.cn',
    zhipu: 'relay.open.bigmodel.cn',
    xiaomi: 'proxy.api.xiaomimimo.com',
    unknown: `custom-${path}.example.test`,
  }
  return {
    url: `https://${hosts[kind]}/generated/${path}`,
    openAISystem: kind,
  }
})

const scenarioArbitrary = fc.record({
  safeRequestId: safeRequestIdArbitrary,
  unsafeRequestId: unsafeRequestIdArbitrary,
  customUrl: customUrlArbitrary,
  reverseProtocols: fc.boolean(),
  reverseModes: fc.boolean(),
  reverseOutcomes: fc.boolean(),
  unsafeFirst: fc.boolean(),
})

function configuredPropertySeed() {
  const value = process.env[PROPERTY_SEED_ENV]
  if (value === undefined || value === '') return undefined
  const seed = Number(value)
  if (!Number.isSafeInteger(seed)) {
    throw new TypeError(`${PROPERTY_SEED_ENV} must be a safe integer`)
  }
  return seed
}

const propertySeed = configuredPropertySeed()
const propertyConfiguration = {
  numRuns: PROPERTY_RUNS,
  ...(propertySeed === undefined ? {} : { seed: propertySeed }),
}

function reversedWhen(values, reverse) {
  return reverse ? [...values].reverse() : values
}

function isSafeTelemetryRequestId(value) {
  return typeof value === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value)
    && !/^sk-/i.test(value)
}

function createRequest(protocol) {
  const target = {
    protocol,
    protocolOptions: protocol === ANTHROPIC_MESSAGES_PROTOCOL
      ? { version: '2026-10-21' }
      : {},
  }
  return createModelRequest({
    model: protocol === ANTHROPIC_MESSAGES_PROTOCOL
      ? 'claude-property-19'
      : 'openai-property-19',
    input: [createMessageInput({ role: 'user', content: 'hello' })],
    tools: [],
    generation: {},
    target,
  })
}

function responseHeaders(requestId, contentType) {
  const values = new Map([
    ['content-type', contentType],
    ['request-id', requestId],
  ])
  return {
    get(name) {
      return values.get(String(name).toLowerCase()) ?? null
    },
    entries() {
      return values.entries()
    },
  }
}

function bodyStream(source) {
  const bytes = new TextEncoder().encode(source)
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function jsonResponse(value, { requestId, status = 200 } = {}) {
  const text = JSON.stringify(value)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: responseHeaders(requestId, 'application/json'),
    body: null,
    async json() { return structuredClone(value) },
    async text() { return text },
  }
}

function sseResponse(source, requestId) {
  return {
    ok: true,
    status: 200,
    headers: responseHeaders(requestId, 'text/event-stream'),
    body: bodyStream(source),
    async json() { return {} },
    async text() { return source },
  }
}

function anthropicSuccessResponse() {
  return {
    id: 'msg_property_19',
    type: 'message',
    role: 'assistant',
    model: 'claude-property-19-result',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 1 },
  }
}

function openAISuccessResponse() {
  return {
    id: 'chatcmpl_property_19',
    model: 'openai-property-19-result',
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 1 },
  }
}

function anthropicSuccessSse() {
  const records = [
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: 'msg_property_19_stream',
          type: 'message',
          role: 'assistant',
          model: 'claude-property-19-stream-result',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 0 },
        },
      },
    },
    {
      event: 'content_block_start',
      data: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
    },
    {
      event: 'content_block_delta',
      data: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'ok' },
      },
    },
    {
      event: 'content_block_stop',
      data: { type: 'content_block_stop', index: 0 },
    },
    {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    },
    {
      event: 'message_stop',
      data: { type: 'message_stop' },
    },
  ]
  return records.map(({ event, data }) => (
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  )).join('')
}

function openAISuccessSse() {
  return [
    `data: ${JSON.stringify({
      model: 'openai-property-19-stream-result',
      choices: [{ delta: { content: 'ok' }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    })}\n\n`,
    'data: [DONE]\n\n',
  ].join('')
}

function anthropicErrorSse() {
  return [
    'event: error',
    `data: ${JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'property failure' },
    })}`,
    '',
    '',
  ].join('\n')
}

function responseFor({ protocol, mode, outcome, requestId }) {
  if (outcome === 'error') {
    if (protocol === ANTHROPIC_MESSAGES_PROTOCOL && mode === 'stream') {
      return sseResponse(anthropicErrorSse(), requestId)
    }
    return jsonResponse(
      protocol === ANTHROPIC_MESSAGES_PROTOCOL
        ? {
            type: 'error',
            error: { type: 'invalid_request_error', message: 'property failure' },
            request_id: requestId,
          }
        : { error: { message: 'property failure' } },
      { requestId, status: 400 },
    )
  }

  if (mode === 'stream') {
    return sseResponse(
      protocol === ANTHROPIC_MESSAGES_PROTOCOL
        ? anthropicSuccessSse()
        : openAISuccessSse(),
      requestId,
    )
  }

  return jsonResponse(
    protocol === ANTHROPIC_MESSAGES_PROTOCOL
      ? anthropicSuccessResponse()
      : openAISuccessResponse(),
    { requestId },
  )
}

function telemetryCapture() {
  const events = []
  return {
    events,
    telemetry: {
      ctx: {
        operationName: 'property.request-id',
        traceId: 'a'.repeat(32),
        parentSpanId: 'b'.repeat(16),
        bus: {
          emit(type, payload) {
            if (type === 'llm.call') events.push(payload)
          },
        },
      },
    },
  }
}

async function invokeScenario({ protocol, mode, outcome, requestId, url }) {
  const observed = telemetryCapture()
  const request = createRequest(protocol)
  const target = request.target
  globalThis.fetch = async () => responseFor({
    protocol,
    mode,
    outcome,
    requestId,
  })

  let result
  let error
  try {
    if (mode === 'sync') {
      result = await invokeModel({
        endpoint: { url, apiKey: 'property-19-api-key' },
        target,
        request,
        runtime: 'node',
        telemetry: observed.telemetry,
      })
    } else {
      for await (const event of iterateModel({
        endpoint: { url, apiKey: 'property-19-api-key' },
        target,
        request,
        runtime: 'node',
        telemetry: observed.telemetry,
      })) {
        if (event.type === 'result') result = event.result
      }
    }
  } catch (caught) {
    error = caught
  }

  assert.equal(observed.events.length, 1)
  assert.equal(resolveProtocolAdapter(protocol).protocol, protocol)
  assert.equal(request.target.protocol, protocol)
  assert.equal(error === undefined, outcome === 'success')
  assert.equal(result !== undefined, outcome === 'success')

  return {
    result,
    error,
    telemetry: observed.events[0],
  }
}

function assertRequestIdAbsent(value, key) {
  assert.equal(Object.hasOwn(value, key), false)
}

function assertAnthropicCorrelation({ result, error, telemetry }, requestId, safe, outcome) {
  assert.equal(telemetry['gen_ai.system'], 'anthropic')
  assert.equal(telemetry.ok, outcome === 'success')

  if (outcome === 'success') {
    assert.equal(result.providerMetadata.protocol, ANTHROPIC_MESSAGES_PROTOCOL)
    if (safe) {
      assert.equal(result.requestId, requestId)
      assert.equal(result.providerMetadata.request_id, requestId)
    } else {
      assertRequestIdAbsent(result, 'requestId')
      assertRequestIdAbsent(result.providerMetadata, 'request_id')
    }
  } else {
    assert.equal(error.protocol, ANTHROPIC_MESSAGES_PROTOCOL)
    if (safe) {
      assert.equal(error.requestId, requestId)
      assert.equal(error.headers['request-id'], requestId)
    } else {
      assertRequestIdAbsent(error, 'requestId')
      assert.equal(error.headers?.['request-id'], undefined)
      if (requestId.length > 0) {
        assert.equal(error.message.includes(requestId), false)
        assert.equal(error.body.includes(requestId), false)
      }
    }
  }

  if (safe) {
    assert.equal(telemetry['gen_ai.response.request_id'], requestId)
  } else {
    assertRequestIdAbsent(telemetry, 'gen_ai.response.request_id')
  }
}

function assertOpenAICompatibility({ result, error, telemetry }, expectedSystem, outcome) {
  assert.equal(telemetry['gen_ai.system'], expectedSystem)
  assert.equal(telemetry.ok, outcome === 'success')
  assertRequestIdAbsent(telemetry, 'gen_ai.response.request_id')

  if (outcome === 'success') {
    assertRequestIdAbsent(result, 'requestId')
    assertRequestIdAbsent(result.providerMetadata, 'request_id')
  } else {
    assertRequestIdAbsent(error, 'requestId')
    assert.equal(Object.hasOwn(error, 'protocol'), false)
  }
}

// Feature: anthropic-messages-protocol, Property 19: Request IDs and protocol identity survive normalization safely
// **Validates: Requirements 10.2, 11.1, 11.3, 11.7**
test(`Property 19: Request IDs and protocol identity survive normalization safely (seed=${propertySeed ?? 'default'}, numRuns=${PROPERTY_RUNS})`, async () => {
  try {
    await fc.assert(
      fc.asyncProperty(scenarioArbitrary, async scenario => {
        assert.equal(isSafeTelemetryRequestId(scenario.safeRequestId), true)
        assert.equal(isSafeTelemetryRequestId(scenario.unsafeRequestId), false)

        const protocols = reversedWhen([
          ANTHROPIC_MESSAGES_PROTOCOL,
          OPENAI_CHAT_COMPLETIONS_PROTOCOL,
        ], scenario.reverseProtocols)
        const modes = reversedWhen(['sync', 'stream'], scenario.reverseModes)
        const outcomes = reversedWhen(['success', 'error'], scenario.reverseOutcomes)
        const requestIds = scenario.unsafeFirst
          ? [
              { value: scenario.unsafeRequestId, safe: false },
              { value: scenario.safeRequestId, safe: true },
            ]
          : [
              { value: scenario.safeRequestId, safe: true },
              { value: scenario.unsafeRequestId, safe: false },
            ]

        for (const protocol of protocols) {
          for (const mode of modes) {
            for (const outcome of outcomes) {
              for (const requestId of requestIds) {
                const observed = await invokeScenario({
                  protocol,
                  mode,
                  outcome,
                  requestId: requestId.value,
                  url: scenario.customUrl.url,
                })

                if (protocol === ANTHROPIC_MESSAGES_PROTOCOL) {
                  assertAnthropicCorrelation(
                    observed,
                    requestId.value,
                    requestId.safe,
                    outcome,
                  )
                } else {
                  assertOpenAICompatibility(
                    observed,
                    scenario.customUrl.openAISystem,
                    outcome,
                  )
                }
              }
            }
          }
        }
      }),
      propertyConfiguration,
    )
  } finally {
    globalThis.fetch = ORIGINAL_FETCH
  }
})
