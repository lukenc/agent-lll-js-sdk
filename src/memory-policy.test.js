import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  adjustCutPointForRetentionBindings,
  adjustCutPointForToolPairs,
  collectProviderRetentionBindings,
  sliceWithRetentionBindings,
  sliceWithoutOrphanTools,
  projectSummaryForWire,
  SlidingWindowPolicy,
  TokenBudgetPolicy,
  SummaryPolicy,
  estimateMessageTokens,
} from './memory-policy.js'
import { createProviderState } from './model-io/provider-state.js'
import { LlmProtocolAdaptationError } from './protocols/errors.js'

function toolGroup() {
  return [
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'c1', name: 'f', content: 'result' },
  ]
}

const FIXTURE_PROTOCOL = 'retention-fixture'
const RETENTION_SECRET = 'opaque-provider-retention-secret'

function boundState(binding) {
  return createProviderState({
    protocol: FIXTURE_PROTOCOL,
    replay: { binding, secret: RETENTION_SECRET },
  })
}

function retentionResolver(calls = []) {
  return protocol => {
    calls.push(['resolve', protocol])
    assert.equal(protocol, FIXTURE_PROTOCOL)
    return {
      protocol,
      retention: {
        describeBindings({ providerState, messageIndex }) {
          calls.push(['describe', messageIndex])
          return [{
            ...providerState.replay.binding,
            start: providerState.replay.binding.start ?? messageIndex,
          }]
        },
      },
    }
  }
}

describe('memory-policy helpers', () => {
  it('pulls assistant(tool_calls) back when a slice would start at tool', () => {
    const messages = [{ role: 'user', content: 'u' }, ...toolGroup()]
    assert.equal(adjustCutPointForToolPairs(messages, 2), 1)
    assert.deepEqual(sliceWithoutOrphanTools(messages, 2).map(m => m.role), ['assistant', 'tool'])
  })

  it('strips malformed leading orphan tool messages', () => {
    const messages = [
      { role: 'user', content: 'u' },
      { role: 'tool', tool_call_id: 'ghost', content: 'r' },
      { role: 'assistant', content: 'ok' },
    ]
    assert.deepEqual(sliceWithoutOrphanTools(messages, 1).map(m => m.role), ['assistant'])
  })

  it('merges summary system messages for wire projection and strips _isSummary', () => {
    const out = projectSummaryForWire([
      { role: 'system', content: 'SP' },
      { role: 'system', content: '[Previous conversation summary]: S', _isSummary: true },
      { role: 'user', content: 'u' },
    ])
    assert.equal(out.filter(m => m.role === 'system').length, 1)
    assert.ok(out[0].content.includes('SP'))
    assert.ok(out[0].content.includes('S'))
    assert.ok(out.every(m => m._isSummary === undefined))
  })

  it('SlidingWindowPolicy keeps recent non-system messages and preserves tool groups', () => {
    const policy = new SlidingWindowPolicy(1)
    const out = policy.apply([
      { role: 'system', content: 'SP' },
      { role: 'user', content: 'old' },
      ...toolGroup(),
    ])
    assert.deepEqual(out.map(m => m.role), ['system', 'assistant', 'tool'])
  })

  it('TokenBudgetPolicy keeps a valid suffix under tight budget', () => {
    const policy = new TokenBudgetPolicy(3)
    const out = policy.apply([
      { role: 'system', content: 'SP' },
      { role: 'user', content: 'x'.repeat(200) },
      ...toolGroup(),
      { role: 'user', content: 'hi' },
    ])
    assert.ok(out[0].role === 'system')
    assert.ok(out.slice(1).every((m, i, arr) => {
      if (m.role !== 'tool') return true
      return arr.slice(0, i).some(prev =>
        prev.role === 'assistant'
        && Array.isArray(prev.tool_calls)
        && prev.tool_calls.some(tc => tc.id === m.tool_call_id)
      )
    }))
  })

  it('SummaryPolicy plans old source ids and recent messages', () => {
    const policy = new SummaryPolicy({ threshold: 3, keepRecent: 2 })
    const events = [
      { id: 'e1', type: 'message', message: { role: 'user', content: 'u1' } },
      { id: 'e2', type: 'message', message: { role: 'assistant', content: 'a1' } },
      { id: 'e3', type: 'message', message: { role: 'user', content: 'u2' } },
      { id: 'e4', type: 'message', message: { role: 'assistant', content: 'a2' } },
    ]
    const plan = policy.plan(events, null)
    assert.deepEqual(plan.sourceEventIds, ['e1', 'e2'])
    assert.deepEqual(plan.keepMessages.map(m => m.content), ['u2', 'a2'])
    assert.ok(plan.text.includes('[user]: u1'))
    assert.ok(plan.text.includes('[assistant]: a1'))
  })

  it('estimateMessageTokens uses current chars-per-token heuristic', () => {
    // 计价现在含结构开销：
    // 5 字符 / 4 = 2，加 BLOCK_OVERHEAD 4 与 ROLE_OVERHEAD 4 = 10。
    // 旧版本只算 2 —— 漏掉的正是每条消息的 JSON 框架成本，会系统性低估。
    assert.equal(estimateMessageTokens({ role: 'user', content: '12345' }), 10)
    // 校准锚点：4 字符文本消息 = 9 tokens
    assert.equal(estimateMessageTokens({ role: 'user', content: 'abcd' }), 9)
  })
})

