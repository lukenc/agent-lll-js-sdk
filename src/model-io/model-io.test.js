import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildOrderedModelInput,
  createModelRequest,
} from './model-request.js'
import {
  createModelTermination,
  createModelTurnResult,
  createNormalizedToolCall,
  createNormalizedUsage,
  getExecutableLocalToolCalls,
  toLegacyFinishReason,
} from './model-result.js'
import {
  attachProviderState,
  cloneProviderState,
  createProviderState,
  getProviderStateRouting,
  readProviderState,
} from './provider-state.js'
import { projectLegacyStreamEvents } from './stream-events.js'

// Validates: Requirements 16.4, 19.6, 19.8
describe('ModelRequest', () => {
  it('converts Canonical history into ordered protocol-neutral input', () => {
    const replaySource = {
      blocks: [{ type: 'opaque_future_item', payload: { sequence: 1 } }],
    }
    const providerState = createProviderState({
      protocol: 'anthropic-messages',
      replay: replaySource,
    })
    const messages = [
      { role: 'system', content: 'global rules' },
      { role: 'developer', content: 'developer rules' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'inspect this' },
          { type: 'image_url', image_url: { url: 'https://example.test/image.png' } },
        ],
      },
      {
        role: 'assistant',
        content: 'I will inspect it.',
        tool_calls: [{
          id: 'call-1',
          type: 'function',
          function: { name: 'lookup', arguments: '{"z":1,"a":2}' },
        }],
      },
      {
        role: 'tool',
        tool_call_id: 'call-1',
        name: 'lookup',
        content: 'found',
        isError: false,
      },
      { role: 'system', content: 'mid-conversation rule' },
      {
        role: 'assistant',
        content: 'compatibility text is superseded by replay state',
        tool_calls: [{
          id: 'ignored-call',
          type: 'function',
          function: { name: 'ignored', arguments: '{}' },
        }],
        provider_state: providerState,
      },
      { role: 'user', content: 'continue' },
    ]

    const built = buildOrderedModelInput(messages)

    assert.deepEqual(built.instructions, [
      { scope: 'conversation', role: 'system', content: 'global rules' },
      { scope: 'conversation', role: 'developer', content: 'developer rules' },
    ])
    assert.deepEqual(built.input, [
      {
        kind: 'message',
        role: 'user',
        content: [
          { kind: 'text', text: 'inspect this' },
          { kind: 'image', url: 'https://example.test/image.png' },
        ],
      },
      { kind: 'message', role: 'assistant', content: 'I will inspect it.' },
      {
        kind: 'local_tool_call',
        call: {
          id: 'call-1',
          name: 'lookup',
          arguments: { a: 2, z: 1 },
          argumentsJson: '{"a":2,"z":1}',
          executable: true,
        },
      },
      {
        kind: 'local_tool_result',
        result: {
          callId: 'call-1',
          name: 'lookup',
          content: 'found',
          isError: false,
        },
      },
      { kind: 'message', role: 'system', content: 'mid-conversation rule' },
      { kind: 'provider_replay', state: providerState },
      { kind: 'message', role: 'user', content: 'continue' },
    ])
    assert.notStrictEqual(built.input[5].state, providerState)
    assert.notStrictEqual(built.input[5].state.replay, providerState.replay)
    assert.deepEqual(messages[3].tool_calls[0].function.arguments, '{"z":1,"a":2}')
  })

  it('creates a defensive credential-free request and rejects wire fields', () => {
    const options = {
      model: 'model-a',
      instructions: [{ scope: 'turn', role: 'system', content: 'answer briefly' }],
      input: [{
        kind: 'message',
        role: 'user',
        content: [{ kind: 'text', text: 'hello' }],
      }],
      tools: [{
        name: 'lookup',
        description: 'Look up a value',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      }],
      generation: { maxOutputTokens: 512, temperature: 0.25 },
      target: {
        protocol: 'openai-chat-completions',
        protocolOptions: { version: 'v1' },
      },
    }

    const request = createModelRequest(options)
    options.input[0].content[0].text = 'mutated'
    options.tools[0].inputSchema.properties.query.type = 'number'
    options.target.protocolOptions.version = 'mutated'

    assert.deepEqual(request, {
      model: 'model-a',
      instructions: [{ scope: 'turn', role: 'system', content: 'answer briefly' }],
      input: [{
        kind: 'message',
        role: 'user',
        content: [{ kind: 'text', text: 'hello' }],
      }],
      tools: [{
        name: 'lookup',
        description: 'Look up a value',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      }],
      generation: { maxOutputTokens: 512, temperature: 0.25 },
      target: {
        protocol: 'openai-chat-completions',
        protocolOptions: { version: 'v1' },
      },
    })

    const forbiddenFields = ['url', 'apiKey', 'messages', 'choices', 'blocks']
    for (const field of forbiddenFields) {
      assert.throws(
        () => createModelRequest({ model: 'model-a', [field]: 'forbidden' }),
        new RegExp(`unsupported field \\"${field}\\"`)
      )
    }
  })
})

