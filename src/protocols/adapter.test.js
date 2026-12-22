import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  EMPTY_PROVIDER_BINDINGS,
  createProviderState,
  describeProviderBindings,
  projectProviderStateToCanonicalEntry,
  validateProviderReplay,
  visibleProviderReasoning,
} from '../model-io/provider-state.js'
import {
  OPENAI_NOOP_RETENTION_HOOKS,
  defineAdapterHooks,
  openAIVisibleReasoning,
} from './adapter.js'

function hookFixture(calls = []) {
  return defineAdapterHooks({
    prepareRequest(options) {
      calls.push(['prepareRequest', options])
      return { headers: {}, wireBody: {}, requestContext: {} }
    },
    parseResponse(options) {
      calls.push(['parseResponse', options])
      return { text: '' }
    },
    createStreamAccumulator(options) {
      calls.push(['createStreamAccumulator', options])
      return { accept() { return [] }, finish() {} }
    },
    projections: {
      toLegacyResponse(result) {
        calls.push(['toLegacyResponse', result])
        return { choices: [] }
      },
      toLegacyStreamEvent(event) {
        calls.push(['toLegacyStreamEvent', event])
        return undefined
      },
      toCanonicalMemoryEntry({ entry, providerState }) {
        calls.push(['toCanonicalMemoryEntry', providerState])
        providerState.replay.nested.value = 'changed-inside-projection'
        return {
          ...entry,
          provider_content: { protocol: providerState.protocol },
        }
      },
      visibleReasoning(providerState) {
        calls.push(['visibleReasoning', providerState])
        providerState.replay.nested.value = 'changed-inside-reasoning'
        return 'visible reasoning'
      },
    },
    parseHttpError(options) {
      calls.push(['parseHttpError', options])
      return new Error('safe error')
    },
    retention: {
      describeBindings({ entries, providerState }) {
        calls.push(['describeBindings', providerState])
        providerState.replay.nested.value = 'changed-inside-retention'
        return [{ start: 0, end: entries.length, atomic: true, requiresPrefix: true }]
      },
      validateReplay({ providerState }) {
        calls.push(['validateReplay', providerState])
        providerState.replay.nested.value = 'changed-inside-validation'
        return 'validated'
      },
    },
  })
}

// Validates: Requirements 20.4, 20.5, 20.6, 20.7
describe('protocol adapter hook contract', () => {
  it('requires and freezes the complete wire, stream, projection, error, retention, replay, and reasoning surface', () => {
    const hooks = hookFixture()

    assert.deepEqual(Object.keys(hooks), [
      'prepareRequest',
      'parseResponse',
      'createStreamAccumulator',
      'projections',
      'parseHttpError',
      'retention',
    ])
    assert.deepEqual(Object.keys(hooks.projections), [
      'toLegacyResponse',
      'toLegacyStreamEvent',
      'toCanonicalMemoryEntry',
      'visibleReasoning',
    ])
    assert.deepEqual(Object.keys(hooks.retention), [
      'describeBindings',
      'validateReplay',
    ])
    assert.equal(Object.isFrozen(hooks), true)
    assert.equal(Object.isFrozen(hooks.projections), true)
    assert.equal(Object.isFrozen(hooks.retention), true)

    assert.throws(
      () => defineAdapterHooks({}),
      /projections must be a plain object/,
    )
    assert.throws(
      () => defineAdapterHooks({
        ...hookFixture(),
        prepareRequest: null,
      }),
      /prepareRequest must be a function/,
    )
    assert.throws(
      () => defineAdapterHooks({
        ...hookFixture(),
        projections: {
          ...hookFixture().projections,
          visibleReasoning: undefined,
        },
      }),
      /visibleReasoning must be a function/,
    )
    assert.throws(
      () => defineAdapterHooks({
        ...hookFixture(),
        unsupportedCodecHook() {},
      }),
      /unsupported field "unsupportedCodecHook"/,
    )
  })

  it('defines OpenAI provider-state hooks as unconstrained no-ops', () => {
    const arbitraryContext = {
      entries: [{ role: 'assistant', content: 'unchanged' }],
      providerState: { opaque: { future: true } },
      request: { any: 'shape' },
    }

    assert.strictEqual(
      OPENAI_NOOP_RETENTION_HOOKS.describeBindings(arbitraryContext),
      OPENAI_NOOP_RETENTION_HOOKS.describeBindings(),
    )
    assert.deepEqual(OPENAI_NOOP_RETENTION_HOOKS.describeBindings(), [])
    assert.equal(Object.isFrozen(OPENAI_NOOP_RETENTION_HOOKS.describeBindings()), true)
    assert.equal(OPENAI_NOOP_RETENTION_HOOKS.validateReplay(arbitraryContext), undefined)
    assert.equal(openAIVisibleReasoning(arbitraryContext.providerState), undefined)
  })
})

