import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'

import { attachModelTurn } from '../../model-io/attach-turn.js'
import { createModelRequestFromMessages } from '../../model-io/model-request.js'
import {
  createItemDeltaEvent,
  createItemDoneEvent,
  createItemStartEvent,
  createLegacyStreamProjector,
} from '../../model-io/stream-events.js'
import { reasoningText } from '../../reasoning.js'
import { resolveProtocolAdapter } from '../index.js'
import { encodeAnthropicRequest } from './request.js'
import {
  anthropicVisibleReasoning,
  decodeAnthropicResponse,
  projectAnthropicModelResultToLegacy,
  projectAnthropicProviderContent,
  projectAnthropicProviderReplay,
} from './response.js'

const PROPERTY_SEED = 1508060406
const PROPERTY_RUNS = 250
const PROTOCOL = 'anthropic-messages'
const SIGNATURE_PREFIX = 'property15-signature-secret-'
const REDACTED_PREFIX = 'property15-redacted-secret-'
const SAFE_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789_']

const safeTokenArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 1, maxLength: 16 })
  .map(characters => characters.join(''))

const publicChunkArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 1, maxLength: 20 })
  .map(characters => characters.join(''))

const chunksArbitrary = fc.array(publicChunkArbitrary, { minLength: 1, maxLength: 4 })

const signatureArbitrary = fc
  .array(safeTokenArbitrary, { minLength: 1, maxLength: 4 })
  .map(parts => {
    const chunks = [
      `${SIGNATURE_PREFIX}${parts[0]}`,
      ...parts.slice(1).map(part => `-${part}`),
    ]
    return { chunks, value: chunks.join('') }
  })

function futureExtension(tag, payload) {
  const signature = `${SIGNATURE_PREFIX}field-${tag}`
  const data = `${REDACTED_PREFIX}field-${tag}`
  return {
    value: {
      signature,
      redacted_data: data,
      payload,
    },
    protectedValues: [signature, data],
  }
}

const emptyThinkingCaseArbitrary = fc.record({
  signature: signatureArbitrary,
  tag: safeTokenArbitrary,
  payload: fc.jsonValue(),
  emitEmptyDelta: fc.boolean(),
}).map(({ signature, tag, payload, emitEmptyDelta }) => {
  const extension = futureExtension(tag, payload)
  return {
    kind: 'thinking',
    block: {
      type: 'thinking',
      thinking: '',
      signature: signature.value,
      x_future_thinking: extension.value,
    },
    thinkingChunks: emitEmptyDelta ? [''] : [],
    signatureChunks: signature.chunks,
    protectedValues: [signature.value, ...extension.protectedValues],
  }
})

const visibleThinkingCaseArbitrary = fc.record({
  thinkingChunks: chunksArbitrary,
  signature: signatureArbitrary,
  tag: safeTokenArbitrary,
  payload: fc.jsonValue(),
}).map(({ thinkingChunks, signature, tag, payload }) => {
  const extension = futureExtension(tag, payload)
  return {
    kind: 'thinking',
    block: {
      type: 'thinking',
      thinking: thinkingChunks.join(''),
      signature: signature.value,
      x_future_thinking: extension.value,
    },
    thinkingChunks,
    signatureChunks: signature.chunks,
    protectedValues: [signature.value, ...extension.protectedValues],
  }
})

const redactedCaseArbitrary = fc.record({
  tag: safeTokenArbitrary,
  payload: fc.jsonValue(),
}).map(({ tag, payload }) => {
  const data = `${REDACTED_PREFIX}${tag}`
  const extension = futureExtension(`redacted-${tag}`, payload)
  return {
    kind: 'redacted_thinking',
    block: {
      type: 'redacted_thinking',
      data,
      x_future_redacted: extension.value,
    },
    protectedValues: [data, ...extension.protectedValues],
  }
})

const unknownCaseArbitrary = fc.record({
  tag: safeTokenArbitrary,
  payload: fc.jsonValue(),
}).map(({ tag, payload }) => {
  const signature = `${SIGNATURE_PREFIX}unknown-${tag}`
  const data = `${REDACTED_PREFIX}unknown-${tag}`
  const extension = futureExtension(`unknown-${tag}`, payload)
  return {
    kind: 'unknown',
    block: {
      type: `future_block_${tag}`,
      text: `unknown_text_${tag}`,
      thinking: `unknown_thinking_${tag}`,
      signature,
      data,
      x_future_unknown: extension.value,
    },
    protectedValues: [signature, data, ...extension.protectedValues],
  }
})

const textCaseArbitrary = fc.record({
  textChunks: chunksArbitrary,
  tag: safeTokenArbitrary,
  payload: fc.jsonValue(),
}).map(({ textChunks, tag, payload }) => {
  const extension = futureExtension(`text-${tag}`, payload)
  return {
    kind: 'text',
    block: {
      type: 'text',
      text: textChunks.join(''),
      x_future_text: extension.value,
    },
    textChunks,
    protectedValues: extension.protectedValues,
  }
})

