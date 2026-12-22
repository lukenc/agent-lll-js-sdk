import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

import { preflightAdapterCapabilities } from './capabilities.js'

const PROPERTY_SEED = 220221023
const PROPERTY_RUNS = 200
const MODALITIES = Object.freeze(['text', 'image', 'audio', 'file'])
const REPLAY_RANK = Object.freeze({
  none: 0,
  'message-bound': 1,
  'turn-bound': 2,
})

const modalitySetArbitrary = fc.uniqueArray(fc.constantFrom(...MODALITIES), {
  maxLength: MODALITIES.length,
})

const streamCapabilitiesArbitrary = fc.record({
  itemLifecycle: fc.boolean(),
  textDelta: fc.boolean(),
  reasoningDelta: fc.boolean(),
  localToolArgumentsDelta: fc.boolean(),
})

const capabilitiesArbitrary = fc.record({
  historyModes: fc.constantFrom(
    ['full-history'],
    ['provider-managed'],
    ['full-history', 'provider-managed'],
    ['provider-managed', 'full-history']
  ),
  continuationIds: fc.boolean(),
  tools: fc.record({
    localFunction: fc.boolean(),
    server: fc.boolean(),
  }),
  inputModalities: modalitySetArbitrary,
  toolResultModalities: modalitySetArbitrary,
  providerState: fc.record({
    opaqueReplay: fc.constantFrom('none', 'message-bound', 'turn-bound'),
    retentionHook: fc.boolean(),
  }),
  stream: streamCapabilitiesArbitrary,
})

const requestSemanticsArbitrary = fc.record({
  historyMode: fc.constantFrom('full-history', 'provider-managed'),
  continuationIds: fc.boolean(),
  localFunction: fc.boolean(),
  serverTools: fc.boolean(),
  inputModalities: modalitySetArbitrary,
  toolResultModalities: modalitySetArbitrary,
  opaqueReplay: fc.constantFrom('none', 'message-bound', 'turn-bound'),
  stream: streamCapabilitiesArbitrary,
})

const metadataArbitrary = fc.record({
  provider: fc.string({ minLength: 1, maxLength: 24 }),
  model: fc.string({ minLength: 1, maxLength: 24 }),
  url: fc.string({ maxLength: 80 }),
  response: fc.jsonValue(),
})

const propertyCaseArbitrary = fc.record({
  capabilities: capabilitiesArbitrary,
  semantics: requestSemanticsArbitrary,
  metadata: metadataArbitrary,
})

function contentParts(modalities) {
  return modalities.map((kind, index) => {
    if (kind === 'text') return { kind, text: `text-${index}` }
    if (kind === 'image') return { kind, url: `https://example.test/image-${index}.png` }
    return { kind, value: `opaque-${index}` }
  })
}

function providerState(semantics) {
  return {
    protocol: 'generated-protocol',
    mode: semantics.historyMode,
    replay: { kind: 'generated-replay' },
  }
}

function buildRequest(semantics, metadata) {
  const input = []

  if (semantics.toolResultModalities.length > 0) {
    input.push({
      kind: 'local_tool_result',
      result: { content: contentParts(semantics.toolResultModalities) },
    })
  }

  if (semantics.opaqueReplay === 'message-bound') {
    input.push({
      kind: 'message',
      role: 'assistant',
      content: [],
      providerState: providerState(semantics),
    })
  } else if (semantics.opaqueReplay === 'turn-bound') {
    input.push({
      kind: 'provider_replay',
      state: providerState(semantics),
    })
  }

  return {
    model: metadata.model,
    instructions: semantics.inputModalities.length === 0
      ? []
      : [{
          scope: 'conversation',
          role: 'system',
          content: contentParts(semantics.inputModalities),
        }],
    input,
    tools: semantics.localFunction
      ? [{
          name: 'generated_tool',
          description: 'Generated local function tool',
          inputSchema: { type: 'object' },
        }]
      : [],
    generation: {},
    // These fields intentionally model data that capability preflight must not
    // consult. Only the generated request semantics above may affect acceptance.
    provider: metadata.provider,
    url: metadata.url,
    response: metadata.response,
  }
}

function buildOptions(semantics) {
  return {
    historyMode: semantics.historyMode,
    continuationIds: semantics.continuationIds,
    serverTools: semantics.serverTools,
    stream: semantics.stream,
  }
}

function expectedRequirements(semantics) {
  return {
    historyMode: semantics.historyMode,
    continuationIds: semantics.continuationIds,
    tools: {
      localFunction: semantics.localFunction || semantics.toolResultModalities.length > 0,
      server: semantics.serverTools,
    },
    inputModalities: semantics.inputModalities,
    toolResultModalities: semantics.toolResultModalities,
    providerState: { opaqueReplay: semantics.opaqueReplay },
    stream: {
      itemLifecycle: semantics.stream.itemLifecycle,
      textDelta: semantics.stream.textDelta,
      reasoningDelta: semantics.stream.reasoningDelta,
      localToolArgumentsDelta: semantics.stream.localToolArgumentsDelta,
    },
  }
}

function expectedAcceptance(capabilities, required) {
  return capabilities.historyModes.includes(required.historyMode) &&
    (!required.continuationIds || capabilities.continuationIds) &&
    (!required.tools.localFunction || capabilities.tools.localFunction) &&
    (!required.tools.server || capabilities.tools.server) &&
    required.inputModalities.every(value => capabilities.inputModalities.includes(value)) &&
    required.toolResultModalities.every(value => capabilities.toolResultModalities.includes(value)) &&
    REPLAY_RANK[required.providerState.opaqueReplay] <=
      REPLAY_RANK[capabilities.providerState.opaqueReplay] &&
    Object.entries(required.stream).every(
      ([key, requested]) => !requested || capabilities.stream[key]
    )
}

function captureDecision(capabilities, request, options) {
  try {
    return {
      accepted: true,
      required: preflightAdapterCapabilities(capabilities, request, options),
    }
  } catch (error) {
    if (error?.code !== 'unsupported_adapter_capability') throw error
    return {
      accepted: false,
      code: error.code,
      capability: error.capability,
    }
  }
}

// Feature: anthropic-messages-protocol, Property 22: Capability preflight depends only on declared runtime capabilities
// **Validates: Requirements 20.14, 20.18, 20.19, 20.20, 21.23**
test('Property 22: capability preflight depends only on declared runtime capabilities', () => {
  fc.assert(
    fc.property(propertyCaseArbitrary, ({ capabilities, semantics, metadata }) => {
      const changedMetadata = {
        provider: `${metadata.provider}-changed`,
        model: `${metadata.model}-changed`,
        url: `${metadata.url}#changed`,
        response: { changed: true, original: metadata.response },
      }
      const options = buildOptions(semantics)
      const required = expectedRequirements(semantics)

      const first = captureDecision(
        capabilities,
        buildRequest(semantics, metadata),
        options
      )
      const afterMetadataChange = captureDecision(
        capabilities,
        buildRequest(semantics, changedMetadata),
        options
      )

      assert.deepStrictEqual(afterMetadataChange, first)
      assert.equal(first.accepted, expectedAcceptance(capabilities, required))
      if (first.accepted) assert.deepStrictEqual(first.required, required)
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS }
  )
})