// Validates: Requirements 8.15, 19.17, 20.7, 20.21
describe('opaque ProviderState hook dispatch', () => {
  it('routes retention, replay, and visible reasoning only by providerState.protocol', () => {
    const calls = []
    const hooks = hookFixture(calls)
    const adapter = { protocol: 'fixture-protocol', ...hooks }
    const resolverCalls = []
    const resolveAdapter = function (protocol) {
      resolverCalls.push({ protocol, argumentCount: arguments.length })
      return adapter
    }
    const state = createProviderState({
      protocol: 'fixture-protocol',
      replay: { nested: { value: 'opaque-original' } },
    })
    const entries = [{ role: 'assistant', content: 'answer', provider_state: state }]

    assert.deepEqual(describeProviderBindings({
      entries,
      providerState: state,
      resolveAdapter,
    }), [{ start: 0, end: 1, atomic: true, requiresPrefix: true }])
    assert.equal(validateProviderReplay({
      request: { input: [] },
      providerState: state,
      requestContext: { safe: true },
      resolveAdapter,
    }), 'validated')
    assert.equal(visibleProviderReasoning({
      providerState: state,
      resolveAdapter,
    }), 'visible reasoning')

    assert.deepEqual(resolverCalls, [
      { protocol: 'fixture-protocol', argumentCount: 1 },
      { protocol: 'fixture-protocol', argumentCount: 1 },
      { protocol: 'fixture-protocol', argumentCount: 1 },
    ])
    assert.equal(state.replay.nested.value, 'opaque-original')
    assert.deepEqual(calls.map(([name]) => name), [
      'describeBindings',
      'validateReplay',
      'visibleReasoning',
    ])
  })

  it('lets the owning adapter derive a compatibility projection while common code attaches authoritative state', () => {
    const calls = []
    const hooks = hookFixture(calls)
    const adapter = { protocol: 'fixture-protocol', ...hooks }
    const state = createProviderState({
      protocol: 'fixture-protocol',
      replay: { nested: { value: 'opaque-original' } },
    })
    const entry = { role: 'assistant', content: 'answer', nested: { value: 1 } }

    const projected = projectProviderStateToCanonicalEntry({
      entry,
      providerState: state,
      resolveAdapter: protocol => {
        assert.equal(protocol, 'fixture-protocol')
        return adapter
      },
    })

    assert.deepEqual(projected, {
      role: 'assistant',
      content: 'answer',
      nested: { value: 1 },
      provider_content: { protocol: 'fixture-protocol' },
      provider_state: state,
    })
    assert.notStrictEqual(projected, entry)
    assert.notStrictEqual(projected.provider_state, state)
    assert.notStrictEqual(projected.provider_state.replay, state.replay)
    assert.equal(entry.nested.value, 1)
    assert.equal(Object.hasOwn(entry, 'provider_state'), false)
    assert.equal(state.replay.nested.value, 'opaque-original')
    assert.deepEqual(calls.map(([name]) => name), ['toCanonicalMemoryEntry'])
  })

  it('preserves no-state identity and performs no adapter lookup or hook call', () => {
    const entry = { role: 'assistant', content: 'answer' }
    let resolutions = 0
    const resolveAdapter = () => {
      resolutions++
      throw new Error('must not resolve without ProviderState')
    }

    assert.strictEqual(projectProviderStateToCanonicalEntry({
      entry,
      resolveAdapter,
    }), entry)
    assert.strictEqual(describeProviderBindings({
      entries: [entry],
      resolveAdapter,
    }), EMPTY_PROVIDER_BINDINGS)
    assert.equal(validateProviderReplay({
      request: {},
      resolveAdapter,
    }), undefined)
    assert.equal(visibleProviderReasoning({ resolveAdapter }), undefined)
    assert.equal(resolutions, 0)
  })

  it('rejects mismatched adapters and invalid hook results without reading provider payloads', () => {
    const state = createProviderState({
      protocol: 'fixture-protocol',
      replay: { nested: { value: 'opaque-original' } },
    })

    assert.throws(
      () => visibleProviderReasoning({
        providerState: state,
        resolveAdapter: () => ({ protocol: 'other-protocol' }),
      }),
      /must match providerState\.protocol/,
    )
    assert.throws(
      () => describeProviderBindings({
        entries: [],
        providerState: state,
        resolveAdapter: () => ({
          protocol: 'fixture-protocol',
          retention: { describeBindings: () => ({ not: 'an array' }) },
        }),
      }),
      /must return an array/,
    )
    assert.throws(
      () => visibleProviderReasoning({
        providerState: state,
        resolveAdapter: () => ({
          protocol: 'fixture-protocol',
          projections: { visibleReasoning: () => ({ hidden: true }) },
        }),
      }),
      /must return a string or undefined/,
    )
    for (const invalidBinding of [
      { start: -1, end: 1, atomic: true, requiresPrefix: true },
      { start: 0, end: 2, atomic: true, requiresPrefix: true },
      { start: 0, end: 1, atomic: 'yes', requiresPrefix: true },
      { start: 0, end: 1, atomic: true, requiresPrefix: true, payload: 'opaque' },
    ]) {
      assert.throws(
        () => describeProviderBindings({
          entries: [{ role: 'assistant', content: 'answer' }],
          providerState: state,
          messageIndex: 0,
          resolveAdapter: () => ({
            protocol: 'fixture-protocol',
            retention: { describeBindings: () => [invalidBinding] },
          }),
        }),
        /adapter\.retention\.describeBindings result\[0\]/,
      )
    }
    assert.throws(
      () => describeProviderBindings({
        entries: [{ role: 'assistant', content: 'answer' }],
        providerState: state,
        messageIndex: 1,
        resolveAdapter: () => ({
          protocol: 'fixture-protocol',
          retention: { describeBindings: () => [] },
        }),
      }),
      /messageIndex must identify an entry/,
    )
    assert.equal(state.replay.nested.value, 'opaque-original')
  })
})
