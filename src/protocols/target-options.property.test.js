import test from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'

import {
  createMainProtocolTarget,
  deriveSidecarProtocolTarget,
} from './target.js'

const PROPERTY_SEED = 306202613
const PROPERTY_RUNS = 100
const PROTOCOL = 'anthropic-messages'
const DEFAULT_VERSION = '2026-10-21'
const FORBIDDEN_TARGET_FIELDS = new Set(['url', 'apiKey', 'api_key', 'model'])

const tokenArbitrary = fc
  .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'), { minLength: 1, maxLength: 12 })
  .map(chars => chars.join(''))
const paddedTokenArbitrary = fc
  .tuple(tokenArbitrary, fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 2 }))
  .map(([token, left, right]) => `${' '.repeat(left)}${token}${' '.repeat(right)}`)
const betaArbitrary = fc.oneof(
  paddedTokenArbitrary,
  fc.array(paddedTokenArbitrary, { minLength: 1, maxLength: 5 }),
)
const displayArbitrary = fc.option(
  fc.constantFrom('summarized', 'omitted'),
  { nil: undefined },
)

const enabledThinkingCaseArbitrary = fc
  .integer({ min: 1025, max: 8192 })
  .chain(maxTokens => fc
    .tuple(
      fc.constantFrom(
        { budget: 1023, valid: false },
        { budget: 1024, valid: true },
        { budget: maxTokens - 1, valid: true },
        { budget: maxTokens, valid: false },
        { budget: maxTokens + 1, valid: false },
        { budget: 1024.5, valid: false },
      ),
      displayArbitrary,
    )
    .map(([budgetCase, display]) => ({
      maxTokens,
      valid: budgetCase.valid,
      value: {
        type: 'enabled',
        budget_tokens: budgetCase.budget,
        ...(display === undefined ? {} : { display }),
      },
    })))

const otherThinkingCaseArbitrary = fc
  .tuple(
    fc.constantFrom('adaptive', 'between_tools', 'disabled'),
    displayArbitrary,
    fc.integer({ min: 1025, max: 8192 }),
  )
  .map(([type, display, maxTokens]) => ({
    maxTokens,
    valid: true,
    value: type === 'adaptive' && display !== undefined
      ? { type, display }
      : { type },
  }))

const thinkingCaseArbitrary = fc.oneof(
  enabledThinkingCaseArbitrary,
  otherThinkingCaseArbitrary,
)

const safePayloadArbitrary = fc.record({
  nested: fc.record({
    enabled: fc.boolean(),
    count: fc.integer({ min: -1000, max: 1000 }),
    label: fc.string({ maxLength: 24 }),
  }),
  list: fc.array(fc.record({
    id: fc.nat({ max: 1000 }),
    active: fc.boolean(),
  }), { maxLength: 5 }),
})

const configurationCaseArbitrary = fc
  .record({
    version: paddedTokenArbitrary,
    beta: betaArbitrary,
    thinkingCase: thinkingCaseArbitrary,
  })
  .chain(base => fc
    .constantFrom(
      'generic-only',
      'convenience-only',
      'equal',
      'conflict-version',
      'conflict-beta',
      'conflict-thinking',
      'invalid-version',
      'invalid-beta',
    )
    .map(mode => materializeConfigurationCase(base, mode)))

const sidecarCaseArbitrary = fc.oneof(
  fc.constant({ mode: 'inherit', expectedValid: true, convenience: {}, generic: {} }),
  configurationCaseArbitrary,
)

const propertyCaseArbitrary = fc.record({
  main: configurationCaseArbitrary,
  sidecar: sidecarCaseArbitrary,
  payload: safePayloadArbitrary,
  credentialField: fc.constantFrom(...FORBIDDEN_TARGET_FIELDS),
  secretSuffix: tokenArbitrary,
})

