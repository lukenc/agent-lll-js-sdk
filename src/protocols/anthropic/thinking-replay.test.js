import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { attachModelTurn } from '../../model-io/attach-turn.js'
import { createModelRequestFromMessages } from '../../model-io/model-request.js'
import { createProviderState } from '../../model-io/provider-state.js'
import { reasoningText } from '../../reasoning.js'
import { resolveProtocolAdapter } from '../index.js'
import { encodeAnthropicRequest } from './request.js'
import {
  anthropicVisibleReasoning,
  decodeAnthropicResponse,
  describeAnthropicProviderBindings,
  projectAnthropicProviderContent,
  projectAnthropicProviderReplay,
} from './response.js'

const PROTOCOL = 'anthropic-messages'
const SIGNATURE_SECRET = 'signature-secret-sentinel'
const REDACTED_SECRET = 'redacted-data-secret-sentinel'

function responseWith(blocks, { stopReason = 'end_turn' } = {}) {
  return {
    id: 'msg-thinking-replay',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: blocks,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 2 },
  }
}

function target() {
  return {
    protocol: PROTOCOL,
    protocolOptions: { version: '2026-10-21' },
  }
}

// Validates: Requirements 6.4-6.6, 8.1-8.5, 8.7-8.8
describe('Anthropic ProviderState thinking replay and visible reasoning', () => {
  it('replays every provider block exactly and exposes only ordered thinking text', () => {
    const blocks = [
      { type: 'text', text: 'visible answer', citations: [{ id: 'citation-1' }] },
      {
        type: 'thinking',
        thinking: 'first visible thought',
        signature: SIGNATURE_SECRET,
        future_thinking_field: { position: 1 },
      },
      { type: 'future_block', payload: { position: 2 } },
      {
        type: 'redacted_thinking',
        data: REDACTED_SECRET,
        future_redacted_field: { position: 3 },
      },
      {
        type: 'thinking',
        thinking: '',
        signature: `${SIGNATURE_SECRET}-empty`,
        future_thinking_field: { position: 4 },
      },
      {
        type: 'thinking',
        thinking: ' then second visible thought',
        signature: `${SIGNATURE_SECRET}-second`,
      },
    ]
    const raw = responseWith(structuredClone(blocks))
    const result = decodeAnthropicResponse(raw)
    const adapter = resolveProtocolAdapter(PROTOCOL)
    const entry = attachModelTurn(result, adapter)

    assert.deepEqual(result.providerState.replay.payload.blocks, blocks)
    assert.deepEqual(entry.provider_state.replay.payload.blocks, blocks)
    assert.deepEqual(entry.provider_content, projectAnthropicProviderContent(entry.provider_state))
    assert.equal(
      reasoningText(entry),
      'first visible thought then second visible thought',
    )
    assert.equal(reasoningText(entry).includes(SIGNATURE_SECRET), false)
    assert.equal(reasoningText(entry).includes(REDACTED_SECRET), false)

    const modelRequest = createModelRequestFromMessages({
      model: 'claude-test',
      messages: [
        { role: 'user', content: 'begin' },
        entry,
        { role: 'user', content: 'continue' },
      ],
      generation: {},
      target: target(),
      resolveAdapter: resolveProtocolAdapter,
    })
    const beforeState = structuredClone(entry.provider_state)
    const prepared = encodeAnthropicRequest({
      apiKey: 'test-key',
      request: modelRequest,
      target: modelRequest.target,
      runtime: 'node',
      projectProviderReplay: projectAnthropicProviderReplay,
    })

    assert.deepEqual(prepared.wireBody.messages[1], {
      role: 'assistant',
      content: blocks,
    })
    assert.notStrictEqual(prepared.wireBody.messages[1].content, entry.provider_state.replay.payload.blocks)
    assert.deepEqual(entry.provider_state, beforeState)

    prepared.wireBody.messages[1].content[1].signature = 'mutated-wire-copy'
    prepared.wireBody.messages[1].content[3].data = 'mutated-wire-copy'
    assert.equal(entry.provider_state.replay.payload.blocks[1].signature, SIGNATURE_SECRET)
    assert.equal(entry.provider_state.replay.payload.blocks[3].data, REDACTED_SECRET)
  })

  it('round-trips preserved thinking and a paired tool result through Canonical memory', () => {
    const blocks = [
      {
        type: 'thinking',
        thinking: '',
        signature: `${SIGNATURE_SECRET}-empty-tool-turn`,
        future_thinking_field: { phase: 'before-tool' },
      },
      {
        type: 'thinking',
        thinking: 'inspect the workspace',
        signature: `${SIGNATURE_SECRET}-visible-tool-turn`,
      },
      {
        type: 'redacted_thinking',
        data: `${REDACTED_SECRET}-tool-turn`,
        future_redacted_field: { phase: 'before-tool' },
      },
      { type: 'future_block', payload: { preserved: true } },
      {
        type: 'tool_use',
        id: 'call-round-trip',
        name: 'workspace_lookup',
        input: { query: 'release' },
        future_tool_field: { version: 2 },
      },
    ]
    const adapter = resolveProtocolAdapter(PROTOCOL)
    const result = decodeAnthropicResponse(
      responseWith(structuredClone(blocks), { stopReason: 'tool_use' }),
    )
    const entry = attachModelTurn(result, adapter)
    const stateBeforeReplay = structuredClone(entry.provider_state)
    const request = createModelRequestFromMessages({
      model: 'claude-test',
      messages: [
        { role: 'user', content: 'begin' },
        entry,
        {
          role: 'tool',
          tool_call_id: 'call-round-trip',
          name: 'workspace_lookup',
          content: 'release is ready',
        },
      ],
      generation: {},
      target: target(),
      resolveAdapter: resolveProtocolAdapter,
    })

    assert.deepEqual(entry.provider_state.replay.payload.blocks, blocks)
    assert.equal(reasoningText(entry), 'inspect the workspace')
    assert.deepEqual(entry.tool_calls, [{
      id: 'call-round-trip',
      type: 'function',
      function: {
        name: 'workspace_lookup',
        arguments: '{"query":"release"}',
      },
    }])

    const prepared = encodeAnthropicRequest({
      apiKey: 'test-key',
      request,
      target: request.target,
      runtime: 'node',
      projectProviderReplay: projectAnthropicProviderReplay,
    })
    assert.deepEqual(prepared.wireBody.messages, [
      { role: 'user', content: [{ type: 'text', text: 'begin' }] },
      { role: 'assistant', content: blocks },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'call-round-trip',
          content: 'release is ready',
        }],
      },
    ])
    assert.deepEqual(entry.provider_state, stateBeforeReplay)
    assert.notStrictEqual(
      prepared.wireBody.messages[1].content,
      entry.provider_state.replay.payload.blocks,
    )

    prepared.wireBody.messages[1].content[0].signature = 'mutated-wire-signature'
    prepared.wireBody.messages[1].content[2].data = 'mutated-wire-redaction'
    assert.equal(
      entry.provider_state.replay.payload.blocks[0].signature,
      `${SIGNATURE_SECRET}-empty-tool-turn`,
    )
    assert.equal(
      entry.provider_state.replay.payload.blocks[2].data,
      `${REDACTED_SECRET}-tool-turn`,
    )
  })

  it('distinguishes empty visible thinking from redacted-only replay without exposing opaque data', () => {
    const emptyThinking = createProviderState({
      protocol: PROTOCOL,
      replay: {
        kind: 'anthropic-content-blocks',
        payload: {
          blocks: [{
            type: 'thinking',
            thinking: '',
            signature: SIGNATURE_SECRET,
          }],
        },
      },
    })
    const redactedOnly = createProviderState({
      protocol: PROTOCOL,
      replay: {
        kind: 'anthropic-content-blocks',
        payload: {
          blocks: [{ type: 'redacted_thinking', data: REDACTED_SECRET }],
        },
      },
    })

    assert.equal(anthropicVisibleReasoning(emptyThinking), '')
    assert.equal(reasoningText({ role: 'assistant', provider_state: emptyThinking }), '')
    assert.equal(anthropicVisibleReasoning(redactedOnly), undefined)
    assert.equal(
      reasoningText({ role: 'assistant', provider_state: redactedOnly }),
      undefined,
    )
  })

  it('returns isolated replay copies from the adapter-owned projector', () => {
    const state = createProviderState({
      protocol: PROTOCOL,
      replay: {
        kind: 'anthropic-content-blocks',
        payload: {
          blocks: [
            { type: 'thinking', thinking: 'visible', signature: SIGNATURE_SECRET },
            { type: 'redacted_thinking', data: REDACTED_SECRET },
          ],
        },
      },
    })

    const first = projectAnthropicProviderReplay({ providerState: state })
    const second = projectAnthropicProviderReplay({ providerState: state })
    assert.deepEqual(first, state.replay.payload.blocks)
    assert.deepEqual(second, state.replay.payload.blocks)
    assert.notStrictEqual(first, second)
    assert.notStrictEqual(first[0], state.replay.payload.blocks[0])

    first[0].signature = 'mutated-first-copy'
    first[1].data = 'mutated-first-copy'
    assert.equal(second[0].signature, SIGNATURE_SECRET)
    assert.equal(second[1].data, REDACTED_SECRET)
    assert.equal(state.replay.payload.blocks[0].signature, SIGNATURE_SECRET)
  })
})

