import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { UnsupportedContentError } from '../../content/errors.js'
import {
  buildOrderedModelInput,
  createLocalFunctionTool,
  createLocalToolCallInput,
  createLocalToolResultInput,
  createMessageInput,
  createModelInstruction,
  createModelRequest,
  createProviderReplayInput,
} from '../../model-io/model-request.js'
import { createProviderState } from '../../model-io/provider-state.js'
import {
  LlmProtocolAdaptationError,
  resolveProtocolAdapter,
} from '../index.js'
import {
  encodeAnthropicEntries,
  encodeAnthropicRequest,
} from './request.js'

const PROTOCOL = 'anthropic-messages'
const PNG_DATA = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'
const PNG_URL = `data:image/png;base64,${PNG_DATA}`
const WEATHER_SCHEMA = {
  type: 'object',
  properties: { city: { type: 'string' } },
  required: ['city'],
}

function request(overrides = {}) {
  return createModelRequest({
    model: 'claude-test',
    instructions: [],
    input: [createMessageInput({ role: 'user', content: 'hello' })],
    tools: [],
    generation: {},
    target: {
      protocol: PROTOCOL,
      protocolOptions: { version: '2026-10-21' },
    },
    ...overrides,
  })
}

function prepare(modelRequest, options = {}) {
  return encodeAnthropicRequest({
    apiKey: 'anthropic-test-key',
    request: modelRequest,
    target: modelRequest.target,
    runtime: 'node',
    ...options,
  })
}

// Validates: Requirements 2.1-2.17, 16.1, 16.17
describe('Anthropic request envelope', () => {
  it('uses Anthropic POST headers and the protocol max_tokens default while omitting OpenAI fields', () => {
    const modelRequest = request({
      generation: {
        temperature: 0.7,
        stopSequences: ['stop'],
        toolChoice: 'required',
      },
    })
    const prepared = prepare(modelRequest)

    assert.equal(prepared.method, 'POST')
    assert.deepEqual(prepared.headers, {
      'Content-Type': 'application/json',
      'x-api-key': 'anthropic-test-key',
      'anthropic-version': '2026-10-21',
    })
    assert.deepEqual(prepared.wireBody, {
      model: 'claude-test',
      max_tokens: 4096,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'hello' }],
      }],
    })
    for (const key of [
      'temperature',
      'top_p',
      'top_k',
      'reasoning_effort',
      'stream_options',
      'effort',
      'stop',
      'tool_choice',
    ]) {
      assert.equal(Object.hasOwn(prepared.wireBody, key), false, key)
    }
    assert.equal(Object.hasOwn(prepared.headers, 'Authorization'), false)
    assert.equal(Object.hasOwn(prepared.headers, 'anthropic-dangerous-direct-browser-access'), false)
    assert.equal(modelRequest.input[0].content, 'hello')
  })

  it('maps explicit output cap, effort, thinking, beta, and stream without retaining option references', () => {
    const modelRequest = request({
      generation: {
        maxOutputTokens: 8192,
        reasoningEffort: 'high',
        temperature: 0.2,
      },
      target: {
        protocol: PROTOCOL,
        protocolOptions: {
          version: '2026-10-21',
          beta: ['feature-a', 'feature-b'],
          thinking: {
            type: 'enabled',
            budget_tokens: 2048,
            display: 'summarized',
          },
        },
      },
    })
    const before = structuredClone(modelRequest)

    const prepared = prepare(modelRequest, { stream: true })

    assert.equal(prepared.headers['anthropic-beta'], 'feature-a,feature-b')
    assert.equal(prepared.wireBody.max_tokens, 8192)
    assert.equal(prepared.wireBody.stream, true)
    assert.deepEqual(prepared.wireBody.output_config, { effort: 'high' })
    assert.deepEqual(prepared.wireBody.thinking, {
      type: 'enabled',
      budget_tokens: 2048,
      display: 'summarized',
    })
    assert.equal(Object.hasOwn(prepared.wireBody, 'reasoning_effort'), false)
    assert.equal(Object.hasOwn(prepared.wireBody, 'effort'), false)
    assert.equal(Object.hasOwn(prepared.wireBody, 'temperature'), false)
    assert.deepEqual(modelRequest, before)

    prepared.wireBody.thinking.type = 'disabled'
    assert.equal(modelRequest.target.protocolOptions.thinking.type, 'enabled')
  })

  it('adds direct-browser access only when the browser request carries Origin', () => {
    const modelRequest = request()
    const node = prepare(modelRequest, { runtime: 'node' })
    const browserWithOrigin = prepare(modelRequest, {
      runtime: { kind: 'browser', origin: true },
    })
    const browserWithoutOrigin = prepare(modelRequest, {
      runtime: { kind: 'browser', origin: false },
    })

    assert.equal(Object.hasOwn(
      node.headers,
      'anthropic-dangerous-direct-browser-access',
    ), false)
    assert.equal(
      browserWithOrigin.headers['anthropic-dangerous-direct-browser-access'],
      'true',
    )
    assert.equal(Object.hasOwn(
      browserWithoutOrigin.headers,
      'anthropic-dangerous-direct-browser-access',
    ), false)
  })

  it('honors a custom version and rejects invalid max_tokens or runtime shape before HTTP', () => {
    const custom = request({
      target: {
        protocol: PROTOCOL,
        protocolOptions: { version: '2027-01-01' },
      },
    })
    assert.equal(prepare(custom).headers['anthropic-version'], '2027-01-01')

    assert.throws(
      () => prepare({
        ...request(),
        generation: { maxOutputTokens: 0 },
      }),
      /positive safe integer/,
    )
    assert.throws(
      () => prepare(request(), {
        runtime: { kind: 'browser', browserRequestHasOrigin: 'yes' },
      }),
      /browserRequestHasOrigin must be a boolean/,
    )
  })

  it('exposes request projection through the completed built-in transport adapter', async () => {
    const adapter = resolveProtocolAdapter(PROTOCOL)
    const modelRequest = request()
    const prepared = await adapter.prepareRequest({
      apiKey: 'anthropic-test-key',
      request: modelRequest,
      target: modelRequest.target,
      stream: false,
      runtime: 'node',
    })

    assert.equal(adapter.protocol, PROTOCOL)
    assert.equal(adapter.telemetrySystem('https://custom.test/v1/messages'), 'anthropic')
    assert.equal(prepared.wireBody.max_tokens, 4096)
    assert.equal(typeof adapter.parseResponse, 'function')
    assert.equal(typeof adapter.createStreamAccumulator, 'function')
  })
})

