import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'

import { Agent } from '../../agent.js'
import {
  decodeAnthropicResponse,
  normalizeAnthropicUsage,
} from './response.js'

const PROPERTY_SEED = 17062026
const PROPERTY_RUNS = 250
const INPUT_FIELDS = [
  'input_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
]

const validTokenArbitrary = fc.oneof(
  fc.integer({ min: 0, max: 1_000_000 }),
  fc.constant(-0),
)
const invalidTokenArbitrary = fc.oneof(
  fc.integer({ min: -1_000_000, max: -1 }),
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
  fc.constant(null),
  fc.constant(undefined),
  fc.boolean(),
  fc.string({ maxLength: 24 }),
  fc.array(fc.integer(), { maxLength: 3 }),
  fc.record({ unsupported: fc.boolean() }),
)
const tokenSlotArbitrary = fc.oneof(
  fc.constant({ present: false }),
  validTokenArbitrary.map(value => ({ present: true, value })),
  invalidTokenArbitrary.map(value => ({ present: true, value })),
)
const outputDetailsSlotArbitrary = fc.oneof(
  fc.constant({ present: false }),
  fc.oneof(
    fc.constant(null),
    fc.string({ maxLength: 24 }),
    fc.array(fc.integer(), { maxLength: 3 }),
  ).map(value => ({ present: true, value })),
  fc.record({
    thinkingTokens: tokenSlotArbitrary,
    futureDetail: fc.jsonValue(),
  }).map(({ thinkingTokens, futureDetail }) => {
    const value = { future_detail: futureDetail }
    if (thinkingTokens.present) value.thinking_tokens = thinkingTokens.value
    return { present: true, value }
  }),
)

function assignSlot(target, key, slot) {
  if (slot.present) target[key] = slot.value
}

const partialUsageArbitrary = fc.record({
  inputTokens: tokenSlotArbitrary,
  cacheCreationTokens: tokenSlotArbitrary,
  cacheReadTokens: tokenSlotArbitrary,
  outputTokens: tokenSlotArbitrary,
  outputDetails: outputDetailsSlotArbitrary,
  futurePayload: fc.jsonValue(),
}).map(generated => {
  const usage = {
    future_usage: {
      payload: generated.futurePayload,
      nested: { markers: ['preserved'] },
    },
  }
  assignSlot(usage, 'input_tokens', generated.inputTokens)
  assignSlot(usage, 'cache_creation_input_tokens', generated.cacheCreationTokens)
  assignSlot(usage, 'cache_read_input_tokens', generated.cacheReadTokens)
  assignSlot(usage, 'output_tokens', generated.outputTokens)
  assignSlot(usage, 'output_tokens_details', generated.outputDetails)
  return usage
})

const cumulativeSnapshotsArbitrary = fc.array(
  fc.record({
    inputIncrement: fc.integer({ min: 1, max: 10_000 }),
    cacheCreationIncrement: fc.integer({ min: 1, max: 10_000 }),
    cacheReadIncrement: fc.integer({ min: 1, max: 10_000 }),
    outputIncrement: fc.integer({ min: 1, max: 10_000 }),
    thinkingIncrement: fc.integer({ min: 1, max: 10_000 }),
  }),
  { minLength: 2, maxLength: 8 },
).map(steps => {
  const totals = {
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
  }

  return steps.map((step, index) => {
    totals.input_tokens += step.inputIncrement
    totals.cache_creation_input_tokens += step.cacheCreationIncrement
    totals.cache_read_input_tokens += step.cacheReadIncrement
    totals.output_tokens += step.outputIncrement
    totals.thinking_tokens += step.thinkingIncrement
    return {
      input_tokens: totals.input_tokens,
      cache_creation_input_tokens: totals.cache_creation_input_tokens,
      cache_read_input_tokens: totals.cache_read_input_tokens,
      output_tokens: totals.output_tokens,
      output_tokens_details: { thinking_tokens: totals.thinking_tokens },
      future_snapshot: { index },
    }
  })
})

function knownTokenCount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Object.is(value, -0) ? 0 : value
}

function expectedNormalizedUsage(rawUsage) {
  const inputValues = INPUT_FIELDS
    .map(field => knownTokenCount(rawUsage[field]))
    .filter(value => value !== null)
  const outputDetails = rawUsage.output_tokens_details
  const thinkingTokens = outputDetails !== null
    && typeof outputDetails === 'object'
    && !Array.isArray(outputDetails)
    ? outputDetails.thinking_tokens
    : undefined

  return {
    input_tokens: inputValues.length === 0
      ? null
      : inputValues.reduce((sum, value) => sum + value, 0),
    output_tokens: knownTokenCount(rawUsage.output_tokens),
    cached_tokens: knownTokenCount(rawUsage.cache_read_input_tokens),
    reasoning_tokens: knownTokenCount(thinkingTokens),
  }
}