// Validates: Requirements 8.5-8.6, 8.8
describe('Anthropic ProviderState authority and privacy-safe conflicts', () => {
  it('rejects conflicting provider_content during model-request construction', () => {
    const state = createProviderState({
      protocol: PROTOCOL,
      replay: {
        kind: 'anthropic-content-blocks',
        payload: {
          blocks: [
            { type: 'thinking', thinking: 'visible', signature: SIGNATURE_SECRET },
            { type: 'redacted_thinking', data: REDACTED_SECRET },
          ],
        },
      },
    })
    const conflictingEntry = {
      role: 'assistant',
      content: 'compatibility text is not authoritative',
      provider_state: state,
      provider_content: {
        protocol: PROTOCOL,
        blocks: [{
          type: 'thinking',
          thinking: 'different',
          signature: `${SIGNATURE_SECRET}-conflicting-view`,
          data: `${REDACTED_SECRET}-conflicting-view`,
        }],
      },
    }
    const snapshot = structuredClone(conflictingEntry)

    assert.throws(
      () => createModelRequestFromMessages({
        model: 'claude-test',
        messages: [conflictingEntry],
        generation: {},
        target: target(),
        resolveAdapter: resolveProtocolAdapter,
      }),
      error => {
        assert.match(error.message, /provider_content must match provider_state/)
        assert.equal(error.message.includes(SIGNATURE_SECRET), false)
        assert.equal(error.message.includes(REDACTED_SECRET), false)
        assert.equal(JSON.stringify(error).includes(SIGNATURE_SECRET), false)
        assert.equal(JSON.stringify(error).includes(REDACTED_SECRET), false)
        return true
      },
    )
    assert.deepEqual(conflictingEntry, snapshot)
  })

  it('requires adapter validation instead of trusting an unverified compatibility view', () => {
    const state = createProviderState({
      protocol: PROTOCOL,
      replay: {
        kind: 'anthropic-content-blocks',
        payload: { blocks: [{ type: 'text', text: 'answer' }] },
      },
    })
    const matching = {
      role: 'assistant',
      content: 'answer',
      provider_state: state,
      provider_content: projectAnthropicProviderContent(state),
    }

    assert.throws(
      () => createModelRequestFromMessages({
        model: 'claude-test',
        messages: [matching],
        generation: {},
        target: target(),
      }),
      /requires adapter resolution to validate provider_content/,
    )

    const request = createModelRequestFromMessages({
      model: 'claude-test',
      messages: [matching],
      generation: {},
      target: target(),
      resolveAdapter: resolveProtocolAdapter,
    })
    assert.deepEqual(request.input, [{ kind: 'provider_replay', state }])
  })

  it('uses fixed malformed-state diagnostics that omit opaque signature and data values', () => {
    const malformed = createProviderState({
      protocol: PROTOCOL,
      replay: {
        kind: 'wrong-replay-kind',
        payload: {
          blocks: [{
            type: 'redacted_thinking',
            data: REDACTED_SECRET,
            signature: SIGNATURE_SECRET,
          }],
        },
      },
    })

    for (const project of [
      () => projectAnthropicProviderReplay({ providerState: malformed }),
      () => anthropicVisibleReasoning(malformed),
    ]) {
      assert.throws(project, error => {
        assert.match(error.message, /replay kind is invalid/)
        assert.equal(error.message.includes(SIGNATURE_SECRET), false)
        assert.equal(error.message.includes(REDACTED_SECRET), false)
        return true
      })
    }
  })
})