// Validates: Requirements 3.1-3.9, 16.1
describe('Anthropic official-shape system and message fixtures', () => {
  it('moves only the leading system envelope to top-level system and preserves mid-conversation system roles', () => {
    const modelRequest = request({
      instructions: [
        createModelInstruction({ role: 'system', content: 'system one' }),
        createModelInstruction({ role: 'developer', content: 'system two' }),
      ],
      input: [
        createMessageInput({ role: 'system', content: 'leading system three' }),
        createMessageInput({ role: 'user', content: 'question one' }),
        createMessageInput({ role: 'user', content: 'question two' }),
        createMessageInput({ role: 'assistant', content: 'answer one' }),
        createMessageInput({ role: 'system', content: 'mid rule one' }),
        createMessageInput({ role: 'system', content: 'mid rule two' }),
        createMessageInput({ role: 'user', content: 'continue' }),
      ],
    })
    const before = structuredClone(modelRequest)

    const prepared = prepare(modelRequest)

    assert.deepEqual(prepared.wireBody.system, [
      { type: 'text', text: 'system one' },
      { type: 'text', text: 'system two' },
      { type: 'text', text: 'leading system three' },
    ])
    assert.deepEqual(prepared.wireBody.messages, [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'question one' },
          { type: 'text', text: 'question two' },
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'answer one' }],
      },
      {
        role: 'system',
        content: [
          { type: 'text', text: 'mid rule one' },
          { type: 'text', text: 'mid rule two' },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'text', text: 'continue' }],
      },
    ])
    assert.deepEqual(modelRequest, before)
  })

  it('keeps an empty supported content array as an empty text block', () => {
    const prepared = prepare(request({
      input: [createMessageInput({ role: 'user', content: [] })],
    }))

    assert.deepEqual(prepared.wireBody.messages, [{
      role: 'user',
      content: [{ type: 'text', text: '' }],
    }])
  })
})