function materializeConfigurationCase(base, mode) {
  const canonical = {
    version: base.version,
    beta: structuredClone(base.beta),
    thinking: structuredClone(base.thinkingCase.value),
  }
  const generic = {}
  const convenience = {}

  if (mode === 'generic-only' || mode === 'equal' || mode.startsWith('conflict-')) {
    Object.assign(generic, structuredClone(canonical))
  }
  if (mode === 'convenience-only' || mode === 'equal') {
    Object.assign(convenience, toConvenienceOptions(canonical))
  }

  if (mode === 'conflict-version') {
    Object.assign(convenience, toConvenienceOptions({
      ...canonical,
      version: `${base.version.trim()}-different`,
    }))
  } else if (mode === 'conflict-beta') {
    Object.assign(convenience, toConvenienceOptions({
      ...canonical,
      beta: ['conflicting-beta'],
    }))
  } else if (mode === 'conflict-thinking') {
    Object.assign(convenience, toConvenienceOptions({
      ...canonical,
      thinking: canonical.thinking.type === 'disabled'
        ? { type: 'adaptive' }
        : { type: 'disabled' },
    }))
  } else if (mode === 'invalid-version') {
    Object.assign(generic, structuredClone(canonical), { version: '   ' })
  } else if (mode === 'invalid-beta') {
    Object.assign(generic, structuredClone(canonical), { beta: ['valid', '   '] })
  }

  const hasConflict = mode.startsWith('conflict-')
  const hasInvalidScalarShape = mode === 'invalid-version' || mode === 'invalid-beta'
  return {
    mode,
    maxTokens: base.thinkingCase.maxTokens,
    generic,
    convenience,
    expectedValid: base.thinkingCase.valid && !hasConflict && !hasInvalidScalarShape,
  }
}

function toConvenienceOptions({ version, beta, thinking }) {
  return {
    anthropicVersion: version,
    anthropicBeta: structuredClone(beta),
    anthropicThinking: structuredClone(thinking),
  }
}

function selectedOption(generic, genericKey, convenience, convenienceKey) {
  const genericValue = generic[genericKey]
  const convenienceValue = convenience[convenienceKey]
  if (
    genericValue !== undefined
    && convenienceValue !== undefined
    && !isDeepStrictEqual(genericValue, convenienceValue)
  ) {
    throw new TypeError(`${genericKey} conflicts with ${convenienceKey}`)
  }
  return convenienceValue === undefined ? genericValue : convenienceValue
}

function normalizeBeta(value) {
  if (value === undefined) return []
  const values = typeof value === 'string' ? [value] : value
  if (!Array.isArray(values) || values.length === 0) {
    throw new TypeError('beta must be a non-empty string or string array')
  }

  const normalized = []
  const seen = new Set()
  for (const item of values) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new TypeError('beta entries must be non-empty strings')
    }
    const trimmed = item.trim()
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      normalized.push(trimmed)
    }
  }
  return normalized
}

function normalizeThinking(value, maxTokens) {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('thinking must be a plain object')
  }
  if (!['adaptive', 'enabled', 'between_tools', 'disabled'].includes(value.type)) {
    throw new TypeError('thinking.type is invalid')
  }
  if (value.type === 'enabled') {
    if (
      !Number.isSafeInteger(value.budget_tokens)
      || value.budget_tokens < 1024
      || value.budget_tokens >= maxTokens
    ) {
      throw new TypeError('thinking budget must be an integer in [1024, max_tokens)')
    }
  }
  return value
}

// This fixture represents the adapter-owned option boundary only. Production
// Anthropic normalization remains task 7.1; this property exercises the generic
// ProtocolTarget's copying, freezing, derivation, and atomic-error guarantees.
function adapterBoundaryFixture({
  mainConvenience = {},
  sidecarConvenience = {},
  mainMaxTokens = 4096,
  sidecarMaxTokens = 4096,
  calls = [],
} = {}) {
  function normalize(protocolOptions, convenience, maxTokens) {
    const version = selectedOption(
      protocolOptions,
      'version',
      convenience,
      'anthropicVersion',
    ) ?? DEFAULT_VERSION
    if (typeof version !== 'string' || version.trim().length === 0) {
      throw new TypeError('version must be a non-empty string')
    }

    const beta = normalizeBeta(selectedOption(
      protocolOptions,
      'beta',
      convenience,
      'anthropicBeta',
    ))
    const thinking = normalizeThinking(selectedOption(
      protocolOptions,
      'thinking',
      convenience,
      'anthropicThinking',
    ), maxTokens)

    return {
      version: version.trim(),
      beta,
      ...(thinking === undefined ? {} : { thinking }),
      ...(protocolOptions.payload === undefined
        ? {}
        : { payload: protocolOptions.payload }),
    }
  }

  return Object.freeze({
    protocol: PROTOCOL,
    normalizeProtocolOptions({ protocolOptions }) {
      const adapterInput = structuredClone(protocolOptions)
      calls.push({ method: 'normalize', input: structuredClone(adapterInput) })
      mutateAdapterInput(protocolOptions)
      return normalize(adapterInput, mainConvenience, mainMaxTokens)
    },
    deriveProtocolOptions({ parentOptions, overrides, purpose }) {
      const parentSnapshot = parentOptions === undefined
        ? undefined
        : structuredClone(parentOptions)
      const overridesSnapshot = overrides === undefined
        ? undefined
        : structuredClone(overrides)
      calls.push({
        method: 'derive',
        parentOptions: parentSnapshot,
        overrides: overridesSnapshot,
        purpose,
      })
      mutateAdapterInput(parentOptions)
      mutateAdapterInput(overrides)

      if (overridesSnapshot === undefined) {
        return {
          version: parentSnapshot.version,
          beta: parentSnapshot.beta,
          purpose,
        }
      }
      return {
        ...normalize(overridesSnapshot, sidecarConvenience, sidecarMaxTokens),
        purpose,
      }
    },
  })
}

