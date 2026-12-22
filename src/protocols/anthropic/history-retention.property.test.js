import { Buffer } from 'node:buffer'
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'

import {
  normalizeImageLimits,
  projectHistoryImages,
} from '../../content/projection.js'
import {
  createLocalFunctionTool,
  createModelRequestFromMessages,
} from '../../model-io/model-request.js'
import {
  collectProviderRetentionBindings,
  estimateMessageTokens,
  sliceWithRetentionBindings,
} from '../../memory-policy.js'
import { estimateToolsTokens } from '../../context-manager.js'
import { LlmProtocolAdaptationError } from '../errors.js'
import {
  ANTHROPIC_MESSAGES_PROTOCOL,
  resolveProtocolAdapter,
} from '../index.js'
import { decodeAnthropicResponse } from './response.js'

const PROPERTY_RUNS = 250
const SAFE_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789_']
const PROTOCOL = ANTHROPIC_MESSAGES_PROTOCOL
const PROPERTY_SEED_ENV = 'PROPERTY16_SEED'

const safeTokenArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 1, maxLength: 14 })
  .map(characters => characters.join(''))
const shortTextArbitrary = fc.string({ maxLength: 48 })
const schemaTypeArbitrary = fc.constantFrom('string', 'number', 'integer', 'boolean')
const toolArbitrary = fc.record({
  token: safeTokenArbitrary,
  description: shortTextArbitrary,
  schemaType: schemaTypeArbitrary,
}).map(({ token, description, schemaType }) => ({
  name: `tool_${token}`,
  description,
  parameters: {
    type: 'object',
    properties: { value: { type: schemaType } },
    required: ['value'],
    additionalProperties: false,
  },
}))
const toolsArbitrary = fc.uniqueArray(toolArbitrary, {
  minLength: 1,
  maxLength: 3,
  selector: tool => tool.name,
})

const scenarioArbitrary = fc.record({
  token: safeTokenArbitrary,
  openingText: shortTextArbitrary,
  prefixExchanges: fc.array(
    fc.record({ assistant: shortTextArbitrary, user: shortTextArbitrary }),
    { maxLength: 3 },
  ),
  boundToolCount: fc.integer({ min: 0, max: 3 }),
  suffixToolCount: fc.integer({ min: 0, max: 3 }),
  includeToolImages: fc.boolean(),
  imageWidth: fc.integer({ min: 1, max: 64 }),
  imageHeight: fc.integer({ min: 1, max: 64 }),
  imageTail: fc.uint8Array({ maxLength: 24 }),
  tools: toolsArbitrary,
  opaqueReplay: fc.jsonValue(),
  budgetMode: fc.constantFrom('none', 'full', 'suffix', 'generated'),
  budgetValue: fc.integer({ min: 0, max: 2_000 }),
  candidateCutValue: fc.nat({ max: 100 }),
  minimumMessagesValue: fc.nat({ max: 100 }),
  allowOneMessageOverBudget: fc.boolean(),
  mutationKind: fc.constantFrom('system', 'tools', 'history-text', 'history-image'),
})

function configuredPropertySeed() {
  const value = process.env[PROPERTY_SEED_ENV]
  if (value === undefined || value === '') return undefined
  const seed = Number(value)
  if (!Number.isSafeInteger(seed)) {
    throw new TypeError(`${PROPERTY_SEED_ENV} must be a safe integer`)
  }
  return seed
}

function pngUrl(width, height, tail) {
  const bytes = Buffer.alloc(33 + tail.length)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  Buffer.from(tail).copy(bytes, 33)
  return `data:image/png;base64,${bytes.toString('base64')}`
}

function imagePart(url) {
  return { type: 'image_url', image_url: { url } }
}

function toolCalls(group, count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `${group}_call_${index}`,
    type: 'function',
    function: { name: `${group}_tool_${index}`, arguments: '{"value":"generated"}' },
  }))
}

function appendToolGroup(history, group, calls, {
  providerState,
  imageUrl,
  includeImages,
} = {}) {
  const assistantIndex = history.length
  const assistant = {
    _propertyId: `${group}_assistant`,
    role: 'assistant',
    content: `${group} assistant`,
    ...(calls.length > 0 ? { tool_calls: calls } : {}),
    ...(providerState === undefined ? {} : { provider_state: providerState }),
  }
  history.push(assistant)

  const ids = [assistant._propertyId]
  for (let index = 0; index < calls.length; index++) {
    const id = `${group}_tool_result_${index}`
    ids.push(id)
    history.push({
      _propertyId: id,
      role: 'tool',
      tool_call_id: calls[index].id,
      name: calls[index].function.name,
      content: includeImages && index % 2 === 0
        ? [{ type: 'text', text: `${group} result ${index}` }, imagePart(imageUrl)]
        : `${group} result ${index}`,
    })
  }

  return { assistantIndex, end: history.length, ids }
}

