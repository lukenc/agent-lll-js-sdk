import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  createMainProtocolTarget,
  deriveMcpSamplingProtocolTarget,
  deriveSidecarProtocolTarget,
  deriveSubagentProtocolTarget,
} from './target.js'

function adapterFixture(protocol, calls = []) {
  return Object.freeze({
    protocol,
    normalizeProtocolOptions({ protocolOptions }) {
      calls.push({ method: 'normalize', protocolOptions: structuredClone(protocolOptions) })
      return {
        normalizedBy: protocol,
        nested: protocolOptions.nested ?? {},
        list: protocolOptions.list ?? [],
      }
    },
    deriveProtocolOptions({ parentOptions, overrides, purpose }) {
      calls.push({
        method: 'derive',
        parentOptions: parentOptions === undefined ? undefined : structuredClone(parentOptions),
        overrides: overrides === undefined ? undefined : structuredClone(overrides),
        purpose,
      })
      return {
        ...(parentOptions ?? {}),
        ...(overrides ?? {}),
        purpose,
      }
    },
  })
}

// Validates: Requirements 20.3, 20.8, 20.11, 20.12
describe('main ProtocolTarget construction', () => {
  it('lets only the selected adapter interpret options and returns a defensive deep-frozen target', () => {
    const calls = []
    const adapter = adapterFixture('openai-chat-completions', calls)
    const options = {
      protocol: 'openai-chat-completions',
      protocolOptions: {
        nested: { mode: 'strict' },
        list: ['one', { value: 2 }],
      },
    }

    const target = createMainProtocolTarget(options, adapter)

    options.protocolOptions.nested.mode = 'mutated'
    options.protocolOptions.list[1].value = 9
    assert.deepEqual(target, {
      protocol: 'openai-chat-completions',
      protocolOptions: {
        normalizedBy: 'openai-chat-completions',
        nested: { mode: 'strict' },
        list: ['one', { value: 2 }],
      },
    })
    assert.deepEqual(calls, [{
      method: 'normalize',
      protocolOptions: {
        nested: { mode: 'strict' },
        list: ['one', { value: 2 }],
      },
    }])
    assert.equal(Object.isFrozen(target), true)
    assert.equal(Object.isFrozen(target.protocolOptions), true)
    assert.equal(Object.isFrozen(target.protocolOptions.nested), true)
    assert.equal(Object.isFrozen(target.protocolOptions.list), true)
    assert.equal(Object.isFrozen(target.protocolOptions.list[1]), true)
    assert.throws(() => { target.protocolOptions.nested.mode = 'changed' }, TypeError)
    assert.deepEqual(Object.keys(target), ['protocol', 'protocolOptions'])
  })

  it('does not expose endpoint, credential, or model fields in a target', () => {
    const adapter = Object.freeze({
      protocol: 'openai-chat-completions',
      normalizeProtocolOptions({ protocolOptions }) {
        return { retained: protocolOptions.retained }
      },
    })
    const target = createMainProtocolTarget({
      protocolOptions: {
        retained: 'safe',
        url: 'https://example.test',
        apiKey: 'secret',
        model: 'model-a',
      },
    }, adapter)

    assert.deepEqual(target, {
      protocol: 'openai-chat-completions',
      protocolOptions: { retained: 'safe' },
    })
    assert.equal(JSON.stringify(target).includes('secret'), false)

    for (const field of ['url', 'apiKey', 'model']) {
      assert.throws(
        () => createMainProtocolTarget({ [field]: 'forbidden' }, adapter),
        new RegExp(`unsupported field \\"${field}\\"`),
      )
    }

    const unsafeAdapter = Object.freeze({
      protocol: 'openai-chat-completions',
      normalizeProtocolOptions() {
        return { nested: { apiKey: 'secret' } }
      },
    })
    assert.throws(
      () => createMainProtocolTarget({}, unsafeAdapter),
      /forbidden endpoint field "apiKey"/,
    )
  })

  it('requires plain option objects and a matching adapter-owned normalizer', () => {
    const adapter = adapterFixture('openai-chat-completions')
    assert.throws(() => createMainProtocolTarget([], adapter), /must be a plain object/)
    assert.throws(
      () => createMainProtocolTarget({ protocolOptions: null }, adapter),
      /protocolOptions must be a plain object/,
    )
    assert.throws(
      () => createMainProtocolTarget({ protocol: 'anthropic-messages' }, adapter),
      /does not match target protocol/,
    )
    assert.throws(
      () => createMainProtocolTarget({}, { protocol: 'openai-chat-completions' }),
      /normalizeProtocolOptions must be a function/,
    )
  })
})