// Validates: Requirements 8.12, 8.13, 8.15, 20.7
describe('generic provider retention bindings', () => {
  it('routes opaque ProviderState through adapter hooks and removes an assistant/tool group whole', () => {
    const calls = []
    const state = boundState({ end: 3, atomic: true, requiresPrefix: true })
    const entries = [
      { role: 'user', content: 'prefix' },
      { ...toolGroup()[0], provider_state: state },
      toolGroup()[1],
      { role: 'user', content: 'safe suffix' },
    ]
    const resolveAdapter = retentionResolver(calls)

    const bindings = collectProviderRetentionBindings(entries, { resolveAdapter })
    assert.deepEqual(bindings, [{
      start: 1,
      end: 3,
      atomic: true,
      requiresPrefix: true,
      protocol: FIXTURE_PROTOCOL,
    }])
    assert.deepEqual(calls, [
      ['resolve', FIXTURE_PROTOCOL],
      ['describe', 1],
    ])

    // The original cut lands on the tool result. Tool pairing first pulls it
    // back to the assistant; the prefix binding then advances past the whole
    // assistant/tool turn instead of leaving an invalid replay suffix.
    const retained = sliceWithRetentionBindings(entries, 2, {
      resolveAdapter,
      withinBudget: suffix => suffix.length <= 1,
    })
    assert.deepEqual(retained, [{ role: 'user', content: 'safe suffix' }])
    assert.equal(JSON.stringify(bindings).includes(RETENTION_SECRET), false)
  })

  it('preserves the complete prefix when dropping the bound turn would violate the one-message floor', () => {
    const state = boundState({ end: 3, atomic: true, requiresPrefix: true })
    const entries = [
      { role: 'user', content: 'prefix' },
      { ...toolGroup()[0], provider_state: state },
      toolGroup()[1],
    ]

    assert.equal(adjustCutPointForRetentionBindings(entries, 2, {
      resolveAdapter: retentionResolver(),
      withinBudget: () => true,
    }), 0)
    assert.deepEqual(
      sliceWithRetentionBindings(entries, 2, {
        resolveAdapter: retentionResolver(),
        withinBudget: () => true,
      }).map(entry => entry.role),
      ['user', 'assistant', 'tool'],
    )
  })

  it('applies atomic ranges without a prefix requirement', () => {
    const state = boundState({
      start: 1,
      end: 3,
      atomic: true,
      requiresPrefix: false,
    })
    const entries = [
      { role: 'user', content: 'old prefix' },
      { role: 'assistant', content: 'bound start', provider_state: state },
      { role: 'user', content: 'bound continuation' },
      { role: 'user', content: 'unbound suffix' },
    ]

    assert.equal(adjustCutPointForRetentionBindings(entries, 2, {
      resolveAdapter: retentionResolver(),
      withinBudget: suffix => suffix.length <= 1,
    }), 3)
  })

  it('keeps the historical one-message over-budget floor after removing a bound prefix', () => {
    const state = boundState({ end: 2, atomic: true, requiresPrefix: true })
    const entries = [
      { role: 'user', content: 'prefix' },
      { role: 'assistant', content: 'bound', provider_state: state },
      { role: 'user', content: 'latest and oversized' },
    ]

    const retained = sliceWithRetentionBindings(entries, 1, {
      resolveAdapter: retentionResolver(),
      withinBudget: () => false,
    })
    assert.deepEqual(retained, [{ role: 'user', content: 'latest and oversized' }])
  })

  it('throws a sanitized pre-dispatch conflict when budget and integrity have no valid cut', () => {
    const state = boundState({ end: 3, atomic: true, requiresPrefix: true })
    const entries = [
      { role: 'user', content: 'prefix' },
      { ...toolGroup()[0], provider_state: state },
      toolGroup()[1],
    ]

    assert.throws(
      () => sliceWithRetentionBindings(entries, 2, {
        resolveAdapter: retentionResolver(),
        withinBudget: () => false,
      }),
      error => {
        assert.equal(error instanceof LlmProtocolAdaptationError, true)
        assert.equal(error.protocol, FIXTURE_PROTOCOL)
        assert.equal(error.code, 'provider_retention_conflict')
        assert.equal(error.contentType, 'provider-replay-retention')
        assert.match(error.message, /token budget.*provider replay prefix integrity/i)
        assert.equal(error.message.includes(RETENTION_SECRET), false)
        assert.equal(JSON.stringify(error).includes(RETENTION_SECRET), false)
        return true
      },
    )
  })

  it('preserves the OpenAI/no-ProviderState fast path without adapter or budget calls', () => {
    const entries = [{ role: 'user', content: 'prefix' }, ...toolGroup()]
    let resolverCalls = 0
    let budgetCalls = 0

    const retained = sliceWithRetentionBindings(entries, 2, {
      resolveAdapter() {
        resolverCalls++
        throw new Error('must not resolve without ProviderState')
      },
      withinBudget() {
        budgetCalls++
        throw new Error('must not add constraints without provider bindings')
      },
    })

    assert.deepEqual(retained.map(entry => entry.role), ['assistant', 'tool'])
    assert.equal(resolverCalls, 0)
    assert.equal(budgetCalls, 0)
  })
})
