import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'

import { attachModelTurn } from '../../model-io/attach-turn.js'
import { resolveProtocolAdapter } from '../index.js'
import {
  decodeAnthropicResponse,
  projectAnthropicModelResultToLegacy,
  projectAnthropicProviderContent,
} from './response.js'

const PROPERTY_SEED = 812051213
const PROPERTY_RUNS = 250
const PROTOCOL = 'anthropic-messages'
const SAFE_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789_']

const safeTokenArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 1, maxLength: 16 })
  .map(characters => characters.join(''))
const shortTextArbitrary = fc.string({ maxLength: 80 })
const jsonObjectArbitrary = fc.dictionary(
  safeTokenArbitrary.map(token => `key_${token}`),
  fc.jsonValue(),
  { maxKeys: 6 },
)

const textBlockArbitrary = fc.record({
  text: shortTextArbitrary,
  extension: fc.jsonValue(),
}).map(({ text, extension }) => ({
  type: 'text',
  text,
  x_text_extension: extension,
}))

const toolUseBlockArbitrary = fc.record({
  id: safeTokenArbitrary,
  name: safeTokenArbitrary,
  input: jsonObjectArbitrary,
  extension: fc.jsonValue(),
}).map(({ id, name, input, extension }) => ({
  type: 'tool_use',
  id: `call_${id}`,
  name: `tool_${name}`,
  input,
  x_tool_extension: extension,
}))

const unknownBlockArbitrary = fc.record({
  typeSuffix: safeTokenArbitrary,
  payload: fc.jsonValue(),
  extension: fc.jsonValue(),
}).map(({ typeSuffix, payload, extension }) => ({
  type: `future_block_${typeSuffix}`,
  payload,
  x_unknown_extension: extension,
}))

const preservedKnownBlockArbitrary = fc.oneof(
  fc.record({
    thinking: shortTextArbitrary,
    signature: shortTextArbitrary,
    extension: fc.jsonValue(),
  }).map(({ thinking, signature, extension }) => ({
    type: 'thinking',
    thinking,
    signature,
    x_thinking_extension: extension,
  })),
  fc.record({
    data: shortTextArbitrary,
    extension: fc.jsonValue(),
  }).map(({ data, extension }) => ({
    type: 'redacted_thinking',
    data,
    x_redacted_extension: extension,
  })),
  fc.record({
    mediaType: fc.constantFrom('image/png', 'image/jpeg', 'image/webp'),
    data: shortTextArbitrary,
    extension: fc.jsonValue(),
  }).map(({ mediaType, data, extension }) => ({
    type: 'image',
    source: { type: 'base64', media_type: mediaType, data },
    x_image_extension: extension,
  })),
)

const anyBlockArbitrary = fc.oneof(
  textBlockArbitrary,
  toolUseBlockArbitrary,
  unknownBlockArbitrary,
  preservedKnownBlockArbitrary,
)

const scenarioArbitrary = fc.record({
  modelSuffix: safeTokenArbitrary,
  stopSuffix: safeTokenArbitrary,
  requestSuffix: safeTokenArbitrary,
  requiredText: textBlockArbitrary,
  requiredTool: toolUseBlockArbitrary,
  requiredUnknown: unknownBlockArbitrary,
  extraBlocks: fc.array(anyBlockArbitrary, { maxLength: 8 }),
  insertionPoints: fc.tuple(fc.nat(), fc.nat(), fc.nat()),
}).map(generated => {
  const blocks = structuredClone(generated.extraBlocks)
  const requiredBlocks = [
    generated.requiredText,
    generated.requiredTool,
    generated.requiredUnknown,
  ]
  requiredBlocks.forEach((block, index) => {
    const insertionPoint = generated.insertionPoints[index] % (blocks.length + 1)
    blocks.splice(insertionPoint, 0, block)
  })

  return {
    blocks,
    model: `claude-property-${generated.modelSuffix}`,
    requestId: `req_${generated.requestSuffix}`,
    stopReason: `future_stop_${generated.stopSuffix}`,
  }
})

function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map(key => [key, sortJsonValue(value[key])]),
  )
}

function reverseJsonObjectKeys(value) {
  if (Array.isArray(value)) return value.map(reverseJsonObjectKeys)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.keys(value)
      .reverse()
      .map(key => [key, reverseJsonObjectKeys(value[key])]),
  )
}

function responseFor(scenario, blocks = scenario.blocks) {
  return {
    id: `msg_${scenario.model}`,
    type: 'message',
    role: 'assistant',
    model: scenario.model,
    content: structuredClone(blocks),
    stop_reason: scenario.stopReason,
    stop_sequence: null,
  }
}

function parsedJsonSemantics(value) {
  return JSON.parse(JSON.stringify(value))
}

function expectedArgumentsJson(input) {
  return JSON.stringify(sortJsonValue(parsedJsonSemantics(input)))
}

function assertKnownProjections(result, blocks) {
  const expectedText = blocks
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
  const toolBlocks = blocks.filter(block => block.type === 'tool_use')

  assert.equal(result.text, expectedText)
  assert.equal(result.items.length, blocks.length)
  assert.equal(result.toolCalls.length, toolBlocks.length)

  let toolIndex = 0
  blocks.forEach((block, index) => {
    const item = result.items[index]
    if (block.type === 'text') {
      assert.deepStrictEqual(item, {
        kind: 'message',
        role: 'assistant',
        content: block.text,
      })
      return
    }
    if (block.type === 'tool_use') {
      const call = item.call
      assert.equal(item.kind, 'local_tool_call')
      assert.equal(call.id, block.id)
      assert.equal(call.name, block.name)
      assert.deepStrictEqual(call.arguments, sortJsonValue(parsedJsonSemantics(block.input)))
      assert.equal(call.argumentsJson, expectedArgumentsJson(block.input))
      assert.equal(call.executable, true)
      assert.deepStrictEqual(result.toolCalls[toolIndex], call)
      toolIndex += 1
      return
    }
    assert.deepStrictEqual(item, {
      kind: 'opaque',
      protocol: PROTOCOL,
      reference: `content:${index}`,
    })
  })
}