// Validates: Requirements 1.12, 1.13, 1.14, 12.10, 20.13
describe('ProtocolTarget derivation entry points', () => {
  it('derives sidecar, subagent, and MCP sampling options through the selected adapter', () => {
    const calls = []
    const adapter = adapterFixture('anthropic-messages', calls)
    const parent = createMainProtocolTarget({
      protocol: 'anthropic-messages',
      protocolOptions: { nested: { version: 'v-next' }, list: ['beta-a'] },
    }, adapter)
    calls.length = 0

    const sidecar = deriveSidecarProtocolTarget(parent, {}, adapter)
    const subagent = deriveSubagentProtocolTarget(
      parent,
      { protocolOptions: { subagentOnly: true } },
      adapter,
    )
    const sampling = deriveMcpSamplingProtocolTarget(
      parent,
      { protocolOptions: { samplingOnly: true } },
      adapter,
    )

    assert.equal(sidecar.protocol, 'anthropic-messages')
    assert.equal(sidecar.protocolOptions.purpose, 'sidecar')
    assert.equal(subagent.protocolOptions.purpose, 'subagent')
    assert.equal(subagent.protocolOptions.subagentOnly, true)
    assert.equal(sampling.protocolOptions.purpose, 'mcp-sampling')
    assert.equal(sampling.protocolOptions.samplingOnly, true)
    assert.deepEqual(calls.map(call => call.purpose), [
      'sidecar',
      'subagent',
      'mcp-sampling',
    ])
    assert.equal(calls[0].overrides, undefined)
    assert.deepEqual(calls[0].parentOptions, parent.protocolOptions)
    assert.equal(Object.isFrozen(sidecar.protocolOptions.nested), true)
    assert.equal(Object.isFrozen(subagent), true)
    assert.equal(Object.isFrozen(sampling), true)
  })

  it('does not carry parent options across an explicit protocol switch', () => {
    const parentAdapter = adapterFixture('openai-chat-completions')
    const parent = createMainProtocolTarget({
      protocolOptions: { nested: { chatOnly: true } },
    }, parentAdapter)
    const calls = []
    const selectedAdapter = adapterFixture('anthropic-messages', calls)

    const target = deriveSubagentProtocolTarget(parent, {
      protocol: 'anthropic-messages',
      protocolOptions: { selectedOnly: true },
    }, selectedAdapter)

    assert.equal(target.protocol, 'anthropic-messages')
    assert.equal(target.protocolOptions.selectedOnly, true)
    assert.equal(Object.hasOwn(target.protocolOptions, 'nested'), false)
    assert.equal(calls[0].parentOptions, undefined)
  })

  it('validates derivation overrides before invoking adapter logic', () => {
    const adapter = adapterFixture('openai-chat-completions')
    const parent = createMainProtocolTarget({}, adapter)

    assert.throws(
      () => deriveSidecarProtocolTarget(parent, [], adapter),
      /must be a plain object/,
    )
    assert.throws(
      () => deriveMcpSamplingProtocolTarget(parent, { protocolOptions: null }, adapter),
      /protocolOptions must be a plain object/,
    )
    assert.throws(
      () => deriveSubagentProtocolTarget(
        parent,
        { protocol: 'anthropic-messages' },
        adapter,
      ),
      /does not match target protocol/,
    )
  })
})
