import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

import { resolveModelAliases, resolveModel } from './models.js'
import {
  ANTHROPIC_MESSAGES_PROTOCOL,
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  resolveProtocolAdapter,
} from '../protocols/index.js'
import { createMainProtocolTarget } from '../protocols/target.js'

const PROPERTY_SEED = 5081202
const PROPERTY_RUNS = 250

const tokenArbitrary = fc
  .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'), { minLength: 1, maxLength: 16 })
  .map(chars => chars.join(''))

const propertyCaseArbitrary = fc.record({
  protocol: fc.constantFrom(
    OPENAI_CHAT_COMPLETIONS_PROTOCOL,
    ANTHROPIC_MESSAGES_PROTOCOL,
  ),
  explicitProtocol: fc.constantFrom(
    OPENAI_CHAT_COMPLETIONS_PROTOCOL,
    ANTHROPIC_MESSAGES_PROTOCOL,
  ),
  model: tokenArbitrary,
  apiKey: tokenArbitrary,
  endpointId: tokenArbitrary,
  parentOnly: tokenArbitrary,
  parentShared: tokenArbitrary,
  childOnly: tokenArbitrary,
  childShared: tokenArbitrary,
  parentVision: fc.boolean(),
  explicitVision: fc.boolean(),
  parentReasoningEffort: fc.option(tokenArbitrary, { nil: undefined }),
  explicitReasoningEffort: fc.oneof(tokenArbitrary, fc.constant(null)),
  exactAliasListsValues: fc.boolean(),
  changedField: fc.constantFrom('model', 'url', 'apiKey'),
  explicitChanges: fc.record({
    model: fc.boolean(),
    url: fc.boolean(),
    apiKey: fc.boolean(),
  }),
})

function changedValue(field, parent) {
  if (field === 'model') return `${parent.model}-changed`
  if (field === 'url') return `${parent.url}/changed`
  return `${parent.apiKey}-changed`
}

function targetChangingSpec(field, parent) {
  return { [field]: changedValue(field, parent) }
}

function expectedProtocolTarget(parent, spec) {
  const model = spec.model ?? parent.model
  const apiKey = spec.apiKey ?? parent.apiKey
  const url = spec.url ?? parent.url
  const changed = model !== parent.model || apiKey !== parent.apiKey || url !== parent.url
  const hasProtocol = Object.hasOwn(spec, 'protocol') && spec.protocol !== undefined
  const hasOptions = Object.hasOwn(spec, 'protocolOptions') && spec.protocolOptions !== undefined

  if (!changed && !hasProtocol && !hasOptions) return parent.mainTarget

  const protocol = hasProtocol
    ? spec.protocol
    : (changed ? OPENAI_CHAT_COMPLETIONS_PROTOCOL : parent.mainTarget.protocol)
  const inheritsOptions = !changed && protocol === parent.mainTarget.protocol
  return {
    protocol,
    protocolOptions: {
      ...(inheritsOptions ? parent.mainTarget.protocolOptions : {}),
      ...(hasOptions ? spec.protocolOptions : {}),
    },
  }
}

function expectedVision(parent, spec) {
  if (typeof spec.vision === 'boolean') return spec.vision
  return spec.model == null ? parent.vision === true : false
}

function expectedReasoningEffort(parent, alias) {
  if (Object.hasOwn(alias, 'reasoningEffort')) return alias.reasoningEffort ?? undefined
  const sameReasoningTarget = alias.model === parent.model && alias.url === parent.url
  return sameReasoningTarget
    && typeof parent.reasoningEffort === 'string'
    && parent.reasoningEffort.length > 0
    ? parent.reasoningEffort
    : undefined
}