function assertStateBackedCompatibilityView(entry, expectedBlocks) {
  assert.deepStrictEqual(entry.provider_state.replay.payload.blocks, expectedBlocks)
  assert.deepStrictEqual(entry.provider_content, {
    protocol: PROTOCOL,
    blocks: expectedBlocks,
  })
  assert.deepStrictEqual(
    entry.provider_content,
    projectAnthropicProviderContent(entry.provider_state),
  )
  assert.notStrictEqual(
    entry.provider_content.blocks,
    entry.provider_state.replay.payload.blocks,
  )
}

// Feature: anthropic-messages-protocol, Property 12: Anthropic response normalization preserves all provider blocks
// **Validates: Requirements 5.1–5.7, 5.12, 5.13, 15.9, 19.16**
test(`Property 12: Anthropic response normalization preserves all provider blocks (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(scenarioArbitrary, scenario => {
      const raw = responseFor(scenario)
      const rawSnapshot = structuredClone(raw)
      const result = decodeAnthropicResponse(raw, { requestId: scenario.requestId })

      assertKnownProjections(result, rawSnapshot.content)
      assert.equal(result.model, scenario.model)
      assert.equal(result.requestId, scenario.requestId)
      assert.deepStrictEqual(result.termination, {
        kind: 'unknown',
        providerReason: scenario.stopReason,
      })
      assert.equal(result.providerMetadata.stop_reason, scenario.stopReason)

      const stateBlocks = result.providerState.replay.payload.blocks
      assert.deepStrictEqual(stateBlocks, rawSnapshot.content)
      assert.notStrictEqual(stateBlocks, raw.content)
      stateBlocks.forEach((block, index) => {
        assert.notStrictEqual(block, raw.content[index])
      })

      const knownOnlyBlocks = rawSnapshot.content.filter(
        block => block.type === 'text' || block.type === 'tool_use',
      )
      const knownOnlyResult = decodeAnthropicResponse(
        responseFor(scenario, knownOnlyBlocks),
        { requestId: scenario.requestId },
      )
      assert.equal(result.text, knownOnlyResult.text)
      assert.deepStrictEqual(result.toolCalls, knownOnlyResult.toolCalls)

      const reorderedToolInputs = rawSnapshot.content.map(block =>
        block.type === 'tool_use'
          ? { ...structuredClone(block), input: reverseJsonObjectKeys(block.input) }
          : structuredClone(block)
      )
      const reorderedResult = decodeAnthropicResponse(
        responseFor(scenario, reorderedToolInputs),
        { requestId: scenario.requestId },
      )
      assert.deepStrictEqual(
        reorderedResult.toolCalls.map(call => call.argumentsJson),
        result.toolCalls.map(call => call.argumentsJson),
      )

      raw.content.forEach(block => {
        block.__source_mutation = true
        if (block.type === 'tool_use') block.input.__source_input_mutation = true
      })
      raw.content.push({ type: 'future_source_mutation' })
      assert.deepStrictEqual(stateBlocks, rawSnapshot.content)

      const adapter = resolveProtocolAdapter(PROTOCOL)
      const canonicalEntry = attachModelTurn(result, adapter)
      const legacy = projectAnthropicModelResultToLegacy(result)
      const legacyEntry = legacy.choices[0].message
      const directCompatibilityView = projectAnthropicProviderContent(result.providerState)

      assert.deepStrictEqual(legacyEntry, canonicalEntry)
      assert.deepStrictEqual(directCompatibilityView, {
        protocol: PROTOCOL,
        blocks: rawSnapshot.content,
      })
      assertStateBackedCompatibilityView(canonicalEntry, rawSnapshot.content)
      assertStateBackedCompatibilityView(legacyEntry, rawSnapshot.content)
      assert.deepStrictEqual(
        legacyEntry.tool_calls.map(call => call.function.arguments),
        result.toolCalls.map(call => call.argumentsJson),
      )

      directCompatibilityView.blocks[0].__direct_view_mutation = true
      legacyEntry.provider_content.blocks[0].__compatibility_mutation = true
      legacyEntry.provider_state.replay.payload.blocks[0].__entry_state_mutation = true
      result.providerState.replay.payload.blocks[0].__result_state_mutation = true

      assert.equal(Object.hasOwn(stateBlocks[0], '__direct_view_mutation'), false)
      assert.equal(Object.hasOwn(stateBlocks[0], '__compatibility_mutation'), false)
      assert.equal(
        Object.hasOwn(legacyEntry.provider_content.blocks[0], '__entry_state_mutation'),
        false,
      )
      assert.equal(
        Object.hasOwn(canonicalEntry.provider_state.replay.payload.blocks[0], '__entry_state_mutation'),
        false,
      )
      assert.equal(
        Object.hasOwn(canonicalEntry.provider_content.blocks[0], '__result_state_mutation'),
        false,
      )
      assert.deepStrictEqual(raw, {
        ...rawSnapshot,
        content: [
          ...rawSnapshot.content.map(block => ({
            ...block,
            __source_mutation: true,
            ...(block.type === 'tool_use'
              ? { input: { ...block.input, __source_input_mutation: true } }
              : {}),
          })),
          { type: 'future_source_mutation' },
        ],
      })
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