// Validates: Requirements 16.4, 19.10, 19.13, 19.22
describe('normalized model results', () => {
  it('marks only valid local function calls executable and gates execution on termination', () => {
    const executable = createNormalizedToolCall({
      id: 'call-valid',
      name: 'lookup',
      arguments: { z: 1, nested: { b: 2, a: 1 } },
    })
    const invalid = createNormalizedToolCall({
      id: 'call-invalid',
      name: 'lookup',
      argumentsJson: '{not json',
    })
    const truncated = createNormalizedToolCall({
      id: 'call-truncated',
      name: 'lookup',
      arguments: { query: 'partial' },
      truncated: true,
    })

    assert.deepEqual(executable, {
      id: 'call-valid',
      name: 'lookup',
      arguments: { nested: { a: 1, b: 2 }, z: 1 },
      argumentsJson: '{"nested":{"a":1,"b":2},"z":1}',
      executable: true,
    })
    assert.deepEqual(invalid, {
      id: 'call-invalid',
      name: 'lookup',
      arguments: {},
      argumentsJson: '{}',
      executable: false,
      errorCode: 'invalid_arguments',
    })
    assert.equal(truncated.executable, false)
    assert.equal(truncated.errorCode, 'truncated_arguments')
    assert.throws(
      () => createNormalizedToolCall({
        id: 'server-call',
        name: 'web_search',
        type: 'web_search',
        arguments: {},
      }),
      /cannot represent a non-local tool type/
    )

    const localToolTurn = createModelTurnResult({
      items: [
        { kind: 'local_tool_call', call: executable },
        { kind: 'local_tool_call', call: invalid },
        {
          kind: 'opaque',
          protocol: 'future-protocol',
          reference: 'provider-state:item-2',
          call: executable,
        },
      ],
      termination: { kind: 'local_tool_calls' },
      model: 'model-a',
    })

    assert.deepEqual(getExecutableLocalToolCalls(localToolTurn), [executable])
    assert.equal(Object.hasOwn(localToolTurn.items[2], 'call'), false)

    const stoppedTurn = createModelTurnResult({
      items: [{ kind: 'local_tool_call', call: executable }],
      termination: { kind: 'stop' },
      model: 'model-a',
    })
    assert.deepEqual(getExecutableLocalToolCalls(stoppedTurn), [])
  })

  it('normalizes termination and makes legacy loss explicit', () => {
    const mappings = new Map([
      ['stop', 'stop'],
      ['length', 'length'],
      ['local_tool_calls', 'tool_calls'],
      ['paused', null],
      ['refusal', null],
      ['incomplete', null],
      ['failed', null],
      ['cancelled', null],
      ['unknown', null],
    ])

    for (const [kind, legacy] of mappings) {
      const termination = createModelTermination({
        kind,
        providerReason: `provider-${kind}`,
        details: { retryable: false },
      })
      assert.equal(termination.kind, kind)
      assert.equal(toLegacyFinishReason(termination), legacy)
    }

    assert.throws(
      () => createModelTermination({ kind: 'server_tool_calls' }),
      /must be one of/
    )
  })

  it('uses null for missing usage while preserving zero and finite values', () => {
    assert.deepEqual(createNormalizedUsage(), {
      input_tokens: null,
      output_tokens: null,
      cached_tokens: null,
      reasoning_tokens: null,
    })
    assert.deepEqual(createNormalizedUsage(null), {
      input_tokens: null,
      output_tokens: null,
      cached_tokens: null,
      reasoning_tokens: null,
    })
    assert.deepEqual(createNormalizedUsage({
      input_tokens: 0,
      output_tokens: 12,
      cached_tokens: -0,
    }), {
      input_tokens: 0,
      output_tokens: 12,
      cached_tokens: 0,
      reasoning_tokens: null,
    })

    for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => createNormalizedUsage({ input_tokens: value }),
        /finite non-negative number or null/
      )
    }

    const turn = createModelTurnResult({
      items: [],
      termination: { kind: 'stop' },
    })
    assert.deepEqual(turn.usage, {
      input_tokens: null,
      output_tokens: null,
      cached_tokens: null,
      reasoning_tokens: null,
    })
    assert.equal(turn.model, null)
  })
})

