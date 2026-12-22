import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { resolveProtocolAdapter } from '../index.js'
import {
  createMainProtocolTarget,
  deriveSidecarProtocolTarget,
} from '../target.js'
import {
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  DEFAULT_ANTHROPIC_VERSION,
  createAnthropicHeaders,
  normalizeAnthropicBeta,
  normalizeAnthropicProtocolOptions,
  normalizeAnthropicThinking,
} from './config.js'

const PROTOCOL = 'anthropic-messages'
const adapter = resolveProtocolAdapter(PROTOCOL)

describe('Anthropic protocol option normalization', () => {
  it('uses the current stable version and keeps absent beta/thinking omitted', () => {
    assert.equal(DEFAULT_ANTHROPIC_VERSION, '2026-10-21')
    assert.equal(DEFAULT_ANTHROPIC_MAX_TOKENS, 4096)
    assert.deepEqual(normalizeAnthropicProtocolOptions(), {
      version: '2026-10-21',
    })
  })

  it('trims and de-duplicates beta names in first-occurrence order', () => {
    assert.deepEqual(
      normalizeAnthropicBeta([' beta-a ', 'beta-b', 'beta-a', ' beta-b ']),
      ['beta-a', 'beta-b'],
    )
    assert.deepEqual(normalizeAnthropicBeta(' beta-a '), ['beta-a'])
  })

  it('accepts semantically equal generic and convenience aliases', () => {
    const target = createMainProtocolTarget({
      protocol: PROTOCOL,
      protocolOptions: {
        version: ' 2026-10-21 ',
        beta: ' feature-a ',
        thinking: { type: 'enabled', budget_tokens: 2048, display: 'summarized' },
      },
      anthropicVersion: '2026-10-21',
      anthropicBeta: ['feature-a', ' feature-a '],
      anthropicThinking: {
        display: 'summarized',
        budget_tokens: 2048,
        type: 'enabled',
      },
    }, adapter)

    assert.deepEqual(target, {
      protocol: PROTOCOL,
      protocolOptions: {
        version: '2026-10-21',
        beta: ['feature-a'],
        thinking: { type: 'enabled', budget_tokens: 2048, display: 'summarized' },
      },
    })
    assert.equal(Object.isFrozen(target), true)
    assert.equal(Object.isFrozen(target.protocolOptions), true)
    assert.equal(Object.isFrozen(target.protocolOptions.beta), true)
    assert.equal(Object.isFrozen(target.protocolOptions.thinking), true)
  })

  it('rejects conflicting generic and convenience values during target construction', () => {
    assert.throws(
      () => createMainProtocolTarget({
        protocol: PROTOCOL,
        protocolOptions: { version: '2026-10-21' },
        anthropicVersion: '2027-01-01',
      }, adapter),
      /protocolOptions\.version conflicts with anthropicVersion/,
    )
    assert.throws(
      () => createMainProtocolTarget({
        protocol: PROTOCOL,
        protocolOptions: { beta: ['feature-a'] },
        anthropicBeta: ['feature-b'],
      }, adapter),
      /protocolOptions\.beta conflicts with anthropicBeta/,
    )
    assert.throws(
      () => createMainProtocolTarget({
        protocol: PROTOCOL,
        protocolOptions: { thinking: { type: 'adaptive' } },
        anthropicThinking: { type: 'disabled' },
      }, adapter),
      /protocolOptions\.thinking conflicts with anthropicThinking/,
    )
  })

  it('defensively copies caller options before freezing the target', () => {
    const beta = ['feature-a']
    const thinking = { type: 'adaptive', display: 'omitted' }
    const target = createMainProtocolTarget({
      protocol: PROTOCOL,
      anthropicBeta: beta,
      anthropicThinking: thinking,
    }, adapter)

    beta.push('caller-mutation')
    thinking.type = 'disabled'
    assert.deepEqual(target.protocolOptions, {
      version: '2026-10-21',
      beta: ['feature-a'],
      thinking: { type: 'adaptive', display: 'omitted' },
    })
    assert.throws(() => target.protocolOptions.beta.push('mutation'), TypeError)
  })
})

