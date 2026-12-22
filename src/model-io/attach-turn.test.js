import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { attachModelTurn } from './attach-turn.js'
import { createModelTurnResult, createNormalizedToolCall } from './model-result.js'
import { createProviderState } from './provider-state.js'

// Validates: Requirements 19.16, 19.17

describe('attachModelTurn', () => {
  it('projects normalized text, reasoning, local calls, and opaque ProviderState into canonical memory', () => {
    const state = createProviderState({
      protocol: 'fixture-protocol',
      replay: { blocks: [{ type: 'opaque', nested: { value: 1 } }] },
    })
    const call = createNormalizedToolCall({
      id: 'call-1',
      name: 'lookup',
      arguments: { z: 2, a: 1 },
    })
    const turn = createModelTurnResult({
      items: [
        { kind: 'reasoning', text: 'visible reasoning' },
        { kind: 'message', role: 'assistant', content: 'checking' },
        { kind: 'local_tool_call', call },
      ],
      text: 'checking',
      reasoningText: 'visible reasoning',
      termination: { kind: 'local_tool_calls' },
      model: 'fixture-model',
      providerState: state,
    })
    const adapter = {
      projections: {
        toCanonicalMemoryEntry({ entry, result, providerState }) {
          result.text = 'mutated projection input'
          providerState.replay.blocks[0].nested.value = 9
          return {
            ...entry,
            reasoning: 'visible reasoning',
            provider_content: { protocol: 'fixture-protocol', projected: true },
          }
        },
      },
    }

    const attached = attachModelTurn(turn, adapter)

    assert.deepEqual(attached, {
      role: 'assistant',
      content: 'checking',
      tool_calls: [{
        id: 'call-1',
        type: 'function',
        function: { name: 'lookup', arguments: '{"a":1,"z":2}' },
      }],
      reasoning: 'visible reasoning',
      provider_content: { protocol: 'fixture-protocol', projected: true },
      provider_state: state,
    })
    assert.equal(turn.text, 'checking')
    assert.equal(turn.providerState.replay.blocks[0].nested.value, 1)
    assert.notStrictEqual(attached.provider_state, state)
    assert.notStrictEqual(attached.provider_state.replay, state.replay)
  })

  it('keeps the no-ProviderState fast path free of extra memory fields', () => {
    const turn = createModelTurnResult({
      items: [{ kind: 'message', role: 'assistant', content: 'done' }],
      termination: { kind: 'stop' },
      model: 'fixture-model',
    })
    const adapter = {
      projections: {
        toCanonicalMemoryEntry({ entry }) { return entry },
      },
    }

    const attached = attachModelTurn(turn, adapter)
    assert.deepEqual(attached, { role: 'assistant', content: 'done' })
    assert.equal(Object.hasOwn(attached, 'provider_state'), false)
    assert.equal(Object.hasOwn(attached, 'provider_content'), false)
  })
})