// Validates: Requirements 8.12, 8.15, 20.7
describe('Anthropic preserved-thinking retention description', () => {
  it('binds the replay assistant and its immediately following tool results to the full prefix', () => {
    const preserved = createProviderState({
      protocol: PROTOCOL,
      replay: {
        kind: 'anthropic-content-blocks',
        payload: {
          blocks: [
            { type: 'thinking', thinking: '', signature: SIGNATURE_SECRET },
            { type: 'text', text: 'using tools' },
          ],
        },
      },
    })
    const entries = [
      { role: 'user', content: 'prefix' },
      { role: 'assistant', content: 'using tools', provider_state: preserved },
      { role: 'tool', tool_call_id: 'c1', content: 'first' },
      { role: 'tool', tool_call_id: 'c2', content: 'second' },
      { role: 'user', content: 'after group' },
    ]

    assert.deepEqual(describeAnthropicProviderBindings({
      entries,
      providerState: preserved,
      messageIndex: 1,
    }), [{
      start: 1,
      end: 4,
      atomic: true,
      requiresPrefix: true,
    }])
  })

  it('adds no retention range for Anthropic replay without preserved thinking', () => {
    const textOnly = createProviderState({
      protocol: PROTOCOL,
      replay: {
        kind: 'anthropic-content-blocks',
        payload: { blocks: [{ type: 'text', text: 'plain answer' }] },
      },
    })

    assert.deepEqual(describeAnthropicProviderBindings({
      entries: [{ role: 'assistant', content: 'plain answer', provider_state: textOnly }],
      providerState: textOnly,
      messageIndex: 0,
    }), [])
  })
})