// Validates: Requirements 4.1-4.11, 7.1-7.7, 16.1
describe('Anthropic official-shape tool and image fixtures', () => {
  it('keeps parallel tool calls/results ordered and places all tool results before following user text', () => {
    const modelRequest = request({
      input: [
        createMessageInput({ role: 'user', content: 'compare weather' }),
        createMessageInput({ role: 'assistant', content: 'I will check both.' }),
        createLocalToolCallInput({
          id: 'call-paris',
          name: 'weather',
          arguments: { city: 'Paris' },
        }),
        createLocalToolCallInput({
          id: 'call-tokyo',
          name: 'weather',
          arguments: { city: 'Tokyo' },
        }),
        createLocalToolResultInput({
          callId: 'call-paris',
          content: 'sunny',
        }),
        createLocalToolResultInput({
          callId: 'call-tokyo',
          content: 'tool failed safely',
          isError: true,
        }),
        createMessageInput({ role: 'user', content: 'summarize the comparison' }),
      ],
      tools: [createLocalFunctionTool({
        name: 'weather',
        description: 'Get weather',
        inputSchema: WEATHER_SCHEMA,
      })],
    })
    const before = structuredClone(modelRequest)

    const prepared = prepare(modelRequest)

    assert.deepEqual(prepared.wireBody.messages, [
      {
        role: 'user',
        content: [{ type: 'text', text: 'compare weather' }],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will check both.' },
          {
            type: 'tool_use',
            id: 'call-paris',
            name: 'weather',
            input: { city: 'Paris' },
          },
          {
            type: 'tool_use',
            id: 'call-tokyo',
            name: 'weather',
            input: { city: 'Tokyo' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call-paris', content: 'sunny' },
          {
            type: 'tool_result',
            tool_use_id: 'call-tokyo',
            content: 'tool failed safely',
            is_error: true,
          },
          { type: 'text', text: 'summarize the comparison' },
        ],
      },
    ])
    assert.deepEqual(prepared.wireBody.tools, [{
      name: 'weather',
      description: 'Get weather',
      input_schema: WEATHER_SCHEMA,
    }])
    assert.deepEqual(modelRequest, before)
    assert.notStrictEqual(prepared.wireBody.tools[0].input_schema, modelRequest.tools[0].inputSchema)

    prepared.wireBody.tools[0].input_schema.properties.city.type = 'number'
    assert.equal(modelRequest.tools[0].inputSchema.properties.city.type, 'string')
  })

  it('marks invalid canonical tool JSON non-executable and encodes only its safe normalized object', () => {
    const canonical = [
      { role: 'user', content: 'use the tool' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call-invalid',
          type: 'function',
          function: { name: 'weather', arguments: '{"city":' },
        }],
      },
      {
        role: 'tool',
        tool_call_id: 'call-invalid',
        content: 'Invalid tool arguments.',
        isError: true,
      },
    ]
    const before = structuredClone(canonical)
    const built = buildOrderedModelInput(canonical)

    assert.deepEqual(built.input[1].call, {
      id: 'call-invalid',
      name: 'weather',
      arguments: {},
      argumentsJson: '{}',
      executable: false,
      errorCode: 'invalid_arguments',
    })

    const prepared = prepare(request({
      instructions: built.instructions,
      input: built.input,
    }))
    assert.deepEqual(prepared.wireBody.messages, [
      { role: 'user', content: [{ type: 'text', text: 'use the tool' }] },
      {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: 'call-invalid',
          name: 'weather',
          input: {},
        }],
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'call-invalid',
          content: 'Invalid tool arguments.',
          is_error: true,
        }],
      },
    ])
    assert.deepEqual(canonical, before)
  })

  it('maps user data/URL images and keeps text plus images inside their owning tool_result', () => {
    const modelRequest = request({
      input: [
        createMessageInput({
          role: 'user',
          content: [
            { kind: 'text', text: 'inspect both' },
            { kind: 'image', url: PNG_URL },
            { kind: 'image', url: 'https://example.test/chart.png' },
          ],
        }),
        createLocalToolCallInput({
          id: 'call-render',
          name: 'render',
          arguments: {},
        }),
        createLocalToolResultInput({
          callId: 'call-render',
          content: [
            { kind: 'text', text: 'rendered chart' },
            { kind: 'image', url: PNG_URL },
            { kind: 'image', url: 'https://example.test/result.png' },
          ],
        }),
      ],
    })

    const prepared = prepare(modelRequest)

    assert.deepEqual(prepared.wireBody.messages, [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'inspect both' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: PNG_DATA },
          },
          {
            type: 'image',
            source: { type: 'url', url: 'https://example.test/chart.png' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: 'call-render',
          name: 'render',
          input: {},
        }],
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'call-render',
          content: [
            { type: 'text', text: 'rendered chart' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: PNG_DATA },
            },
            {
              type: 'image',
              source: { type: 'url', url: 'https://example.test/result.png' },
            },
          ],
        }],
      },
    ])
    assert.equal(JSON.stringify(prepared.wireBody).includes('detail'), false)
  })

  it('rejects assistant and system images before HTTP with existing safe content errors', () => {
    for (const role of ['assistant', 'system']) {
      const modelRequest = request({
        input: [createMessageInput({
          role,
          content: [{ kind: 'image', url: 'https://secret.example/image.png' }],
        })],
      })
      assert.throws(
        () => prepare(modelRequest),
        error => {
          assert.equal(error instanceof UnsupportedContentError, true)
          assert.equal(error.code, 'image_in_role')
          assert.equal(error.role, role)
          assert.equal(error.message.includes('secret.example'), false)
          return true
        },
      )
    }
  })
})

