import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'
import {
  MODEL_TERMINATION_KINDS,
  createModelTurnResult,
  toLegacyFinishReason,
} from './model-result.js'
import { createProviderState } from './provider-state.js'
import {
  createItemDeltaEvent,
  createItemDoneEvent,
  createItemStartEvent,
  createResultEvent,
  createUsageEvent,
  projectLegacyStreamEvents,
} from './stream-events.js'

const PROPERTY_SEED = 230210234
const PROPERTY_RUNS = 100
const PUBLIC_EVENT_TYPES = new Set(['delta', 'reasoning', 'tool_call', 'usage', 'done'])

const nonEmptyStringArbitrary = fc.string({ minLength: 1, maxLength: 24 })
const usageArbitrary = fc.record({
  input_tokens: fc.nat({ max: 1_000_000 }),
  output_tokens: fc.nat({ max: 1_000_000 }),
  cached_tokens: fc.nat({ max: 1_000_000 }),
  reasoning_tokens: fc.nat({ max: 1_000_000 }),
})

const projectionCaseArbitrary = fc.record({
  textDelta: fc.string({ maxLength: 40 }),
  reasoningDelta: fc.string({ maxLength: 40 }),
  toolId: nonEmptyStringArbitrary,
  toolName: nonEmptyStringArbitrary,
  toolArgumentFragments: fc.array(fc.string({ maxLength: 20 }), { maxLength: 4 }),
  finalText: fc.string({ maxLength: 80 }),
  model: fc.option(nonEmptyStringArbitrary, { nil: null }),
  terminationKind: fc.constantFrom(...MODEL_TERMINATION_KINDS),
  usage: usageArbitrary,
  replay: fc.record({
    kind: nonEmptyStringArbitrary,
    payload: fc.jsonValue(),
  }),
  continuation: fc.record({
    id: nonEmptyStringArbitrary,
    metadata: fc.jsonValue(),
  }),
  opaqueValue: fc.jsonValue(),
})

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const child of Object.values(value)) deepFreeze(child)
  return Object.freeze(value)
}

function toLegacyResponse(result) {
  const message = {
    role: 'assistant',
    content: result.text,
  }
  if (result.providerState !== undefined) {
    message.provider_state = structuredClone(result.providerState)
  }
  if (result.toolCalls.length > 0) {
    message.tool_calls = result.toolCalls.map(call => ({
      id: call.id,
      type: 'function',
      function: {
        name: call.name,
        arguments: call.argumentsJson,
      },
    }))
  }

  return {
    choices: [{
      message,
      finish_reason: toLegacyFinishReason(result.termination),
    }],
    model: result.model,
    usage: { ...result.usage },
  }
}

function buildEvents(generated) {
  const providerState = createProviderState({
    protocol: 'fixture-protocol',
    replay: generated.replay,
    continuation: generated.continuation,
  })
  const providerStateSnapshot = structuredClone(providerState)
  deepFreeze(providerState)

  const result = createModelTurnResult({
    items: [],
    text: generated.finalText,
    termination: { kind: generated.terminationKind },
    usage: generated.usage,
    model: generated.model,
    providerState,
  })

  const toolArguments = generated.toolArgumentFragments.join('')
  const representableEvents = [
    createItemStartEvent({
      index: 2,
      item: {
        kind: 'local_tool_call',
        call: {
          id: generated.toolId,
          name: generated.toolName,
          argumentsJson: '',
        },
      },
    }),
    ...generated.toolArgumentFragments.map(text => createItemDeltaEvent({
      index: 2,
      itemId: generated.toolId,
      delta: { kind: 'tool_arguments', text },
    })),
    createItemDoneEvent({
      index: 2,
      item: {
        kind: 'local_tool_call',
        call: {
          id: generated.toolId,
          name: generated.toolName,
          argumentsJson: toolArguments,
        },
      },
    }),
    createItemDeltaEvent({
      index: 3,
      delta: { kind: 'text', text: generated.textDelta },
    }),
    createItemDeltaEvent({
      index: 4,
      delta: { kind: 'reasoning', text: generated.reasoningDelta },
    }),
    createUsageEvent(generated.usage),
    createResultEvent(result),
  ]

  const unrepresentableEvents = [
    createItemStartEvent({
      index: 0,
      item: { kind: 'opaque', protocol: 'fixture-protocol', reference: 'opaque-0' },
    }),
    createItemDeltaEvent({
      index: 0,
      delta: { kind: 'opaque', value: generated.opaqueValue },
    }),
    createItemDoneEvent({
      index: 0,
      item: { kind: 'opaque', protocol: 'fixture-protocol', reference: 'opaque-0' },
    }),
    createItemStartEvent({
      index: 1,
      item: { kind: 'message', role: 'assistant' },
    }),
    createItemDoneEvent({
      index: 1,
      item: { kind: 'message', role: 'assistant', content: generated.finalText },
    }),
  ]

  const resultEvent = representableEvents.at(-1)
  const eventsWithUnrepresentableItems = [
    unrepresentableEvents[0],
    representableEvents[0],
    unrepresentableEvents[1],
    ...representableEvents.slice(1, -1),
    ...unrepresentableEvents.slice(2),
    resultEvent,
  ]

  return {
    providerState,
    providerStateSnapshot,
    representableEvents,
    eventsWithUnrepresentableItems,
  }
}

// Feature: anthropic-messages-protocol, Property 23: Legacy compatibility projection is deterministic
// **Validates: Requirements 15.10, 21.2, 21.3, 21.4**
test('Property 23: legacy compatibility projection is deterministic', () => {
  fc.assert(
    fc.property(projectionCaseArbitrary, generated => {
      const {
        providerState,
        providerStateSnapshot,
        representableEvents,
        eventsWithUnrepresentableItems,
      } = buildEvents(generated)
      const options = { toLegacyResponse }

      const firstProjection = projectLegacyStreamEvents(eventsWithUnrepresentableItems, options)
      const repeatedProjection = projectLegacyStreamEvents(eventsWithUnrepresentableItems, options)
      const projectionWithoutUnrepresentableItems = projectLegacyStreamEvents(
        representableEvents,
        options
      )

      assert.deepStrictEqual(repeatedProjection, firstProjection)
      assert.deepStrictEqual(firstProjection, projectionWithoutUnrepresentableItems)
      assert.deepStrictEqual(providerState, providerStateSnapshot)
      assert.equal(firstProjection.filter(event => event.type === 'done').length, 1)
      assert.ok(firstProjection.every(event => PUBLIC_EVENT_TYPES.has(event.type)))
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS }
  )
})
