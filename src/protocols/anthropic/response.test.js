import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { getExecutableLocalToolCalls } from '../../model-io/model-result.js'
import { attachModelTurn } from '../../model-io/attach-turn.js'
import { createProviderState } from '../../model-io/provider-state.js'
import { resolveProtocolAdapter } from '../index.js'
import {
  decodeAnthropicResponse,
  normalizeAnthropicTermination,
  normalizeAnthropicUsage,
  projectAnthropicModelResultToLegacy,
  projectAnthropicProviderContent,
} from './response.js'

function response(overrides = {}) {
  return {
    id: 'msg_test_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: [],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 10,
      cache_creation_input_tokens: 2,
      cache_read_input_tokens: 3,
      output_tokens: 7,
      output_tokens_details: { thinking_tokens: 4 },
    },
    ...overrides,
  }
}

// Validates: Requirements 5.1-5.3, 5.5-5.6, 5.12-5.13, 10.2
describe('Anthropic response normalization', () => {
  it('concatenates visible text, normalizes local tools, and preserves every block opaquely', () => {
    const raw = response({
      content: [
        { type: 'text', text: 'Hello ' },
        { type: 'thinking', thinking: '', signature: 'opaque-signature' },
        {
          type: 'tool_use',
          id: 'call-valid',
          name: 'lookup',
          input: { z: 1, nested: { b: 2, a: 1 } },
        },
        { type: 'future_block', nested: { sequence: 4 } },
        { type: 'text', text: 'world' },
        {
          type: 'tool_use',
          id: 'call-invalid',
          name: 'lookup',
          input: ['not', 'an', 'object'],
        },
      ],
      stop_reason: 'tool_use',
      stop_details: { reason: 'client_tool' },
    })
    const original = structuredClone(raw)

    const result = decodeAnthropicResponse(raw, { requestId: 'req_test_1' })

    assert.equal(result.text, 'Hello world')
    assert.deepEqual(result.items, [
      { kind: 'message', role: 'assistant', content: 'Hello ' },
      { kind: 'opaque', protocol: 'anthropic-messages', reference: 'content:1' },
      {
        kind: 'local_tool_call',
        call: {
          id: 'call-valid',
          name: 'lookup',
          arguments: { nested: { a: 1, b: 2 }, z: 1 },
          argumentsJson: '{"nested":{"a":1,"b":2},"z":1}',
          executable: true,
        },
      },
      { kind: 'opaque', protocol: 'anthropic-messages', reference: 'content:3' },
      { kind: 'message', role: 'assistant', content: 'world' },
      {
        kind: 'local_tool_call',
        call: {
          id: 'call-invalid',
          name: 'lookup',
          arguments: {},
          argumentsJson: '{}',
          executable: false,
          errorCode: 'invalid_arguments',
        },
      },
    ])
    assert.deepEqual(result.toolCalls, [
      result.items[2].call,
      result.items[5].call,
    ])
    assert.equal(result.termination.kind, 'local_tool_calls')
    assert.deepEqual(getExecutableLocalToolCalls(result), [result.items[2].call])
    assert.equal(result.model, 'claude-test')
    assert.equal(result.responseId, 'msg_test_1')
    assert.equal(result.requestId, 'req_test_1')
    assert.deepEqual(result.providerMetadata, {
      protocol: 'anthropic-messages',
      message_id: 'msg_test_1',
      request_id: 'req_test_1',
      stop_reason: 'tool_use',
      stop_sequence: null,
      stop_details: { reason: 'client_tool' },
      usage: original.usage,
    })
    assert.deepEqual(result.providerState, {
      protocol: 'anthropic-messages',
      mode: 'full-history',
      replay: {
        kind: 'anthropic-content-blocks',
        payload: { blocks: original.content },
      },
    })
    assert.equal(Object.hasOwn(result, 'choices'), false)

    raw.content[0].text = 'mutated source'
    raw.content[1].signature = 'mutated source'
    raw.content[3].nested.sequence = 99
    raw.usage.input_tokens = 999
    raw.stop_details.reason = 'mutated source'

    assert.deepEqual(result.providerState.replay.payload.blocks, original.content)
    assert.deepEqual(result.providerMetadata.usage, original.usage)
    assert.deepEqual(result.providerMetadata.stop_details, { reason: 'client_tool' })
  })

  it('keeps malformed known blocks out of the local execution path while preserving them', () => {
    const malformed = { type: 'tool_use', id: '', name: 'lookup', input: { query: 'x' } }
    const result = decodeAnthropicResponse(response({
      content: [malformed],
      stop_reason: 'tool_use',
    }))

    assert.deepEqual(result.items, [{
      kind: 'opaque',
      protocol: 'anthropic-messages',
      reference: 'content:0',
    }])
    assert.deepEqual(result.toolCalls, [])
    assert.deepEqual(getExecutableLocalToolCalls(result), [])
    assert.deepEqual(result.providerState.replay.payload.blocks, [malformed])
  })

  it('retains only valid string identifiers in normalized fields and metadata', () => {
    const result = decodeAnthropicResponse(response({
      id: { unsafe: 'not-an-id' },
      model: { unsafe: 'not-a-model' },
    }), { requestId: 42 })

    assert.equal(result.model, null)
    assert.equal(Object.hasOwn(result, 'responseId'), false)
    assert.equal(Object.hasOwn(result, 'requestId'), false)
    assert.equal(Object.hasOwn(result.providerMetadata, 'message_id'), false)
    assert.equal(Object.hasOwn(result.providerMetadata, 'request_id'), false)
  })

  it('preserves thinking, redacted thinking, unknown blocks, and known projections in exact order', () => {
    const raw = response({
      content: [
        { type: 'text', text: 'first', citations: [{ id: 'citation-1' }] },
        {
          type: 'thinking',
          thinking: '',
          signature: 'opaque-signature',
          future_thinking_field: { sequence: 1 },
        },
        {
          type: 'redacted_thinking',
          data: 'opaque-redacted-data',
          future_redacted_field: { sequence: 2 },
        },
        {
          type: 'tool_use',
          id: 'call-valid',
          name: 'lookup',
          input: { z: 1, nested: { b: 2, a: 1 } },
          future_tool_field: { sequence: 3 },
        },
        { type: 'future_block', payload: { sequence: 4 } },
        { type: 'text', text: 'second' },
        {
          type: 'tool_use',
          id: 'call-invalid',
          name: 'lookup',
          input: null,
        },
      ],
      stop_reason: 'tool_use',
    })
    const original = structuredClone(raw)

    const result = decodeAnthropicResponse(raw)

    assert.equal(result.text, 'firstsecond')
    assert.deepEqual(result.items, [
      { kind: 'message', role: 'assistant', content: 'first' },
      { kind: 'opaque', protocol: 'anthropic-messages', reference: 'content:1' },
      { kind: 'opaque', protocol: 'anthropic-messages', reference: 'content:2' },
      {
        kind: 'local_tool_call',
        call: {
          id: 'call-valid',
          name: 'lookup',
          arguments: { nested: { a: 1, b: 2 }, z: 1 },
          argumentsJson: '{"nested":{"a":1,"b":2},"z":1}',
          executable: true,
        },
      },
      { kind: 'opaque', protocol: 'anthropic-messages', reference: 'content:4' },
      { kind: 'message', role: 'assistant', content: 'second' },
      {
        kind: 'local_tool_call',
        call: {
          id: 'call-invalid',
          name: 'lookup',
          arguments: {},
          argumentsJson: '{}',
          executable: false,
          errorCode: 'invalid_arguments',
        },
      },
    ])
    assert.deepEqual(result.providerState.replay.payload.blocks, original.content)
    assert.notStrictEqual(result.providerState.replay.payload.blocks, raw.content)
    assert.notStrictEqual(result.providerState.replay.payload.blocks[0], raw.content[0])
    assert.notStrictEqual(
      result.providerState.replay.payload.blocks[0].citations,
      raw.content[0].citations,
    )

    raw.content[0].citations[0].id = 'mutated-source'
    raw.content[1].future_thinking_field.sequence = 99
    raw.content[2].future_redacted_field.sequence = 99
    raw.content[4].payload.sequence = 99
    assert.deepEqual(result.providerState.replay.payload.blocks, original.content)

    result.providerState.replay.payload.blocks[0].citations[0].id = 'mutated-state'
    assert.equal(raw.content[0].citations[0].id, 'mutated-source')
    assert.equal(original.content[0].citations[0].id, 'citation-1')
  })

  it('normalizes object tool input deterministically and marks every non-object input non-executable', () => {
    const invalidInputs = [
      undefined,
      null,
      [],
      'not-an-object',
      '{"q":"valid JSON text is still not an Anthropic input object"}',
      17,
      true,
    ]
    const content = [{
      type: 'tool_use',
      id: 'call-valid',
      name: 'lookup',
      input: { z: 1, a: { d: 4, c: 3 } },
    }]
    for (let index = 0; index < invalidInputs.length; index++) {
      content.push({
        type: 'tool_use',
        id: `call-invalid-${index}`,
        name: 'lookup',
        input: invalidInputs[index],
      })
    }

    const result = decodeAnthropicResponse(response({
      content,
      stop_reason: 'tool_use',
    }))

    assert.deepEqual(result.toolCalls[0], {
      id: 'call-valid',
      name: 'lookup',
      arguments: { a: { c: 3, d: 4 }, z: 1 },
      argumentsJson: '{"a":{"c":3,"d":4},"z":1}',
      executable: true,
    })
    for (const call of result.toolCalls.slice(1)) {
      assert.deepEqual(call.arguments, {})
      assert.equal(call.argumentsJson, '{}')
      assert.equal(call.executable, false)
      assert.equal(call.errorCode, 'invalid_arguments')
    }
    assert.deepEqual(getExecutableLocalToolCalls(result), [result.toolCalls[0]])
  })

  it('preserves valid message, model, and request identifiers and omits empty identifiers', () => {
    const identified = decodeAnthropicResponse(response({
      id: 'msg_identified',
      model: 'claude-identified',
    }), { requestId: 'req_identified' })

    assert.equal(identified.responseId, 'msg_identified')
    assert.equal(identified.model, 'claude-identified')
    assert.equal(identified.requestId, 'req_identified')
    assert.equal(identified.providerMetadata.message_id, 'msg_identified')
    assert.equal(identified.providerMetadata.request_id, 'req_identified')

    const empty = decodeAnthropicResponse(response({ id: '', model: '' }), {
      requestId: '',
    })
    assert.equal(empty.model, '')
    assert.equal(Object.hasOwn(empty, 'responseId'), false)
    assert.equal(Object.hasOwn(empty, 'requestId'), false)
    assert.equal(Object.hasOwn(empty.providerMetadata, 'message_id'), false)
    assert.equal(Object.hasOwn(empty.providerMetadata, 'request_id'), false)
  })

  it('keeps raw stop and usage metadata isolated from the response and legacy views', () => {
    const raw = response({
      stop_reason: 'future_stop_reason',
      stop_sequence: 'END',
      stop_details: { nested: { code: 'future-detail' } },
      usage: {
        input_tokens: 4,
        output_tokens: 2,
        future_usage: { tier: 'priority' },
      },
    })
    const original = structuredClone(raw)
    const result = decodeAnthropicResponse(raw, { requestId: 'req_metadata' })

    raw.stop_details.nested.code = 'mutated-source'
    raw.usage.future_usage.tier = 'mutated-source'
    assert.deepEqual(result.providerMetadata.stop_details, original.stop_details)
    assert.deepEqual(result.providerMetadata.usage, original.usage)

    const projected = projectAnthropicModelResultToLegacy(result)
    projected.provider_metadata.stop_details.nested.code = 'mutated-view'
    projected.provider_metadata.usage.future_usage.tier = 'mutated-view'
    assert.deepEqual(result.providerMetadata.stop_details, original.stop_details)
    assert.deepEqual(result.providerMetadata.usage, original.usage)

    result.providerMetadata.stop_details.nested.code = 'mutated-result'
    result.providerMetadata.usage.future_usage.tier = 'mutated-result'
    assert.equal(raw.stop_details.nested.code, 'mutated-source')
    assert.equal(raw.usage.future_usage.tier, 'mutated-source')
    assert.equal(projected.provider_metadata.stop_details.nested.code, 'mutated-view')
    assert.equal(projected.provider_metadata.usage.future_usage.tier, 'mutated-view')
  })
})