function modelTools(tools) {
  return tools.map(tool => createLocalFunctionTool({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
  }))
}

function modelRequest({ systemInstruction, history, tools }) {
  return createModelRequestFromMessages({
    model: 'claude-property-retention',
    messages: [
      { role: 'system', content: systemInstruction },
      ...history,
    ],
    tools: modelTools(tools),
    generation: { maxOutputTokens: 4096 },
    target: {
      protocol: PROTOCOL,
      protocolOptions: { version: '2026-10-21' },
    },
    resolveAdapter: resolveProtocolAdapter,
  })
}

async function prepareRequest({ apiKey, systemInstruction, history, tools }) {
  const adapter = resolveProtocolAdapter(PROTOCOL)
  const request = modelRequest({ systemInstruction, history, tools })
  return adapter.prepareRequest({
    apiKey,
    request,
    target: request.target,
    runtime: 'node',
  })
}

function anthropicProviderState({ calls, opaqueReplay, prefixDigest, providerSecret }) {
  const blocks = [
    {
      type: 'thinking',
      thinking: '',
      signature: providerSecret,
      property_opaque_replay: opaqueReplay,
    },
    { type: 'text', text: 'bound assistant' },
    ...calls.map(call => ({
      type: 'tool_use',
      id: call.id,
      name: call.function.name,
      input: { value: 'generated' },
    })),
  ]
  return decodeAnthropicResponse({
    id: 'property-bound-response',
    type: 'message',
    role: 'assistant',
    model: 'claude-property-retention',
    content: blocks,
    stop_reason: calls.length > 0 ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  }, { prefixDigest }).providerState
}

async function buildScenario(generated) {
  const oldImageUrl = pngUrl(
    generated.imageWidth,
    generated.imageHeight,
    generated.imageTail,
  )
  const currentImageUrl = pngUrl(
    generated.imageHeight,
    generated.imageWidth,
    Uint8Array.from(generated.imageTail, byte => byte ^ 0xff),
  )
  const systemInstruction = `system-prefix-${generated.token}`
  const providerSecret = `provider-secret-${generated.token}`
  const apiKey = `api-key-secret-${generated.token}`
  const history = [{
    _propertyId: 'prefix_image_user',
    role: 'user',
    content: [
      { type: 'text', text: generated.openingText },
      imagePart(oldImageUrl),
    ],
  }]

  generated.prefixExchanges.forEach((exchange, index) => {
    history.push({
      _propertyId: `prefix_assistant_${index}`,
      role: 'assistant',
      content: exchange.assistant,
    })
    history.push({
      _propertyId: `prefix_user_${index}`,
      role: 'user',
      content: exchange.user,
    })
  })

  const bindingStart = history.length
  const prefixSnapshot = {
    systemInstruction,
    tools: structuredClone(generated.tools),
    history: structuredClone(history),
  }
  const initialPrepared = await prepareRequest({
    apiKey,
    systemInstruction,
    history,
    tools: generated.tools,
  })
  const prefixDigest = initialPrepared.requestContext.prefixDigest
  const boundCalls = toolCalls('bound', generated.boundToolCount)
  const providerState = anthropicProviderState({
    calls: boundCalls,
    opaqueReplay: generated.opaqueReplay,
    prefixDigest,
    providerSecret,
  })
  const boundGroup = appendToolGroup(history, 'bound', boundCalls, {
    providerState,
    imageUrl: oldImageUrl,
    includeImages: generated.includeToolImages,
  })
  const binding = {
    start: bindingStart,
    end: boundGroup.end,
    atomic: true,
    requiresPrefix: true,
  }
  assert.equal(boundGroup.assistantIndex, bindingStart)

  history.push({
    _propertyId: 'suffix_user_before_tools',
    role: 'user',
    content: 'continue after the bound group',
  })
  const toolGroups = [boundGroup]
  if (generated.suffixToolCount > 0) {
    toolGroups.push(appendToolGroup(
      history,
      'suffix',
      toolCalls('suffix', generated.suffixToolCount),
      {
        imageUrl: oldImageUrl,
        includeImages: generated.includeToolImages,
      },
    ))
  }
  history.push(
    { _propertyId: 'suffix_user_final', role: 'user', content: 'finish safely' },
    { _propertyId: 'suffix_assistant_final', role: 'assistant', content: 'finished' },
    {
      _propertyId: 'current_image_user',
      role: 'user',
      content: [{ type: 'text', text: 'current image' }, imagePart(currentImageUrl)],
    },
  )

  const fixedTokens = estimateMessageTokens({ role: 'system', content: systemInstruction })
    + estimateToolsTokens(generated.tools)
  const historyTokens = history.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
  const suffixTokens = history
    .slice(binding.end)
    .reduce((sum, message) => sum + estimateMessageTokens(message), 0)
  const budget = generated.budgetMode === 'none'
    ? 0
    : generated.budgetMode === 'full'
      ? fixedTokens + historyTokens + generated.budgetValue
      : generated.budgetMode === 'suffix'
        ? fixedTokens + suffixTokens
        : generated.budgetValue
  const candidateCut = generated.candidateCutValue % (history.length + 1)
  const minimumMessages = 1 + (
    generated.minimumMessagesValue % Math.min(3, history.length)
  )

  return {
    apiKey,
    binding,
    budget,
    candidateCut,
    currentImageUrl,
    fixedTokens,
    history,
    minimumMessages,
    oldImageUrl,
    prefixDigest,
    prefixSnapshot,
    providerSecret,
    providerState,
    systemInstruction,
    toolGroups,
    tools: generated.tools,
  }
}