// Feature: anthropic-messages-protocol, Property 2: Subagent target resolution follows declared precedence
// **Validates: Requirements 1.15, 1.16, 12.5, 12.6, 12.7, 12.8**
test(`Property 2: subagent target resolution follows declared precedence (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(propertyCaseArbitrary, generated => {
      const parentProtocolOptions = {
        parentOnly: generated.parentOnly,
        shared: generated.parentShared,
      }
      const mainTarget = createMainProtocolTarget({
        protocol: generated.protocol,
        protocolOptions: parentProtocolOptions,
      }, resolveProtocolAdapter(generated.protocol))
      const parent = {
        model: `model-${generated.model}`,
        apiKey: `key-${generated.apiKey}`,
        url: `https://parent.example/${generated.endpointId}`,
        simpleModel: `simple-${generated.model}`,
        simpleApiKey: `simple-key-${generated.apiKey}`,
        simpleUrl: `https://simple.example/${generated.endpointId}`,
        mainTarget,
        simpleTarget: mainTarget,
        vision: generated.parentVision,
        simpleVision: generated.parentVision,
        reasoningEffort: generated.parentReasoningEffort,
      }
      const childOptions = {
        childOnly: generated.childOnly,
        shared: generated.childShared,
      }
      const exactSpec = generated.exactAliasListsValues
        ? { model: parent.model, url: parent.url, apiKey: parent.apiKey }
        : {}
      const explicitSpec = {
        ...(generated.explicitChanges.model ? { model: `${parent.model}-explicit` } : {}),
        ...(generated.explicitChanges.url ? { url: `${parent.url}/explicit` } : {}),
        ...(generated.explicitChanges.apiKey ? { apiKey: `${parent.apiKey}-explicit` } : {}),
        protocol: generated.explicitProtocol,
        protocolOptions: childOptions,
      }
      const configured = {
        exact: exactSpec,
        changed: targetChangingSpec(generated.changedField, parent),
        explicit: explicitSpec,
        optionsOnly: { protocolOptions: childOptions },
        changedWithOptions: {
          ...targetChangingSpec(generated.changedField, parent),
          protocolOptions: childOptions,
        },
        inheritedVision: {},
        changedModelVision: { model: `${parent.model}-vision` },
        explicitVision: { model: `${parent.model}-vision-explicit`, vision: generated.explicitVision },
        sameReasoningTarget: {},
        changedKeyReasoningTarget: { apiKey: `${parent.apiKey}-reasoning` },
        changedUrlReasoningTarget: { url: `${parent.url}/reasoning` },
        explicitReasoning: {
          model: `${parent.model}-reasoning`,
          reasoningEffort: generated.explicitReasoningEffort,
        },
      }

      const aliases = resolveModelAliases(parent, configured)

      for (const [name, spec] of Object.entries(configured)) {
        const alias = aliases[name]
        const expectedTarget = expectedProtocolTarget(parent, spec)

        assert.equal(alias.model, spec.model ?? parent.model)
        assert.equal(alias.apiKey, spec.apiKey ?? parent.apiKey)
        assert.equal(alias.url, spec.url ?? parent.url)
        assert.equal(alias.vision, expectedVision(parent, spec))

        if (expectedTarget === parent.mainTarget) {
          assert.equal(alias.protocolTarget, parent.mainTarget)
        } else {
          assert.equal(alias.protocolTarget.protocol, expectedTarget.protocol)
          assert.deepEqual(alias.protocolTarget.protocolOptions, expectedTarget.protocolOptions)
        }

        const child = resolveModel({ requested: name, type: null, aliases, parent })
        assert.equal(child.model, alias.model)
        assert.equal(child.apiKey, alias.apiKey)
        assert.equal(child.url, alias.url)
        assert.equal(child.vision, alias.vision)
        assert.equal(child.protocolTarget, alias.protocolTarget)

        const reasoningEffort = expectedReasoningEffort(parent, alias)
        if (reasoningEffort === undefined) {
          assert.equal(Object.hasOwn(child, 'reasoningEffort'), false)
        } else {
          assert.equal(child.reasoningEffort, reasoningEffort)
        }
      }

      assert.equal(aliases.exact.protocolTarget, parent.mainTarget)
      assert.equal(aliases.changed.protocolTarget.protocol, OPENAI_CHAT_COMPLETIONS_PROTOCOL)
      assert.deepEqual(aliases.changed.protocolTarget.protocolOptions, {})
      assert.equal(aliases.explicit.protocolTarget.protocol, generated.explicitProtocol)
      assert.equal(aliases.explicit.protocolTarget.protocolOptions.shared, generated.childShared)
      assert.equal(aliases.optionsOnly.protocolTarget.protocol, parent.mainTarget.protocol)
      assert.equal(aliases.optionsOnly.protocolTarget.protocolOptions.parentOnly, generated.parentOnly)
      assert.equal(aliases.optionsOnly.protocolTarget.protocolOptions.shared, generated.childShared)
      assert.equal(aliases.changedWithOptions.protocolTarget.protocol, OPENAI_CHAT_COMPLETIONS_PROTOCOL)
      assert.deepEqual(aliases.changedWithOptions.protocolTarget.protocolOptions, childOptions)

      assert.equal(aliases.inheritedVision.vision, generated.parentVision)
      assert.equal(aliases.changedModelVision.vision, false)
      assert.equal(aliases.explicitVision.vision, generated.explicitVision)
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