const anyBlockCaseArbitrary = fc.oneof(
  emptyThinkingCaseArbitrary,
  visibleThinkingCaseArbitrary,
  redactedCaseArbitrary,
  unknownCaseArbitrary,
  textCaseArbitrary,
)

const scenarioArbitrary = fc.record({
  emptyThinking: emptyThinkingCaseArbitrary,
  visibleThinking: visibleThinkingCaseArbitrary,
  redacted: redactedCaseArbitrary,
  unknown: unknownCaseArbitrary,
  text: textCaseArbitrary,
  extras: fc.array(anyBlockCaseArbitrary, { maxLength: 6 }),
  insertionPoints: fc.tuple(fc.nat(), fc.nat(), fc.nat(), fc.nat(), fc.nat()),
}).map(generated => {
  const cases = structuredClone(generated.extras)
  const required = [
    generated.emptyThinking,
    generated.visibleThinking,
    generated.redacted,
    generated.unknown,
    generated.text,
  ]
  required.forEach((blockCase, index) => {
    const insertionPoint = generated.insertionPoints[index] % (cases.length + 1)
    cases.splice(insertionPoint, 0, structuredClone(blockCase))
  })
  return { cases }
})

function target() {
  return {
    protocol: PROTOCOL,
    protocolOptions: { version: '2026-10-21' },
  }
}

function responseWith(blocks) {
  return {
    id: 'msg_property_15',
    type: 'message',
    role: 'assistant',
    model: 'claude-property-15',
    content: structuredClone(blocks),
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 2 },
  }
}

function rawStreamEventsFor(cases) {
  const events = []
  cases.forEach((blockCase, index) => {
    const startBlock = structuredClone(blockCase.block)
    if (blockCase.kind === 'thinking') {
      startBlock.thinking = ''
      startBlock.signature = ''
    } else if (blockCase.kind === 'text') {
      startBlock.text = ''
    }

    events.push({
      type: 'content_block_start',
      index,
      content_block: startBlock,
    })

    for (const text of blockCase.textChunks ?? []) {
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text },
      })
    }
    for (const thinking of blockCase.thinkingChunks ?? []) {
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'thinking_delta', thinking },
      })
    }
    for (const signature of blockCase.signatureChunks ?? []) {
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'signature_delta', signature },
      })
    }

    events.push({ type: 'content_block_stop', index })
  })
  return events
}

function materializeEquivalentStreamBlocks(events) {
  const openBlocks = new Map()
  const completed = []

  for (const event of events) {
    if (event.type === 'content_block_start') {
      openBlocks.set(event.index, structuredClone(event.content_block))
      continue
    }
    if (event.type === 'content_block_delta') {
      const block = openBlocks.get(event.index)
      if (event.delta.type === 'text_delta') block.text += event.delta.text
      if (event.delta.type === 'thinking_delta') block.thinking += event.delta.thinking
      if (event.delta.type === 'signature_delta') block.signature += event.delta.signature
      continue
    }
    completed[event.index] = openBlocks.get(event.index)
    openBlocks.delete(event.index)
  }

  return completed
}

function semanticEventsFor(rawEvents) {
  const events = []
  for (const event of rawEvents) {
    if (event.type === 'content_block_start') {
      const item = {
        kind: 'opaque',
        protocol: PROTOCOL,
        reference: `content:${event.index}`,
      }
      events.push(createItemStartEvent({ index: event.index, item }))
      events.push(createItemDeltaEvent({
        index: event.index,
        delta: { kind: 'opaque', value: structuredClone(event.content_block) },
      }))
      continue
    }
    if (event.type === 'content_block_delta') {
      if (event.delta.type === 'text_delta') {
        events.push(createItemDeltaEvent({
          index: event.index,
          delta: { kind: 'text', text: event.delta.text },
        }))
      } else if (event.delta.type === 'thinking_delta') {
        events.push(createItemDeltaEvent({
          index: event.index,
          delta: { kind: 'reasoning', text: event.delta.thinking },
        }))
      } else {
        events.push(createItemDeltaEvent({
          index: event.index,
          delta: { kind: 'opaque', value: structuredClone(event.delta) },
        }))
      }
      continue
    }
    events.push(createItemDoneEvent({
      index: event.index,
      item: {
        kind: 'opaque',
        protocol: PROTOCOL,
        reference: `content:${event.index}`,
      },
    }))
  }
  return events
}

function expectedPublicIncrementalEvents(rawEvents) {
  const events = []
  for (const event of rawEvents) {
    if (event.type !== 'content_block_delta') continue
    if (event.delta.type === 'text_delta' && event.delta.text) {
      events.push({ type: 'delta', content: event.delta.text })
    }
    if (event.delta.type === 'thinking_delta' && event.delta.thinking) {
      events.push({ type: 'reasoning', content: event.delta.thinking })
    }
  }
  return events
}

function assertNoProtectedValues(value, protectedValues, label) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  for (const protectedValue of protectedValues) {
    assert.equal(
      serialized.includes(protectedValue),
      false,
      `${label} exposed protected provider data`,
    )
  }
}

