import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { Agent } from './agent.js'
import { ContextManager } from './context-manager.js'
import { projectHistoryImages, normalizeImageLimits } from './content/projection.js'
import { createProviderState } from './model-io/provider-state.js'
import { SlidingWindowMemory, SummarizingMemory } from './memory.js'
import { TokenBudgetPolicy } from './memory-policy.js'
import { LlmProtocolAdaptationError } from './protocols/errors.js'
import { resolveProtocolAdapter } from './protocols/index.js'

const FIXTURE_PROTOCOL = 'retention-integration-fixture'

function fixtureState(binding) {
  return createProviderState({
    protocol: FIXTURE_PROTOCOL,
    replay: { binding, secret: 'must-not-leak' },
  })
}

function fixtureResolver(calls = []) {
  return protocol => {
    calls.push(protocol)
    assert.equal(protocol, FIXTURE_PROTOCOL)
    return {
      protocol,
      retention: {
        describeBindings({ providerState, messageIndex }) {
          return [{
            ...providerState.replay.binding,
            start: providerState.replay.binding.start ?? messageIndex,
          }]
        },
      },
    }
  }
}

function anthropicThinkingState() {
  return createProviderState({
    protocol: 'anthropic-messages',
    replay: {
      kind: 'anthropic-content-blocks',
      payload: {
        blocks: [{ type: 'thinking', thinking: '', signature: 'opaque-signature' }],
        integrity: { prefixDigest: 'a'.repeat(64) },
      },
    },
  })
}

function pngUrl(width, height) {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return `data:image/png;base64,${bytes.toString('base64')}`
}

const imagePart = url => ({ type: 'image_url', image_url: { url } })
const imageMessage = (text, url) => ({
  role: 'user',
  content: [{ type: 'text', text }, imagePart(url)],
})

function toolDefinition(name, properties = {}) {
  return {
    name,
    description: `${name} description`,
    parameters: { type: 'object', properties },
  }
}

function anthropicJsonResponse(body, requestId = 'req_retention_reset') {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'request-id': requestId,
    },
  })
}