function assertNormalizedUsageShape(usage) {
  for (const [field, value] of Object.entries(usage)) {
    assert.equal(
      value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0),
      true,
      `${field} must be a finite non-negative number or null`,
    )
  }
}

function recordMainConversationAnchor(usage) {
  const host = {
    _lastAssembly: {
      fingerprint: 'property-17',
      estimatedTokens: 0,
      historyTokens: 0,
    },
    _tokenAnchor: null,
  }
  Agent.prototype._recordTokenAnchor.call(host, {
    'gen_ai.operation.name': 'agent.chat',
    'gen_ai.usage.input_tokens': usage.input_tokens,
    'gen_ai.usage.output_tokens': usage.output_tokens,
    'gen_ai.usage.cached_tokens': usage.cached_tokens,
    'gen_ai.usage.reasoning_tokens': usage.reasoning_tokens,
  })
  return host._tokenAnchor
}

function decodeWithUsage(usage) {
  return decodeAnthropicResponse({
    id: 'msg_property_17',
    model: 'claude-property',
    content: [],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage,
  })
}

// Feature: anthropic-messages-protocol, Property 17: Anthropic usage normalization is conservative and null-safe
// **Validates: Requirements 6.12, 9.1–9.9, 19.15**
test(`Property 17: Anthropic usage normalization is conservative and null-safe (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(
      partialUsageArbitrary,
      cumulativeSnapshotsArbitrary,
      (partialUsage, cumulativeSnapshots) => {
        const expectedPartial = expectedNormalizedUsage(partialUsage)
        const normalizedPartial = normalizeAnthropicUsage(partialUsage)
        assert.deepEqual(normalizedPartial, expectedPartial)
        assertNormalizedUsageShape(normalizedPartial)

        const rawSnapshot = structuredClone(partialUsage)
        const decoded = decodeWithUsage(partialUsage)
        assert.deepEqual(decoded.usage, expectedPartial)
        assert.deepEqual(decoded.providerMetadata.usage, rawSnapshot)
        assert.notStrictEqual(decoded.providerMetadata.usage, partialUsage)
        assert.notStrictEqual(
          decoded.providerMetadata.usage.future_usage,
          partialUsage.future_usage,
        )
        assert.notStrictEqual(
          decoded.providerMetadata.usage.future_usage.nested,
          partialUsage.future_usage.nested,
        )

        partialUsage.future_usage.nested.markers.push('source-mutation')
        assert.deepEqual(decoded.providerMetadata.usage, rawSnapshot)
        decoded.providerMetadata.usage.future_usage.nested.markers.push('metadata-mutation')
        assert.deepEqual(partialUsage.future_usage.nested.markers, [
          'preserved',
          'source-mutation',
        ])
        assert.deepEqual(decoded.usage, expectedPartial)

        let latestNormalized = null
        for (const snapshot of cumulativeSnapshots) {
          latestNormalized = normalizeAnthropicUsage(snapshot)
        }
        const expectedLatest = expectedNormalizedUsage(cumulativeSnapshots.at(-1))
        assert.deepEqual(latestNormalized, expectedLatest)
        assertNormalizedUsageShape(latestNormalized)

        const incorrectlyAccumulated = cumulativeSnapshots
          .map(normalizeAnthropicUsage)
          .reduce((total, usage) => ({
            input_tokens: total.input_tokens + usage.input_tokens,
            output_tokens: total.output_tokens + usage.output_tokens,
          }), { input_tokens: 0, output_tokens: 0 })
        assert.ok(incorrectlyAccumulated.input_tokens > latestNormalized.input_tokens)
        assert.ok(incorrectlyAccumulated.output_tokens > latestNormalized.output_tokens)

        const anchor = recordMainConversationAnchor(latestNormalized)
        const expectedAnchorTotal = latestNormalized.input_tokens + latestNormalized.output_tokens
        assert.equal(anchor.totalTokens, expectedAnchorTotal)
        assert.notEqual(
          anchor.totalTokens,
          expectedAnchorTotal + latestNormalized.cached_tokens,
          'cache-read tokens are already included in normalized input tokens',
        )
      },
    ),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