// Validates: Requirements 5.8-5.12
describe('Anthropic termination normalization', () => {
  it('maps every documented and unknown stop reason conservatively and gates local execution', () => {
    const cases = [
      ['end_turn', 'stop', 'stop'],
      ['stop_sequence', 'stop', 'stop'],
      ['max_tokens', 'length', 'length'],
      ['model_context_window_exceeded', 'length', 'length'],
      ['tool_use', 'local_tool_calls', 'tool_calls'],
      ['pause_turn', 'paused', null],
      ['refusal', 'refusal', null],
      ['future_stop_reason', 'unknown', null],
      [null, 'unknown', null],
      [undefined, 'unknown', null],
    ]

    for (const [providerReason, expectedKind, expectedLegacy] of cases) {
      const termination = normalizeAnthropicTermination(providerReason, { marker: true })
      assert.deepEqual(termination, {
        kind: expectedKind,
        ...(providerReason === null || typeof providerReason === 'string'
          ? { providerReason }
          : {}),
        details: { marker: true },
      })

      const result = decodeAnthropicResponse(response({
        content: [{
          type: 'tool_use',
          id: 'call-1',
          name: 'lookup',
          input: {},
        }],
        stop_reason: providerReason,
        stop_details: { marker: true },
      }))
      assert.equal(result.termination.kind, expectedKind)
      assert.equal(
        getExecutableLocalToolCalls(result).length,
        expectedKind === 'local_tool_calls' ? 1 : 0,
      )
      assert.equal(
        projectAnthropicModelResultToLegacy(result).choices[0].finish_reason,
        expectedLegacy,
      )
    }
  })

  it('preserves null/object details defensively and omits malformed termination details', () => {
    const objectDetails = { nested: { reason: 'provider-detail' } }
    const normalized = normalizeAnthropicTermination('end_turn', objectDetails)
    objectDetails.nested.reason = 'mutated-source'
    assert.deepEqual(normalized.details, { nested: { reason: 'provider-detail' } })

    assert.deepEqual(normalizeAnthropicTermination('end_turn', null), {
      kind: 'stop',
      providerReason: 'end_turn',
      details: null,
    })
    assert.deepEqual(normalizeAnthropicTermination('end_turn', ['invalid']), {
      kind: 'stop',
      providerReason: 'end_turn',
    })
  })
})