function mutateAdapterInput(value) {
  if (value === undefined) return
  if (value.payload?.nested) value.payload.nested.enabled = !value.payload.nested.enabled
  if (Array.isArray(value.beta)) value.beta.push('adapter-local-mutation')
}

function buildGenericOptions(configuration, payload, secret) {
  return {
    protocol: PROTOCOL,
    protocolOptions: {
      ...structuredClone(configuration.generic),
      payload: structuredClone(payload),
      credentialProbe: {
        url: `https://example.test/?token=${secret}`,
        apiKey: secret,
        api_key: secret,
        model: secret,
      },
    },
  }
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  assert.equal(Object.isFrozen(value), true)
  for (const child of Object.values(value)) assertDeepFrozen(child, seen)
}

function assertCredentialFree(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  for (const [key, child] of Object.entries(value)) {
    assert.equal(FORBIDDEN_TARGET_FIELDS.has(key), false)
    assertCredentialFree(child, seen)
  }
}

function mutateCallerOptions(options, convenience) {
  options.protocolOptions.payload.nested.enabled = !options.protocolOptions.payload.nested.enabled
  options.protocolOptions.payload.list.push({ id: 9999, active: false })
  if (Array.isArray(options.protocolOptions.beta)) options.protocolOptions.beta.push('caller-mutation')
  if (Array.isArray(convenience.anthropicBeta)) convenience.anthropicBeta.push('caller-mutation')
  if (convenience.anthropicThinking?.type === 'enabled') {
    convenience.anthropicThinking.budget_tokens = 0
  }
}

function assertSuccessfulTarget(target, beforeMutation) {
  assert.deepStrictEqual(Object.keys(target), ['protocol', 'protocolOptions'])
  assert.equal(target.protocol, PROTOCOL)
  assertDeepFrozen(target)
  assertCredentialFree(target)
  assert.throws(() => { target.protocolOptions.version = 'mutated' }, TypeError)
  assert.deepStrictEqual(target, beforeMutation)
}