describe('Anthropic thinking tagged unions', () => {
  it('accepts all four supported modes with their allowed fields', () => {
    assert.deepEqual(normalizeAnthropicThinking({ type: 'adaptive' }), {
      type: 'adaptive',
    })
    assert.deepEqual(
      normalizeAnthropicThinking({ type: 'adaptive', display: 'summarized' }),
      { type: 'adaptive', display: 'summarized' },
    )
    assert.deepEqual(
      normalizeAnthropicThinking(
        { type: 'enabled', budget_tokens: 4096, display: 'omitted' },
        { maxTokens: 8192 },
      ),
      { type: 'enabled', budget_tokens: 4096, display: 'omitted' },
    )
    assert.deepEqual(normalizeAnthropicThinking({ type: 'between_tools' }), {
      type: 'between_tools',
    })
    assert.deepEqual(normalizeAnthropicThinking({ type: 'disabled' }), {
      type: 'disabled',
    })
  })

  it('enforces enabled budget boundaries against effective max_tokens', () => {
    assert.deepEqual(
      normalizeAnthropicThinking(
        { type: 'enabled', budget_tokens: 1024 },
        { maxTokens: 1025 },
      ),
      { type: 'enabled', budget_tokens: 1024 },
    )

    for (const [thinking, maxTokens] of [
      [{ type: 'enabled', budget_tokens: 1023 }, 4096],
      [{ type: 'enabled', budget_tokens: 4096 }, 4096],
      [{ type: 'enabled', budget_tokens: 4097 }, 4096],
      [{ type: 'enabled', budget_tokens: 1024.5 }, 4096],
      [{ type: 'enabled' }, 4096],
    ]) {
      assert.throws(
        () => normalizeAnthropicThinking(thinking, { maxTokens }),
        /budget_tokens/,
      )
    }
  })

  it('rejects invalid type/display combinations and mode-specific extra fields', () => {
    const invalid = [
      { type: 'unknown' },
      { type: 'adaptive', display: 'full' },
      { type: 'adaptive', budget_tokens: 1024 },
      { type: 'between_tools', display: 'summarized' },
      { type: 'between_tools', budget_tokens: 1024 },
      { type: 'disabled', display: 'omitted' },
      { type: 'disabled', budget_tokens: 1024 },
      { type: 'enabled', budget_tokens: 2048, unexpected: true },
    ]
    for (const thinking of invalid) {
      assert.throws(() => normalizeAnthropicThinking(thinking), TypeError)
    }
  })
})

describe('Anthropic sidecar derivation', () => {
  it('inherits version/beta but strips main thinking and unrelated options', () => {
    const parent = createMainProtocolTarget({
      protocol: PROTOCOL,
      protocolOptions: {
        version: '2026-10-21',
        beta: ['feature-a'],
        thinking: { type: 'adaptive' },
        mainOnly: true,
      },
    }, adapter)

    const sidecar = deriveSidecarProtocolTarget(parent, {}, adapter)
    assert.deepEqual(sidecar.protocolOptions, {
      version: '2026-10-21',
      beta: ['feature-a'],
    })
  })

  it('uses independently configured sidecar thinking while retaining inherited version/beta', () => {
    const parent = createMainProtocolTarget({
      protocol: PROTOCOL,
      anthropicVersion: '2026-10-21',
      anthropicBeta: ['feature-a'],
      anthropicThinking: { type: 'adaptive' },
    }, adapter)

    const sidecar = deriveSidecarProtocolTarget(parent, {
      anthropicThinking: { type: 'disabled' },
    }, adapter)
    assert.deepEqual(sidecar.protocolOptions, {
      version: '2026-10-21',
      beta: ['feature-a'],
      thinking: { type: 'disabled' },
    })
  })
})

describe('Anthropic request headers', () => {
  it('builds JSON, API-key, version, and optional beta headers', () => {
    const headers = createAnthropicHeaders({
      apiKey: 'header-secret',
      protocolOptions: {
        version: '2026-10-21',
        beta: ['feature-a', 'feature-b'],
      },
    })

    assert.deepEqual(headers, {
      'Content-Type': 'application/json',
      'x-api-key': 'header-secret',
      'anthropic-version': '2026-10-21',
      'anthropic-beta': 'feature-a,feature-b',
    })
    assert.equal('Authorization' in headers, false)
  })

  it('omits the beta header when no beta option is configured', () => {
    assert.deepEqual(createAnthropicHeaders({ apiKey: 'header-secret' }), {
      'Content-Type': 'application/json',
      'x-api-key': 'header-secret',
      'anthropic-version': '2026-10-21',
    })
  })
})

describe('Anthropic configuration diagnostics', () => {
  it('never includes API keys or raw option content in validation errors or targets', () => {
    const secret = 'config-secret-sentinel'
    let caught
    try {
      createMainProtocolTarget({
        protocol: PROTOCOL,
        protocolOptions: {
          thinking: {
            type: 'adaptive',
            apiKey: secret,
          },
        },
      }, adapter)
    } catch (error) {
      caught = error
    }

    assert.equal(caught instanceof TypeError, true)
    assert.doesNotMatch(caught.message, new RegExp(secret))
    assert.equal('apiKey' in caught, false)
    assert.equal('options' in caught, false)

    const target = createMainProtocolTarget({
      protocol: PROTOCOL,
      protocolOptions: { version: '2026-10-21' },
    }, adapter)
    assert.deepEqual(Object.keys(target), ['protocol', 'protocolOptions'])
    assert.equal(JSON.stringify(target).includes(secret), false)

    assert.throws(
      () => createAnthropicHeaders({
        apiKey: '',
        protocolOptions: { diagnosticProbe: secret },
      }),
      error => {
        assert.doesNotMatch(error.message, new RegExp(secret))
        assert.equal('protocolOptions' in error, false)
        return true
      },
    )
  })
})