// Validates: Requirements 16.4, 19.16
describe('ProviderState', () => {
  it('deep-copies opaque payloads when creating, cloning, attaching, and reading state', () => {
    const replay = {
      blocks: [{ type: 'thinking', nested: { signature: 'opaque-signature' } }],
    }
    const continuation = {
      cursor: { id: 'continuation-1' },
    }
    const state = createProviderState({
      protocol: 'anthropic-messages',
      replay,
      continuation,
    })

    replay.blocks[0].nested.signature = 'mutated-source'
    continuation.cursor.id = 'mutated-source'
    assert.equal(state.replay.blocks[0].nested.signature, 'opaque-signature')
    assert.equal(state.continuation.cursor.id, 'continuation-1')

    const cloned = cloneProviderState(state)
    cloned.replay.blocks[0].nested.signature = 'mutated-clone'
    assert.equal(state.replay.blocks[0].nested.signature, 'opaque-signature')

    const entry = { role: 'assistant', content: 'answer' }
    assert.strictEqual(attachProviderState(entry), entry)

    const attached = attachProviderState(entry, state)
    state.replay.blocks[0].nested.signature = 'mutated-state'
    assert.equal(attached.provider_state.replay.blocks[0].nested.signature, 'opaque-signature')
    assert.notStrictEqual(attached, entry)
    assert.equal(Object.hasOwn(entry, 'provider_state'), false)

    const read = readProviderState(attached)
    read.replay.blocks[0].nested.signature = 'mutated-read'
    assert.equal(attached.provider_state.replay.blocks[0].nested.signature, 'opaque-signature')

    const routing = getProviderStateRouting(attached.provider_state)
    assert.deepEqual(routing, {
      protocol: 'anthropic-messages',
      mode: 'full-history',
    })
    assert.equal(Object.isFrozen(routing), true)
    assert.equal(Object.hasOwn(routing, 'replay'), false)
  })
})

// Validates: Requirements 16.4, 19.10, 19.13, 19.22
describe('legacy stream projection', () => {
  it('omits lifecycle and opaque data and exposes lossy termination explicitly', () => {
    const providerState = createProviderState({
      protocol: 'anthropic-messages',
      replay: { blocks: [{ type: 'unknown', privatePayload: 'opaque' }] },
    })
    const usage = createNormalizedUsage({ input_tokens: 4, output_tokens: 2 })
    const result = createModelTurnResult({
      items: [
        { kind: 'message', role: 'assistant', content: 'hello' },
        { kind: 'reasoning', text: 'private reasoning projection' },
        { kind: 'opaque', protocol: 'anthropic-messages', reference: 'state:block-2' },
      ],
      text: 'hello',
      termination: { kind: 'paused', providerReason: 'pause_turn' },
      usage,
      model: 'model-a',
      providerState,
    })
    const events = [
      { type: 'item.start', index: 0, item: { kind: 'message', role: 'assistant' } },
      { type: 'item.delta', index: 0, delta: { kind: 'text', text: 'hello' } },
      { type: 'item.delta', index: 1, delta: { kind: 'reasoning', text: 'thinking' } },
      {
        type: 'item.delta',
        index: 2,
        delta: { kind: 'opaque', value: { providerEvent: 'unrepresentable' } },
      },
      {
        type: 'item.done',
        index: 0,
        item: { kind: 'message', role: 'assistant', content: 'hello' },
      },
      {
        type: 'item.start',
        index: 3,
        item: {
          kind: 'local_tool_call',
          call: { id: 'call-1', name: 'lookup', argumentsJson: '' },
        },
      },
      {
        type: 'item.delta',
        index: 3,
        itemId: 'call-1',
        delta: { kind: 'tool_arguments', text: '{"query":"sdk"}' },
      },
      {
        type: 'item.done',
        index: 3,
        item: {
          kind: 'local_tool_call',
          call: createNormalizedToolCall({
            id: 'call-1',
            name: 'lookup',
            arguments: { query: 'sdk' },
          }),
        },
      },
      { type: 'usage', usage },
      { type: 'result', result },
    ]
    const snapshot = structuredClone(events)

    const projected = projectLegacyStreamEvents(events, {
      toLegacyResponse(turn) {
        return {
          choices: [{
            message: { role: 'assistant', content: turn.text },
            finish_reason: toLegacyFinishReason(turn.termination),
          }],
          model: turn.model,
          usage: turn.usage,
        }
      },
    })

    assert.deepEqual(projected, [
      { type: 'delta', content: 'hello' },
      { type: 'reasoning', content: 'thinking' },
      {
        type: 'tool_call',
        index: 3,
        toolCall: {
          id: 'call-1',
          type: 'function',
          name: 'lookup',
          arguments: '{"query":"sdk"}',
        },
      },
      { type: 'usage', usage },
      {
        type: 'done',
        response: {
          choices: [{
            message: { role: 'assistant', content: 'hello' },
            finish_reason: null,
          }],
          model: 'model-a',
          usage,
        },
      },
    ])
    assert.deepEqual(events, snapshot)
    assert.equal(projected.some(event => event.type === 'item.start'), false)
    assert.equal(projected.some(event => event.type === 'item.done'), false)
    assert.equal(JSON.stringify(projected).includes('providerEvent'), false)
    assert.equal(JSON.stringify(projected).includes('providerState'), false)
    assert.equal(JSON.stringify(projected).includes('privatePayload'), false)
    assert.equal(result.providerState.replay.blocks[0].privatePayload, 'opaque')
  })
})