// Validates: Requirements 9.1-9.7
describe('Anthropic usage normalization', () => {
  it('sums present input/cache values and preserves missing values as null', () => {
    assert.deepEqual(normalizeAnthropicUsage(), {
      input_tokens: null,
      output_tokens: null,
      cached_tokens: null,
      reasoning_tokens: null,
    })
    assert.deepEqual(normalizeAnthropicUsage({}), {
      input_tokens: null,
      output_tokens: null,
      cached_tokens: null,
      reasoning_tokens: null,
    })
    assert.deepEqual(normalizeAnthropicUsage({ input_tokens: 4 }), {
      input_tokens: 4,
      output_tokens: null,
      cached_tokens: null,
      reasoning_tokens: null,
    })
    assert.deepEqual(normalizeAnthropicUsage({
      cache_creation_input_tokens: 2,
      cache_read_input_tokens: 3,
      output_tokens: 5,
      output_tokens_details: { thinking_tokens: 1 },
    }), {
      input_tokens: 5,
      output_tokens: 5,
      cached_tokens: 3,
      reasoning_tokens: 1,
    })
    assert.deepEqual(normalizeAnthropicUsage({
      input_tokens: 0,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: 'missing',
      output_tokens: 'missing',
    }), {
      input_tokens: 0,
      output_tokens: null,
      cached_tokens: null,
      reasoning_tokens: null,
    })
  })

  it('accounts for every partial cache field without double-counting or inventing zeroes', () => {
    const cases = [
      [
        { cache_creation_input_tokens: 7 },
        { input_tokens: 7, output_tokens: null, cached_tokens: null, reasoning_tokens: null },
      ],
      [
        { cache_read_input_tokens: 5 },
        { input_tokens: 5, output_tokens: null, cached_tokens: 5, reasoning_tokens: null },
      ],
      [
        {
          input_tokens: 11,
          cache_creation_input_tokens: 7,
          cache_read_input_tokens: 5,
        },
        { input_tokens: 23, output_tokens: null, cached_tokens: 5, reasoning_tokens: null },
      ],
      [
        {
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 0,
          output_tokens_details: { thinking_tokens: 0 },
        },
        { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 },
      ],
      [
        {
          input_tokens: -1,
          cache_creation_input_tokens: Number.POSITIVE_INFINITY,
          cache_read_input_tokens: Number.NaN,
          output_tokens: -2,
          output_tokens_details: { thinking_tokens: 'unknown' },
        },
        { input_tokens: null, output_tokens: null, cached_tokens: null, reasoning_tokens: null },
      ],
      [
        {
          input_tokens: 3,
          cache_read_input_tokens: -1,
          output_tokens: 2,
          output_tokens_details: null,
        },
        { input_tokens: 3, output_tokens: 2, cached_tokens: null, reasoning_tokens: null },
      ],
    ]

    for (const [raw, expected] of cases) {
      assert.deepEqual(normalizeAnthropicUsage(raw), expected)
    }
  })

  it('keeps a defensive raw usage copy in provider metadata', () => {
    const raw = response({
      usage: {
        input_tokens: 4,
        cache_read_input_tokens: 2,
        output_tokens: 3,
        future_usage: { tier: 'standard' },
      },
    })
    const result = decodeAnthropicResponse(raw)

    assert.deepEqual(result.usage, {
      input_tokens: 6,
      output_tokens: 3,
      cached_tokens: 2,
      reasoning_tokens: null,
    })
    assert.deepEqual(result.providerMetadata.usage, raw.usage)
    assert.notStrictEqual(result.providerMetadata.usage, raw.usage)
    assert.notStrictEqual(result.providerMetadata.usage.future_usage, raw.usage.future_usage)
  })
})