// Validates: Requirements 7.5, 8.10, 8.12, 8.13, 8.15, 9.8, 9.9, 16.8, 18.22
describe('provider-aware history reduction integration', () => {
  it('uses binding-safe cuts in first-round ContextManager and later-round TokenBudgetPolicy assembly', async () => {
    const memory = new SlidingWindowMemory(20)
    const agent = new Agent({
      provider: 'openai',
      apiKey: 'test-key',
      model: 'gpt-4o',
      systemPrompt: 'system',
      memory,
      tokenBudget: {
        totalTokens: 1,
        systemPromptRatio: 0,
        knowledgeRatio: 0,
        historyRatio: 1,
        toolsRatio: 0,
      },
      context: {
        contextWindow: 2,
        maxOutputTokens: 1,
        compaction: false,
      },
    })
    memory.addAll([
      { role: 'user', content: 'old '.repeat(100) },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
        provider_state: anthropicThinkingState(),
      },
      { role: 'tool', tool_call_id: 'c1', content: 'bound result' },
      { role: 'user', content: 'latest and oversized' },
    ])

    const firstRound = await agent._runPipeline('latest and oversized')
    const laterRound = await agent._buildSimpleBody([])
    for (const body of [firstRound.body, laterRound.body]) {
      const nonSystem = body.messages.filter(message => message.role !== 'system')
      assert.deepEqual(nonSystem, [{ role: 'user', content: 'latest and oversized' }])
      assert.equal(body.messages.some(message => message.role === 'tool'), false)
      assert.equal(body.messages.some(message => message.provider_state), false)
    }
  })

  it('removes a bound tool turn whole while preserving the oversized latest-message floor', () => {
    const calls = []
    const resolveAdapter = protocol => {
      calls.push(protocol)
      return resolveProtocolAdapter(protocol)
    }
    const state = anthropicThinkingState()
    const latest = { role: 'user', content: 'latest '.repeat(100) }
    const history = [
      { role: 'user', content: 'x'.repeat(400) },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
        provider_state: state,
      },
      { role: 'tool', tool_call_id: 'c1', content: 'bound result' },
      latest,
    ]

    const assembled = new ContextManager({ resolveAdapter }).assemblePrompt({
      history,
      tokenBudget: {
        totalTokens: 1,
        systemPromptRatio: 0,
        knowledgeRatio: 0,
        historyRatio: 1,
        toolsRatio: 0,
      },
    })
    assert.deepEqual(assembled.messages, [latest])

    const retained = new TokenBudgetPolicy(1, { resolveAdapter }).apply(history)
    assert.deepEqual(retained, [latest])
    assert.equal(retained.some(message => message.role === 'tool'), false)
    assert.equal(retained.some(message => message.provider_state), false)
    assert.ok(calls.length >= 2, 'both reduction paths must resolve the owning adapter')
  })

  it('reports a pre-dispatch conflict when no token cut can satisfy replay integrity and the message floor', () => {
    const state = anthropicThinkingState()
    const history = [
      { role: 'user', content: 'prefix' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
        provider_state: state,
      },
      { role: 'tool', tool_call_id: 'c1', content: 'result' },
    ]

    assert.throws(
      () => new TokenBudgetPolicy(1, { resolveAdapter: resolveProtocolAdapter }).apply(history),
      error => {
        assert.equal(error instanceof LlmProtocolAdaptationError, true)
        assert.equal(error.code, 'provider_retention_conflict')
        assert.equal(error.protocol, 'anthropic-messages')
        assert.equal(error.message.includes('must-not-leak'), false)
        return true
      },
    )
  })

  it('fails Agent request assembly before HTTP when the bound tool turn is the message floor', async () => {
    const originalFetch = globalThis.fetch
    let fetchCalls = 0
    globalThis.fetch = async () => {
      fetchCalls++
      throw new Error('HTTP must not be reached')
    }

    try {
      const state = anthropicThinkingState()
      const memory = new SlidingWindowMemory(20)
      memory.addAll([
        { role: 'user', content: 'prefix' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'c1',
            type: 'function',
            function: { name: 'f', arguments: '{}' },
          }],
          provider_state: state,
        },
        { role: 'tool', tool_call_id: 'c1', content: 'result' },
      ])
      const agent = new Agent({
        provider: 'openai',
        apiKey: 'test-key',
        model: 'gpt-4o',
        memory,
        context: {
          contextWindow: 2,
          maxOutputTokens: 1,
          compaction: false,
        },
      })

      await assert.rejects(
        () => agent._buildSimpleBody([]),
        error => error instanceof LlmProtocolAdaptationError
          && error.code === 'provider_retention_conflict',
      )
      assert.equal(fetchCalls, 0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('uses a provider-aware fallback cut when count-triggered summarization fails', async () => {
    const state = fixtureState({ start: 1, end: 3, atomic: true, requiresPrefix: true })
    const memory = new SummarizingMemory({
      threshold: 2,
      keepRecent: 1,
      resolveAdapter: fixtureResolver(),
      summarizer: async () => { throw new Error('summary unavailable') },
    })
    memory.addAll([
      { role: 'user', content: 'old prefix' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
        provider_state: state,
      },
      { role: 'tool', tool_call_id: 'c1', content: 'bound result' },
      { role: 'user', content: 'latest' },
    ])

    const history = await memory.getHistory()
    assert.deepEqual(history, [{ role: 'user', content: 'latest' }])
    assert.equal(history.some(message => message.role === 'tool'), false)
  })

  it('compacts a provider-bound prefix by token pressure and reuses a signed anchor across tool reordering', async () => {
    const memory = new SummarizingMemory({
      keepRecent: 1,
      resolveAdapter: resolveProtocolAdapter,
      summarizer: async () => 'provider-safe compact summary',
    })
    memory.addAll([
      { role: 'user', content: 'old '.repeat(200) },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
        provider_state: anthropicThinkingState(),
      },
      { role: 'tool', tool_call_id: 'c1', content: 'bound result' },
      { role: 'user', content: 'latest' },
    ])

    const alpha = toolDefinition('alpha')
    const beta = toolDefinition('beta')
    const manager = new ContextManager({ resolveAdapter: resolveProtocolAdapter })
    const before = manager.assemblePrompt({
      systemPrompt: 'system',
      history: await memory.getHistory(),
      filteredTools: [alpha, beta],
    })
    const anchor = {
      fingerprint: before.headerFingerprint,
      totalTokens: before.totalTokens + 1000,
      estimatedAtAnchor: before.estimatedTokens,
      historyTokens: before.historyTokens,
    }

    assert.equal(await memory.compactForPressure({ retainTokens: 1 }), true)
    assert.equal(memory.lastCompactError, null)
    const compactedHistory = await memory.getHistory()
    assert.equal(compactedHistory.some(message => message.provider_state), false)
    assert.equal(compactedHistory.some(message => message.role === 'tool'), false)
    assert.deepEqual(
      compactedHistory.filter(message => message.role !== 'system'),
      [{ role: 'user', content: 'latest' }],
    )
    assert.ok(compactedHistory.some(message => message._isSummary === true))

    const reordered = manager.assemblePrompt({
      systemPrompt: 'system',
      history: compactedHistory,
      filteredTools: [beta, alpha],
      anchor,
    })
    assert.equal(reordered.headerFingerprint, before.headerFingerprint)
    assert.equal(reordered.tokenConfidence, 'usage')
    assert.equal(
      reordered.totalTokens,
      anchor.totalTokens + (reordered.historyTokens - anchor.historyTokens),
    )
    assert.ok(reordered.totalTokens < anchor.totalTokens, 'summary shrink must produce a negative delta')

    const schemaChanged = manager.assemblePrompt({
      systemPrompt: 'system',
      history: compactedHistory,
      filteredTools: [
        beta,
        toolDefinition('alpha', { query: { type: 'string' } }),
      ],
      anchor,
    })
    assert.notEqual(schemaChanged.headerFingerprint, before.headerFingerprint)
    assert.equal(schemaChanged.tokenConfidence, 'estimated')
  })

  it('falls back to provider-aware token trimming when a pressure summary is not strictly smaller', async () => {
    const memory = new SummarizingMemory({
      keepRecent: 1,
      summarizer: async () => 's'.repeat(5000),
    })
    const agent = new Agent({
      provider: 'openai',
      apiKey: 'test-key',
      model: 'gpt-4o',
      systemPrompt: 'system',
      memory,
      context: {
        contextWindow: 100,
        maxOutputTokens: 20,
        compaction: { thresholdTokens: 50, retainTokens: 10, maxRetries: 0 },
      },
    })
    memory.addAll([
      { role: 'user', content: 'x'.repeat(400) },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
        provider_state: anthropicThinkingState(),
      },
      { role: 'tool', tool_call_id: 'c1', content: 'bound result' },
      { role: 'user', content: 'latest' },
    ])

    const { body } = await agent._buildSimpleBody([])
    assert.match(memory.lastCompactError?.message ?? '', /not smaller/)
    assert.deepEqual(body.messages.map(message => message.content), ['system', 'latest'])
    assert.equal(body.messages.some(message => message.role === 'tool'), false)
    assert.equal(body.messages.some(message => message.provider_state), false)
  })

  it('records cache-inclusive Anthropic usage once and clears anchors plus provider state on reset', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => anthropicJsonResponse({
      id: 'msg_retention_reset',
      type: 'message',
      role: 'assistant',
      model: 'claude-retention-result',
      content: [
        { type: 'thinking', thinking: '', signature: 'opaque-reset-signature' },
        { type: 'text', text: 'done' },
      ],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 4000,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 500,
        output_tokens: 100,
      },
    })

    try {
      const memory = new SlidingWindowMemory(20)
      const agent = new Agent({
        provider: 'anthropic',
        protocol: 'anthropic-messages',
        apiKey: 'test-key',
        model: 'claude-retention',
        systemPrompt: 'system',
        memory,
        context: { compaction: false },
      })

      assert.equal(await agent.chat('remember this'), 'done')
      assert.equal(agent.getTokenAnchor().totalTokens, 5600)
      assert.notEqual(agent.getTokenAnchor().totalTokens, 6100)
      const beforeReset = await memory.getHistory()
      assert.ok(beforeReset.some(message => message.provider_state))

      assert.equal(agent.reset(), undefined)
      assert.equal(agent.getTokenAnchor(), null)
      assert.equal(agent._lastAssembly, null)
      assert.deepEqual(await memory.getHistory(), [])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('rejects image offload that would rewrite a bound replay prefix', () => {
    const oldImage = pngUrl(10, 10)
    const currentImage = pngUrl(20, 20)
    const state = fixtureState({ start: 1, end: 2, atomic: true, requiresPrefix: true })
    const messages = [
      imageMessage('old', oldImage),
      { role: 'assistant', content: 'seen', provider_state: state },
      imageMessage('current', currentImage),
    ]
    const snapshot = structuredClone(messages)

    assert.throws(
      () => projectHistoryImages(messages, {
        vision: true,
        imageLimits: normalizeImageLimits({ maxImages: 1, countQuantum: 1 }),
        resolveAdapter: fixtureResolver(),
      }),
      error => error instanceof LlmProtocolAdaptationError
        && error.code === 'provider_retention_conflict',
    )
    assert.deepEqual(messages, snapshot, 'projection conflict must not mutate history')
  })

  it('allows image offload outside a bound range and preserves no-image same-reference fast paths', () => {
    const oldImage = pngUrl(10, 10)
    const currentImage = pngUrl(20, 20)
    const state = fixtureState({ start: 0, end: 1, atomic: true, requiresPrefix: true })
    const messages = [
      { role: 'assistant', content: 'bound answer', provider_state: state },
      imageMessage('old but unbound', oldImage),
      { role: 'assistant', content: 'seen' },
      imageMessage('current', currentImage),
    ]
    const projected = projectHistoryImages(messages, {
      vision: true,
      imageLimits: normalizeImageLimits({ maxImages: 1, countQuantum: 1 }),
      resolveAdapter: fixtureResolver(),
    })
    assert.match(projected[1].content, /image omitted to fit request image limits/)
    assert.equal(projected[3], messages[3])

    const noImages = [{ role: 'assistant', content: 'text', provider_state: state }]
    const neverResolve = () => { throw new Error('no-image path must not resolve adapters') }
    assert.equal(projectHistoryImages(noImages, { vision: true, resolveAdapter: neverResolve }), noImages)
  })

  it('preserves OpenAI/no-state cut results without resolving adapters', () => {
    let resolverCalls = 0
    const neverResolve = () => {
      resolverCalls++
      throw new Error('no-state path must not resolve adapters')
    }
    const history = [
      { role: 'user', content: 'old '.repeat(100) },
      { role: 'assistant', content: 'middle' },
      { role: 'user', content: 'latest' },
    ]

    const contextResult = new ContextManager({ resolveAdapter: neverResolve }).assemblePrompt({
      history,
      tokenBudget: {
        totalTokens: 20,
        systemPromptRatio: 0,
        knowledgeRatio: 0,
        historyRatio: 1,
        toolsRatio: 0,
      },
    })
    const tokenResult = new TokenBudgetPolicy(20, { resolveAdapter: neverResolve }).apply(history)

    assert.deepEqual(contextResult.messages, [
      { role: 'user', content: 'latest' },
    ])
    assert.deepEqual(tokenResult, [
      { role: 'assistant', content: 'middle' },
      { role: 'user', content: 'latest' },
    ])
    assert.equal(resolverCalls, 0)
  })
})