// Validates: Requirements 3.6, 3.9, 16.1, 16.17
describe('Anthropic opaque replay, input immutability, and sanitized adaptation errors', () => {
  it('projects provider replay only through an adapter-owned callback and copies both directions', () => {
    const state = createProviderState({
      protocol: PROTOCOL,
      replay: { secretShape: { value: 'opaque-state' } },
    })
    const modelRequest = request({
      input: [
        createMessageInput({ role: 'user', content: 'begin' }),
        createProviderReplayInput(state),
        createLocalToolResultInput({ callId: 'call-replayed', content: 'result' }),
      ],
    })
    let hookState

    const prepared = prepare(modelRequest, {
      projectProviderReplay({ providerState, messageIndex }) {
        assert.equal(messageIndex, 1)
        hookState = providerState
        providerState.replay.secretShape.value = 'hook-mutated-copy'
        return [
          { type: 'thinking', thinking: '', signature: 'signature' },
          { type: 'tool_use', id: 'call-replayed', name: 'lookup', input: {} },
        ]
      },
    })

    assert.deepEqual(prepared.wireBody.messages, [
      { role: 'user', content: [{ type: 'text', text: 'begin' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '', signature: 'signature' },
          { type: 'tool_use', id: 'call-replayed', name: 'lookup', input: {} },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call-replayed', content: 'result' }],
      },
    ])
    assert.notStrictEqual(hookState, state)
    assert.equal(state.replay.secretShape.value, 'opaque-state')
    prepared.wireBody.messages[1].content[0].signature = 'wire-mutated'
    assert.equal(hookState.replay.secretShape.value, 'hook-mutated-copy')
  })

  it('rejects raw invalid local arguments without exposing their JSON text or mutating entries', () => {
    const secret = 'invalid-json-secret-sentinel'
    const entries = [{
      kind: 'local_tool_call',
      call: {
        id: 'call-safe-id',
        name: 'lookup',
        arguments: `{"${secret}":`,
      },
    }]
    const before = structuredClone(entries)

    assert.throws(
      () => encodeAnthropicEntries(entries),
      error => {
        assert.equal(error instanceof LlmProtocolAdaptationError, true)
        assert.equal(error.code, 'invalid_tool_arguments')
        assert.equal(error.toolCallId, 'call-safe-id')
        assert.doesNotMatch(error.message, new RegExp(secret))
        assert.equal(JSON.stringify(error).includes(secret), false)
        return true
      },
    )
    assert.deepEqual(entries, before)
  })

  it('rejects unprojected replay and unsafe content without exposing opaque or raw values', () => {
    const replaySecret = 'opaque-replay-secret-sentinel'
    const contentSecret = 'content-secret-sentinel'
    const imageSecret = 'image-secret-sentinel'
    const state = createProviderState({
      protocol: PROTOCOL,
      replay: { raw: replaySecret },
    })

    assert.throws(
      () => prepare(request({ input: [createProviderReplayInput(state)] })),
      error => {
        assert.equal(error instanceof LlmProtocolAdaptationError, true)
        assert.equal(error.code, 'unsupported_content')
        assert.doesNotMatch(error.message, new RegExp(replaySecret))
        assert.equal(JSON.stringify(error).includes(replaySecret), false)
        return true
      },
    )

    const entries = [{
      kind: 'message',
      role: 'user',
      content: [{ kind: 'unsupported', raw: contentSecret }],
    }]
    const before = structuredClone(entries)
    assert.throws(
      () => encodeAnthropicEntries(entries),
      error => {
        assert.equal(error instanceof LlmProtocolAdaptationError, true)
        assert.equal(error.code, 'unsupported_content')
        assert.doesNotMatch(error.message, new RegExp(contentSecret))
        assert.equal(JSON.stringify(error).includes(contentSecret), false)
        return true
      },
    )
    assert.deepEqual(entries, before)

    assert.throws(
      () => prepare(request({
        input: [createMessageInput({
          role: 'user',
          content: [{ kind: 'image', url: `ftp://${imageSecret}/image.png` }],
        })],
      })),
      error => {
        assert.equal(error instanceof LlmProtocolAdaptationError, true)
        assert.doesNotMatch(error.message, new RegExp(imageSecret))
        assert.equal(JSON.stringify(error).includes(imageSecret), false)
        return true
      },
    )
  })
})