// Validates: Requirements 5.4, 5.7, 5.14, 14.5, 14.9, 19.16, 20.6
describe('Anthropic legacy and Canonical memory projections', () => {
  it('projects one normalized turn to the existing response shape with deterministic tool arguments', () => {
    const raw = response({
      content: [
        { type: 'text', text: 'Checking' },
        { type: 'thinking', thinking: '', signature: 'opaque-signature' },
        {
          type: 'tool_use',
          id: 'call-1',
          name: 'lookup',
          input: { z: 2, nested: { b: 2, a: 1 } },
        },
        { type: 'future_block', extension: true },
      ],
      stop_reason: 'tool_use',
      stop_details: { reason: 'client_tool' },
    })
    const result = decodeAnthropicResponse(raw, { requestId: 'req_test_1' })
    result.providerMetadata.untrusted_extra = { credential: 'must-not-project' }

    const projected = projectAnthropicModelResultToLegacy(result)

    assert.deepEqual(projected, {
      choices: [{
        message: {
          role: 'assistant',
          content: 'Checking',
          tool_calls: [{
            id: 'call-1',
            type: 'function',
            function: {
              name: 'lookup',
              arguments: '{"nested":{"a":1,"b":2},"z":2}',
            },
          }],
          provider_content: {
            protocol: 'anthropic-messages',
            blocks: raw.content,
          },
          provider_state: result.providerState,
        },
        finish_reason: 'tool_calls',
      }],
      model: 'claude-test',
      usage: result.usage,
      provider_metadata: {
        protocol: 'anthropic-messages',
        message_id: 'msg_test_1',
        request_id: 'req_test_1',
        stop_reason: 'tool_use',
        stop_sequence: null,
        stop_details: { reason: 'client_tool' },
        usage: raw.usage,
      },
    })
    assert.equal(Object.hasOwn(projected.provider_metadata, 'untrusted_extra'), false)
    assert.notStrictEqual(projected.usage, result.usage)
    assert.notStrictEqual(projected.provider_metadata, result.providerMetadata)
    assert.notStrictEqual(projected.provider_metadata.usage, result.providerMetadata.usage)
    assert.notStrictEqual(
      projected.choices[0].message.provider_content.blocks,
      projected.choices[0].message.provider_state.replay.payload.blocks,
    )

    projected.usage.input_tokens = 999
    projected.provider_metadata.usage.input_tokens = 999
    projected.choices[0].message.provider_content.blocks[0].text = 'mutated view'
    assert.equal(result.usage.input_tokens, 15)
    assert.equal(result.providerMetadata.usage.input_tokens, 10)
    assert.equal(
      projected.choices[0].message.provider_state.replay.payload.blocks[0].text,
      'Checking',
    )
  })

  it('projects valid and invalid normalized tools through the legacy facade deterministically', () => {
    const result = decodeAnthropicResponse(response({
      id: 'msg_tools',
      content: [
        {
          type: 'tool_use',
          id: 'call-valid',
          name: 'lookup',
          input: { z: 2, a: 1 },
        },
        {
          type: 'tool_use',
          id: 'call-invalid',
          name: 'lookup',
          input: ['not', 'an', 'object'],
        },
      ],
      stop_reason: 'tool_use',
    }), { requestId: 'req_tools' })

    delete result.providerMetadata.message_id
    delete result.providerMetadata.request_id
    delete result.providerMetadata.stop_reason
    result.providerMetadata.untrusted_extension = { secret: 'not-projected' }

    const projected = projectAnthropicModelResultToLegacy(result)

    assert.deepEqual(projected.choices[0].message.tool_calls, [
      {
        id: 'call-valid',
        type: 'function',
        function: { name: 'lookup', arguments: '{"a":1,"z":2}' },
      },
      {
        id: 'call-invalid',
        type: 'function',
        function: { name: 'lookup', arguments: '{}' },
      },
    ])
    assert.equal(projected.choices[0].message.content, null)
    assert.equal(projected.choices[0].finish_reason, 'tool_calls')
    assert.equal(projected.provider_metadata.message_id, 'msg_tools')
    assert.equal(projected.provider_metadata.request_id, 'req_tools')
    assert.equal(projected.provider_metadata.stop_reason, 'tool_use')
    assert.equal(Object.hasOwn(projected.provider_metadata, 'untrusted_extension'), false)
  })

  it('maps unrepresentable termination states to null and keeps tool-only content null', () => {
    const paused = decodeAnthropicResponse(response({
      content: [],
      stop_reason: 'pause_turn',
    }))
    const toolOnly = decodeAnthropicResponse(response({
      content: [{
        type: 'tool_use',
        id: 'call-1',
        name: 'lookup',
        input: {},
      }],
      stop_reason: 'tool_use',
    }))

    assert.equal(
      projectAnthropicModelResultToLegacy(paused).choices[0].finish_reason,
      null,
    )
    assert.equal(
      projectAnthropicModelResultToLegacy(toolOnly).choices[0].message.content,
      null,
    )
  })

  it('attaches authoritative opaque state and derives or verifies the compatibility view', () => {
    const result = decodeAnthropicResponse(response({
      content: [
        { type: 'text', text: 'answer' },
        { type: 'future_block', nested: { value: 1 } },
      ],
    }))
    const adapter = resolveProtocolAdapter('anthropic-messages')
    const entry = attachModelTurn(result, adapter)

    assert.deepEqual(entry, {
      role: 'assistant',
      content: 'answer',
      provider_content: {
        protocol: 'anthropic-messages',
        blocks: result.providerState.replay.payload.blocks,
      },
      provider_state: result.providerState,
    })
    assert.notStrictEqual(entry.provider_state, result.providerState)
    assert.notStrictEqual(entry.provider_content.blocks, entry.provider_state.replay.payload.blocks)

    const consistentView = projectAnthropicProviderContent(result.providerState)
    const consistent = adapter.projections.toCanonicalMemoryEntry({
      entry: {
        role: 'assistant',
        content: 'answer',
        provider_content: consistentView,
      },
      providerState: result.providerState,
    })
    assert.deepEqual(consistent.provider_content, consistentView)
    assert.notStrictEqual(consistent.provider_content, consistentView)
    assert.notStrictEqual(consistent.provider_content.blocks, consistentView.blocks)

    assert.throws(
      () => adapter.projections.toCanonicalMemoryEntry({
        entry: {
          role: 'assistant',
          content: 'answer',
          provider_content: {
            protocol: 'anthropic-messages',
            blocks: [{ type: 'text', text: 'independent second source' }],
          },
        },
        providerState: result.providerState,
      }),
      /provider_content must match provider_state/,
    )
  })

  it('derives prefix metadata only from ProviderState and returns isolated compatibility views', () => {
    const blocks = [
      { type: 'thinking', thinking: '', signature: 'opaque-signature' },
      { type: 'redacted_thinking', data: 'opaque-redacted-data' },
      { type: 'text', text: 'answer' },
    ]
    const state = createProviderState({
      protocol: 'anthropic-messages',
      replay: {
        kind: 'anthropic-content-blocks',
        payload: {
          blocks,
          integrity: { prefixDigest: 'digest-123' },
        },
      },
    })

    const first = projectAnthropicProviderContent(state)
    assert.deepEqual(first, {
      protocol: 'anthropic-messages',
      blocks,
      prefix_digest: 'digest-123',
    })
    assert.notStrictEqual(first.blocks, state.replay.payload.blocks)
    assert.notStrictEqual(first.blocks[0], state.replay.payload.blocks[0])

    first.blocks[0].signature = 'mutated-view'
    first.blocks[1].data = 'mutated-view'
    const second = projectAnthropicProviderContent(state)
    assert.equal(second.blocks[0].signature, 'opaque-signature')
    assert.equal(second.blocks[1].data, 'opaque-redacted-data')
    assert.equal(state.replay.payload.blocks[0].signature, 'opaque-signature')

    const adapter = resolveProtocolAdapter('anthropic-messages')
    const reorderedButEquivalent = adapter.projections.toCanonicalMemoryEntry({
      entry: {
        role: 'assistant',
        content: 'answer',
        provider_content: {
          prefix_digest: 'digest-123',
          blocks: structuredClone(blocks),
          protocol: 'anthropic-messages',
        },
      },
      providerState: state,
    })
    assert.deepEqual(reorderedButEquivalent.provider_content, second)

    for (const incompatible of [
      {
        protocol: 'anthropic-messages',
        blocks: structuredClone(blocks),
      },
      {
        protocol: 'anthropic-messages',
        blocks: structuredClone(blocks),
        prefix_digest: 'different-digest',
      },
      {
        protocol: 'another-protocol',
        blocks: structuredClone(blocks),
        prefix_digest: 'digest-123',
      },
    ]) {
      assert.throws(
        () => adapter.projections.toCanonicalMemoryEntry({
          entry: {
            role: 'assistant',
            content: 'answer',
            provider_content: incompatible,
          },
          providerState: state,
        }),
        /provider_content must match provider_state/,
      )
    }
  })

  it('rejects malformed or foreign provider state before deriving compatibility content', () => {
    assert.throws(
      () => projectAnthropicProviderContent(createProviderState({
        protocol: 'foreign-protocol',
        replay: {
          kind: 'anthropic-content-blocks',
          payload: { blocks: [] },
        },
      })),
      /protocol must be "anthropic-messages"/,
    )

    assert.throws(
      () => projectAnthropicProviderContent(createProviderState({
        protocol: 'anthropic-messages',
        replay: { kind: 'future-replay', payload: { blocks: [] } },
      })),
      /replay kind is invalid/,
    )

    assert.throws(
      () => projectAnthropicProviderContent(createProviderState({
        protocol: 'anthropic-messages',
        replay: {
          kind: 'anthropic-content-blocks',
          payload: { blocks: [], integrity: { prefixDigest: '' } },
        },
      })),
      /prefix digest is invalid/,
    )
  })
})