function assertSanitized(error, scenario, expectedCode) {
  assert.equal(error instanceof LlmProtocolAdaptationError, true)
  assert.equal(error.protocol, PROTOCOL)
  assert.equal(error.code, expectedCode)
  const diagnostic = `${String(error)}\n${JSON.stringify(error)}`
  for (const protectedValue of [
    scenario.apiKey,
    scenario.providerSecret,
    scenario.systemInstruction,
    scenario.oldImageUrl,
    scenario.currentImageUrl,
  ]) {
    assert.equal(diagnostic.includes(protectedValue), false)
  }
  return true
}

function totalCost(messages, fixedTokens) {
  return fixedTokens + messages.reduce(
    (sum, message) => sum + estimateMessageTokens(message),
    0,
  )
}

function assertToolGroupsAreWhole(retained, groups) {
  const retainedIds = new Set(retained.map(message => message._propertyId))
  for (const group of groups) {
    const retainedCount = group.ids.filter(id => retainedIds.has(id)).length
    assert.equal(
      retainedCount === 0 || retainedCount === group.ids.length,
      true,
      `tool group ${group.ids[0]} must be retained or removed as a whole`,
    )
    for (const toolId of group.ids.slice(1)) {
      if (retainedIds.has(toolId)) assert.equal(retainedIds.has(group.ids[0]), true)
    }
  }
}

function mutateParticipatingPrefix(scenario, mutationKind) {
  const changed = {
    systemInstruction: scenario.prefixSnapshot.systemInstruction,
    tools: structuredClone(scenario.prefixSnapshot.tools),
    history: structuredClone(scenario.history),
  }
  if (mutationKind === 'system') {
    changed.systemInstruction += '::changed'
  } else if (mutationKind === 'tools') {
    changed.tools[0].description += '::changed'
  } else if (mutationKind === 'history-text') {
    changed.history[0].content[0].text += '::changed'
  } else {
    changed.history[0].content[1].image_url.url =
      `https://images.example.test/property-${scenario.prefixDigest}.png`
  }
  return changed
}

const propertySeed = configuredPropertySeed()
const propertyConfiguration = {
  numRuns: PROPERTY_RUNS,
  ...(propertySeed === undefined ? {} : { seed: propertySeed }),
}