// Feature: anthropic-messages-protocol, Property 15: Thinking blocks are exact, ordered, and non-public by default
// **Validates: Requirements 6.4–6.6, 8.1–8.8**
test(`Property 15: Thinking blocks are exact, ordered, and non-public by default (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(scenarioArbitrary, scenario => {
      const blocks = scenario.cases.map(blockCase => structuredClone(blockCase.block))
      const protectedValues = scenario.cases.flatMap(blockCase => blockCase.protectedValues)
      const exactBlocksJson = JSON.stringify(blocks)
      const rawStreamEvents = rawStreamEventsFor(scenario.cases)

      assert.equal(
        JSON.stringify(materializeEquivalentStreamBlocks(rawStreamEvents)),
        exactBlocksJson,
      )

      const raw = responseWith(blocks)
      const result = decodeAnthropicResponse(raw)
      const adapter = resolveProtocolAdapter(PROTOCOL)
      const entry = attachModelTurn(result, adapter)

      assert.equal(JSON.stringify(result.providerState.replay.payload.blocks), exactBlocksJson)
      assert.equal(JSON.stringify(entry.provider_state.replay.payload.blocks), exactBlocksJson)
      assert.equal(JSON.stringify(entry.provider_content.blocks), exactBlocksJson)
      assert.deepEqual(
        entry.provider_content,
        projectAnthropicProviderContent(entry.provider_state),
      )

      const expectedVisibleReasoning = blocks
        .filter(block => block.type === 'thinking' && typeof block.thinking === 'string')
        .map(block => block.thinking)
        .join('')
      const expectedPublicText = blocks
        .filter(block => block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('')

      assert.equal(anthropicVisibleReasoning(entry.provider_state), expectedVisibleReasoning)
      assert.equal(reasoningText(entry), expectedVisibleReasoning)
      assert.equal(result.text, expectedPublicText)
      assert.equal(entry.content, expectedPublicText)

      const modelRequest = createModelRequestFromMessages({
        model: 'claude-property-15',
        messages: [
          { role: 'user', content: 'prefix' },
          entry,
          { role: 'user', content: 'continue' },
        ],
        generation: {},
        target: target(),
        resolveAdapter: resolveProtocolAdapter,
      })
      const stateSnapshot = structuredClone(entry.provider_state)
      const prepared = encodeAnthropicRequest({
        apiKey: 'property-15-test-key',
        request: modelRequest,
        target: modelRequest.target,
        runtime: 'node',
        projectProviderReplay: projectAnthropicProviderReplay,
      })

      assert.equal(JSON.stringify(prepared.wireBody.messages[1].content), exactBlocksJson)
      assert.deepEqual(entry.provider_state, stateSnapshot)
      assert.notStrictEqual(
        prepared.wireBody.messages[1].content,
        entry.provider_state.replay.payload.blocks,
      )

      const projector = createLegacyStreamProjector({
        toLegacyResponse: adapter.projections.toLegacyResponse,
      })
      const publicIncrementalEvents = semanticEventsFor(rawStreamEvents)
        .flatMap(event => projector.project(event))
      assert.deepEqual(
        publicIncrementalEvents,
        expectedPublicIncrementalEvents(rawStreamEvents),
      )

      const legacy = projectAnthropicModelResultToLegacy(result)
      assertNoProtectedValues(result.text, protectedValues, 'normalized text')
      assertNoProtectedValues(result.items, protectedValues, 'normalized public items')
      assertNoProtectedValues(result.providerMetadata, protectedValues, 'provider metadata')
      assertNoProtectedValues(entry.content, protectedValues, 'Canonical public text')
      assertNoProtectedValues(expectedVisibleReasoning, protectedValues, 'visible reasoning')
      assertNoProtectedValues(publicIncrementalEvents, protectedValues, 'public stream events')
      assertNoProtectedValues(legacy.provider_metadata, protectedValues, 'legacy log-safe metadata')

      const conflictSignature = `${SIGNATURE_PREFIX}conflict`
      const conflictData = `${REDACTED_PREFIX}conflict`
      const conflictingEntry = structuredClone(entry)
      conflictingEntry.provider_content.blocks.push({
        type: 'redacted_thinking',
        data: conflictData,
        signature: conflictSignature,
      })
      const conflictSnapshot = structuredClone(conflictingEntry)

      assert.throws(
        () => createModelRequestFromMessages({
          model: 'claude-property-15',
          messages: [conflictingEntry],
          generation: {},
          target: target(),
          resolveAdapter: resolveProtocolAdapter,
        }),
        error => {
          const allProtectedValues = [
            ...protectedValues,
            conflictSignature,
            conflictData,
          ]
          assert.match(error.message, /provider_content must match provider_state/)
          assertNoProtectedValues(String(error), allProtectedValues, 'error message')
          assertNoProtectedValues(error, allProtectedValues, 'serialized error')
          return true
        },
      )
      assert.deepEqual(conflictingEntry, conflictSnapshot)
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