// Feature: anthropic-messages-protocol, Property 3: Protocol options normalize or fail atomically
// **Validates: Requirements 2.5, 2.6, 2.7, 2.8, 8.16, 8.17, 8.18, 8.19, 20.3, 20.8, 20.9, 20.10, 20.11, 20.12, 20.13**
test('Property 3: protocol options normalize or fail atomically', () => {
  fc.assert(
    fc.property(propertyCaseArbitrary, generated => {
      const secret = `property-secret-${generated.secretSuffix}`

      const mainOptions = buildGenericOptions(
        generated.main,
        generated.payload,
        secret,
      )
      const mainOptionsSnapshot = structuredClone(mainOptions)
      const mainConvenience = structuredClone(generated.main.convenience)
      const mainConvenienceSnapshot = structuredClone(mainConvenience)
      const mainAdapter = adapterBoundaryFixture({
        mainConvenience,
        mainMaxTokens: generated.main.maxTokens,
      })

      if (generated.main.expectedValid) {
        const mainTarget = createMainProtocolTarget(mainOptions, mainAdapter)
        const targetSnapshot = structuredClone(mainTarget)
        assert.deepStrictEqual(mainOptions, mainOptionsSnapshot)
        assert.deepStrictEqual(mainConvenience, mainConvenienceSnapshot)
        mutateCallerOptions(mainOptions, mainConvenience)
        assertSuccessfulTarget(mainTarget, targetSnapshot)
      } else {
        assert.throws(
          () => createMainProtocolTarget(mainOptions, mainAdapter),
          TypeError,
        )
        assert.deepStrictEqual(mainOptions, mainOptionsSnapshot)
        assert.deepStrictEqual(mainConvenience, mainConvenienceSnapshot)
      }

      const calls = []
      const sidecarConvenience = structuredClone(generated.sidecar.convenience)
      const sidecarConvenienceSnapshot = structuredClone(sidecarConvenience)
      const sidecarAdapter = adapterBoundaryFixture({
        sidecarConvenience,
        sidecarMaxTokens: generated.sidecar.maxTokens ?? 4096,
        calls,
      })
      const parentOptions = buildGenericOptions({
        generic: {
          version: DEFAULT_VERSION,
          beta: ['parent-beta'],
          thinking: { type: 'adaptive' },
        },
      }, generated.payload, secret)
      const parentTarget = createMainProtocolTarget(parentOptions, sidecarAdapter)
      const parentSnapshot = structuredClone(parentTarget)
      const overrides = generated.sidecar.mode === 'inherit'
        ? {}
        : buildGenericOptions(generated.sidecar, generated.payload, secret)
      const derivationOverrides = generated.sidecar.mode === 'inherit'
        ? overrides
        : { protocolOptions: overrides.protocolOptions }
      const derivationSnapshot = structuredClone(derivationOverrides)

      if (generated.sidecar.expectedValid) {
        const sidecarTarget = deriveSidecarProtocolTarget(
          parentTarget,
          derivationOverrides,
          sidecarAdapter,
        )
        const sidecarSnapshot = structuredClone(sidecarTarget)
        assertSuccessfulTarget(sidecarTarget, sidecarSnapshot)
        assert.deepStrictEqual(parentTarget, parentSnapshot)
        assert.deepStrictEqual(derivationOverrides, derivationSnapshot)
        assert.deepStrictEqual(sidecarConvenience, sidecarConvenienceSnapshot)
        assert.equal(sidecarTarget.protocolOptions.purpose, 'sidecar')

        const deriveCall = calls.find(call => call.method === 'derive')
        assert.equal(deriveCall.purpose, 'sidecar')
        if (generated.sidecar.mode === 'inherit') {
          assert.equal(deriveCall.overrides, undefined)
          assert.equal(Object.hasOwn(sidecarTarget.protocolOptions, 'thinking'), false)
          assert.equal(Object.hasOwn(sidecarTarget.protocolOptions, 'payload'), false)
          assert.deepStrictEqual(sidecarTarget.protocolOptions.beta, ['parent-beta'])
        } else {
          assert.notEqual(deriveCall.overrides, undefined)
          assert.equal(Object.hasOwn(sidecarTarget.protocolOptions, 'thinking'), true)
        }

        mutateCallerOptions(
          generated.sidecar.mode === 'inherit' ? parentOptions : overrides,
          sidecarConvenience,
        )
        assert.deepStrictEqual(sidecarTarget, sidecarSnapshot)
      } else {
        assert.throws(
          () => deriveSidecarProtocolTarget(
            parentTarget,
            derivationOverrides,
            sidecarAdapter,
          ),
          TypeError,
        )
        assert.deepStrictEqual(parentTarget, parentSnapshot)
        assert.deepStrictEqual(derivationOverrides, derivationSnapshot)
        assert.deepStrictEqual(sidecarConvenience, sidecarConvenienceSnapshot)
      }

      const unsafeInput = buildGenericOptions({ generic: {} }, generated.payload, secret)
      const unsafeInputSnapshot = structuredClone(unsafeInput)
      const unsafeAdapter = Object.freeze({
        protocol: PROTOCOL,
        normalizeProtocolOptions({ protocolOptions }) {
          mutateAdapterInput(protocolOptions)
          return {
            safe: true,
            nested: { [generated.credentialField]: secret },
          }
        },
      })
      assert.throws(
        () => createMainProtocolTarget(unsafeInput, unsafeAdapter),
        new RegExp(`forbidden endpoint field \\"${generated.credentialField}\\"`),
      )
      assert.deepStrictEqual(unsafeInput, unsafeInputSnapshot)
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