// Feature: anthropic-messages-protocol, Property 16: History reduction never leaves a broken provider replay prefix
// **Validates: Requirements 8.9–8.15, 20.7**
test(`Property 16: History reduction never leaves a broken provider replay prefix (seed=${propertySeed ?? 'default'}, numRuns=${PROPERTY_RUNS})`, async () => {
  await fc.assert(
    fc.asyncProperty(scenarioArbitrary, async generated => {
      const scenario = await buildScenario(generated)
      const historySnapshot = structuredClone(scenario.history)
      const stateSnapshot = structuredClone(scenario.providerState)

      const bindings = collectProviderRetentionBindings(scenario.history, {
        resolveAdapter: resolveProtocolAdapter,
      })
      assert.deepEqual(bindings, [{ ...scenario.binding, protocol: PROTOCOL }])
      assert.equal(JSON.stringify(bindings).includes(scenario.providerSecret), false)

      let retained
      let conflict
      try {
        retained = sliceWithRetentionBindings(
          scenario.history,
          scenario.candidateCut,
          {
            resolveAdapter: resolveProtocolAdapter,
            minimumMessages: scenario.minimumMessages,
            allowOneMessageOverBudget: generated.allowOneMessageOverBudget,
            withinBudget: suffix => totalCost(suffix, scenario.fixedTokens) <= scenario.budget,
          },
        )
      } catch (error) {
        conflict = error
      }

      const retainedIds = new Set(retained?.map(message => message._propertyId) ?? [])
      const boundIds = scenario.toolGroups[0].ids
      const preserved = retained !== undefined
        && boundIds.every(id => retainedIds.has(id))
      const removed = retained !== undefined
        && boundIds.every(id => !retainedIds.has(id))
      const rejected = conflict !== undefined
      assert.equal(
        [preserved, removed, rejected].filter(Boolean).length,
        1,
        'reduction must preserve the complete replay prefix, remove the atomic group, or reject',
      )

      if (preserved) {
        const requiredPrefixIds = scenario.history
          .slice(0, scenario.binding.end)
          .map(message => message._propertyId)
        assert.deepEqual(
          [...retainedIds].filter(id => requiredPrefixIds.includes(id)),
          requiredPrefixIds,
        )
        const retainedState = retained.find(message => message.provider_state)?.provider_state
        assert.deepEqual(retainedState, stateSnapshot)
        assert.notStrictEqual(retainedState, scenario.providerState)
      } else if (removed) {
        const firstRetainedIndex = retained.length === 0
          ? scenario.history.length
          : scenario.history.findIndex(
            message => message._propertyId === retained[0]._propertyId,
          )
        assert.ok(firstRetainedIndex >= scenario.binding.end)
        assert.equal(retained.some(message => message.provider_state), false)
      } else {
        assertSanitized(conflict, scenario, 'provider_retention_conflict')
        assert.equal(conflict.contentType, 'provider-replay-retention')
      }

      if (retained !== undefined) {
        assert.ok(retained.length >= scenario.minimumMessages)
        assertToolGroupsAreWhole(retained, scenario.toolGroups)
        const withinBudget = totalCost(retained, scenario.fixedTokens) <= scenario.budget
        assert.equal(
          withinBudget
            || (generated.allowOneMessageOverBudget && retained.length === 1),
          true,
          'a successful reduction must meet the budget or the declared one-message floor',
        )
      }
      assert.deepEqual(scenario.history, historySnapshot)
      assert.deepEqual(scenario.providerState, stateSnapshot)

      const imageCount = scenario.history.reduce((count, message) => (
        count + (Array.isArray(message.content)
          ? message.content.filter(part => part?.type === 'image_url').length
          : 0)
      ), 0)
      assert.ok(imageCount >= 2)
      assert.throws(
        () => projectHistoryImages(scenario.history, {
          vision: true,
          imageLimits: normalizeImageLimits({
            maxImages: imageCount - 1,
            countQuantum: 1,
          }),
          resolveAdapter: resolveProtocolAdapter,
        }),
        error => assertSanitized(error, scenario, 'provider_retention_conflict'),
      )
      assert.deepEqual(scenario.history, historySnapshot)

      const unchanged = await prepareRequest({
        apiKey: scenario.apiKey,
        systemInstruction: scenario.systemInstruction,
        history: scenario.history,
        tools: scenario.tools,
      })
      assert.deepEqual(unchanged.requestContext.replayPrefixDigests, [{
        messageIndex: unchanged.requestContext.replayPrefixDigests[0].messageIndex,
        prefixDigest: scenario.prefixDigest,
      }])

      const changedPrefix = mutateParticipatingPrefix(scenario, generated.mutationKind)
      let httpCalls = 0
      await assert.rejects(
        async () => {
          await prepareRequest({
            apiKey: scenario.apiKey,
            ...changedPrefix,
          })
          httpCalls++
        },
        error => assertSanitized(error, scenario, 'anthropic_thinking_prefix_mismatch'),
      )
      assert.equal(httpCalls, 0)
      assert.deepEqual(scenario.history, historySnapshot)
      assert.deepEqual(scenario.providerState, stateSnapshot)
    }),
    propertyConfiguration,
  )
})
