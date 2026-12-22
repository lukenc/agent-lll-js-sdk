import { afterEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { Agent } from './agent.js'
import { imagePart } from './content/index.js'
import { IntentRecognizer } from './intent-recognizer.js'
import { SkillFilter } from './skills/filter.js'
import { TelemetryBus } from './telemetry.js'

const TARGET = Object.freeze({
  protocol: 'openai-chat-completions',
  protocolOptions: Object.freeze({ sidecar: true }),
})

function pngBytes(width = 64, height = 48) {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

const IMAGE = imagePart(pngBytes())
const BASE64 = IMAGE.image_url.url.split(',')[1]

function rootContext() {
  return {
    traceId: 'a'.repeat(32),
    parentSpanId: 'b'.repeat(16),
    operationName: 'agent.chat',
    bus: new TelemetryBus(),
  }
}

function assertTextOnlyRequest(request) {
  assert.equal(Object.hasOwn(request, 'messages'), false)
  assert.equal(Object.hasOwn(request, 'choices'), false)
  assert.equal(Object.hasOwn(request.generation, 'reasoningEffort'), false)
  assert.equal(request.input.some(entry => entry.kind === 'provider_replay'), false)
  for (const entry of request.input) {
    if (entry.kind === 'message') assert.equal(typeof entry.content, 'string')
  }
  assert.equal(JSON.stringify(request).includes(BASE64), false)
  assert.equal(JSON.stringify(request).includes('provider-replay-secret'), false)
}

describe('protocol-neutral text sidecars', () => {
  test('intent recognition uses its sidecar target and normalized result text', async () => {
    const recognizer = new IntentRecognizer({
      url: 'https://sidecar.example/v1/chat',
      apiKey: 'sidecar-key',
      model: 'simple-model',
      target: TARGET,
    })
    let invocation
    recognizer._invokeModel = async options => {
      invocation = options
      return {
        text: JSON.stringify({
          clarity: 'CLEAR',
          complexity: 'SIMPLE',
          recommendedStrategy: 'react',
          reasoning: 'context resolves the image follow-up',
          filteredToolNames: ['lookup'],
        }),
      }
    }

    const result = await recognizer.analyze(
      [{ type: 'text', text: 'continue' }, IMAGE],
      ['lookup'],
      {
        history: [{
          role: 'assistant',
          content: 'prior answer',
          provider_state: {
            protocol: 'openai-chat-completions',
            mode: 'full-history',
            replay: { kind: 'test', payload: 'provider-replay-secret' },
          },
        }],
        telemetry: rootContext(),
      },
    )

    assert.equal(result.reasoning, 'context resolves the image follow-up')
    assert.deepEqual(result.filteredToolNames, ['lookup'])
    assert.deepEqual(invocation.endpoint, {
      url: 'https://sidecar.example/v1/chat',
      apiKey: 'sidecar-key',
    })
    assert.strictEqual(invocation.target, TARGET)
    assert.deepEqual(invocation.request.target, TARGET)
    assert.deepEqual(invocation.request.generation, { temperature: 0.3 })
    assert.equal(invocation.telemetry.ctx.operationName, 'agent.intent')
    assertTextOnlyRequest(invocation.request)
    assert.match(invocation.request.input.at(-1).content, /^continue\n\[image png/)
  })

  test('skill filtering uses its sidecar target and normalized result text', async () => {
    const filter = new SkillFilter({
      url: 'https://sidecar.example/v1/chat',
      apiKey: 'sidecar-key',
      model: 'simple-model',
      target: TARGET,
    })
    let invocation
    filter._invokeModel = async options => {
      invocation = options
      return { text: '["skill-b","skill-a"]' }
    }

    const selected = await filter.filter(
      [{ type: 'text', text: 'use beta' }, IMAGE],
      [
        { name: 'skill-a', description: 'Alpha' },
        { name: 'skill-b', description: 'Beta' },
      ],
      { topK: 2, telemetry: rootContext() },
    )

    assert.deepEqual(selected.map(skill => skill.name), ['skill-b', 'skill-a'])
    assert.strictEqual(invocation.target, TARGET)
    assert.deepEqual(invocation.request.target, TARGET)
    assert.deepEqual(invocation.request.generation, { temperature: 0 })
    assert.equal(invocation.telemetry.ctx.operationName, 'agent.skill_filter')
    assertTextOnlyRequest(invocation.request)
    assert.match(invocation.request.input.at(-1).content, /^use beta\n\[image png/)
  })

  test('Agent wires intent, summarizer, and skill filter to one simple target', async () => {
    const provider = {
      async listSkills() { return [] },
      async fetchSkill() { throw new Error('unused') },
    }
    const agent = new Agent({
      provider: 'openai',
      apiKey: 'main-key',
      model: 'main-model',
      protocolOptions: { scope: 'main' },
      simpleModel: 'simple-model',
      simpleApiKey: 'simple-key',
      simpleUrl: 'https://simple.example/v1/chat',
      simpleProtocolOptions: { scope: 'simple' },
      reasoningEffort: 'high',
      enableIntentRecognition: true,
      skills: { providers: [provider], filter: { threshold: 0 } },
    })

    assert.strictEqual(agent.intentRecognizer.target, agent.simpleTarget)
    assert.strictEqual(agent._skillFilter.target, agent.simpleTarget)

    let invocation
    agent._invokeSidecarModel = async options => {
      invocation = options
      return { text: 'compact summary' }
    }
    agent._currentRun = { rootCtx: rootContext() }
    const summary = await agent.memory.summarizer([
      { type: 'text', text: 'summarize this image turn' },
      IMAGE,
    ])

    assert.equal(summary, 'compact summary')
    assert.strictEqual(invocation.target, agent.simpleTarget)
    assert.deepEqual(invocation.endpoint, {
      url: 'https://simple.example/v1/chat',
      apiKey: 'simple-key',
    })
    assert.equal(invocation.request.model, 'simple-model')
    assert.deepEqual(invocation.request.generation, { temperature: 0 })
    assert.equal(invocation.telemetry.ctx.operationName, 'agent.summarize')
    assertTextOnlyRequest(invocation.request)
    assert.match(invocation.request.input[0].content, /summarize this image turn\n\[image png/)
  })

  test('Anthropic sidecar derivation drops main thinking unless explicitly overridden', () => {
    const inherited = new Agent({
      provider: 'openai',
      apiKey: 'key',
      model: 'model',
      protocol: 'anthropic-messages',
      protocolOptions: {
        version: '2026-10-21',
        thinking: { type: 'adaptive' },
      },
      reasoningEffort: 'high',
    })
    assert.deepEqual(inherited.mainTarget.protocolOptions, {
      version: '2026-10-21',
      thinking: { type: 'adaptive' },
    })
    assert.deepEqual(inherited.simpleTarget.protocolOptions, {
      version: '2026-10-21',
    })

    const explicit = new Agent({
      provider: 'openai',
      apiKey: 'key',
      model: 'model',
      protocol: 'anthropic-messages',
      protocolOptions: {
        version: '2026-10-21',
        thinking: { type: 'adaptive' },
      },
      simpleProtocolOptions: { thinking: { type: 'disabled' } },
    })
    assert.deepEqual(explicit.simpleTarget.protocolOptions, {
      version: '2026-10-21',
      thinking: { type: 'disabled' },
    })
  })
})

const ORIGINAL_FETCH = globalThis.fetch
const ORIGINAL_WARN = console.warn
const SIDECAR_URL = 'https://sidecar.example/v1/messages'
const PROVIDER_REPLAY_SECRET = 'provider-replay-secret'
const SUCCESS_TEXTS = Object.freeze([
  JSON.stringify({
    clarity: 'CLEAR',
    complexity: 'SIMPLE',
    recommendedStrategy: 'react',
    reasoning: 'the prior turn resolves the follow-up',
    filteredToolNames: ['lookup'],
  }),
  'compact sidecar summary',
  '["skill-b","skill-a"]',
])
const SKILLS = Object.freeze([
  Object.freeze({ name: 'skill-a', description: 'Alpha' }),
  Object.freeze({ name: 'skill-b', description: 'Beta' }),
])

function anthropicTextResponse(text, index = 0) {
  return new Response(JSON.stringify({
    id: `msg_sidecar_${index}`,
    type: 'message',
    role: 'assistant',
    model: 'sidecar-result-model',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 12 + index, output_tokens: 3 },
  }), {
    headers: {
      'content-type': 'application/json',
      'request-id': `req_sidecar_${index}`,
    },
  })
}

function anthropicErrorResponse(message = 'sidecar rejected') {
  return new Response(JSON.stringify({
    type: 'error',
    error: { type: 'invalid_request_error', message },
  }), {
    status: 400,
    headers: {
      'content-type': 'application/json',
      'request-id': 'req_sidecar_failure',
    },
  })
}

function installAnthropicFetch(responses) {
  const queue = [...responses]
  const requests = []
  globalThis.fetch = async (url, init) => {
    if (queue.length === 0) throw new Error(`Unexpected sidecar request to ${url}`)
    requests.push({
      url,
      method: init.method,
      headers: { ...init.headers },
      bodyText: init.body,
      body: JSON.parse(init.body),
    })
    const response = queue.shift()
    return response instanceof Response
      ? response
      : anthropicTextResponse(response, requests.length)
  }
  return requests
}

function telemetryHarness() {
  const events = []
  const root = rootContext()
  root.bus.on('llm.call', event => events.push(event))
  return { events, root }
}

function makeAnthropicSidecarAgent(overrides = {}) {
  const provider = {
    async listSkills() { return [] },
    async fetchSkill() { throw new Error('unused') },
  }
  return new Agent({
    provider: 'anthropic',
    apiKey: 'main-key',
    model: 'main-model',
    protocol: 'anthropic-messages',
    anthropicVersion: '2026-10-21',
    anthropicBeta: ['main-beta-a', 'main-beta-b'],
    anthropicThinking: { type: 'adaptive' },
    reasoningEffort: 'high',
    simpleModel: 'simple-model',
    simpleApiKey: 'simple-key',
    simpleUrl: SIDECAR_URL,
    enableIntentRecognition: true,
    memoryOpts: { threshold: 2, keepRecent: 1 },
    skills: { providers: [provider], filter: { threshold: 0, topK: 2 } },
    ...overrides,
  })
}

async function exerciseSidecars(agent, root) {
  agent._currentRun = { rootCtx: root }
  try {
    const projectedInput = [{ type: 'text', text: 'continue with this image' }, IMAGE]
    const intent = await agent.intentRecognizer.analyze(projectedInput, ['lookup'], {
      history: [{
        role: 'assistant',
        content: 'prior answer',
        provider_state: {
          protocol: 'anthropic-messages',
          mode: 'full-history',
          replay: {
            kind: 'anthropic-content-blocks',
            payload: { blocks: [{ type: 'future_block', data: PROVIDER_REPLAY_SECRET }] },
          },
        },
      }],
      telemetry: root,
    })
    agent.memory.add({ role: 'user', content: projectedInput })
    agent.memory.add({
      role: 'assistant',
      content: 'A deliberately long prior answer keeps the generated summary smaller than the history it replaces.',
    })
    agent.memory.add({ role: 'user', content: 'latest turn remains verbatim' })
    await agent.memory.getMessages()
    const summary = agent.memory.lastSummary
    const selected = await agent._skillFilter.filter(projectedInput, SKILLS, {
      topK: 2,
      telemetry: root,
    })
    return { intent, selected, summary }
  } finally {
    agent._currentRun = null
  }
}

function assertAnthropicTextSidecarRequest(request, {
  version,
  beta,
  thinking,
} = {}) {
  assert.equal(request.url, SIDECAR_URL)
  assert.equal(request.method, 'POST')
  assert.equal(request.headers['x-api-key'], 'simple-key')
  assert.equal(request.headers['anthropic-version'], version)
  assert.equal(request.headers['anthropic-beta'], beta)
  assert.equal(request.body.model, 'simple-model')
  assert.equal(request.body.max_tokens, 4096)
  assert.equal(Object.hasOwn(request.body, 'output_config'), false)
  assert.equal(Object.hasOwn(request.body, 'reasoning_effort'), false)
  assert.equal(Object.hasOwn(request.body, 'temperature'), false)
  if (thinking === undefined) {
    assert.equal(Object.hasOwn(request.body, 'thinking'), false)
  } else {
    assert.deepEqual(request.body.thinking, thinking)
  }

  const serialized = JSON.stringify(request.body)
  assert.match(serialized, /continue with this image/)
  assert.match(serialized, /\[image png 64×48 #[0-9a-f]{8}\]/)
  assert.equal(serialized.includes(BASE64), false)
  assert.equal(serialized.includes(PROVIDER_REPLAY_SECRET), false)
  assert.equal(serialized.includes('provider_state'), false)
  assert.equal(serialized.includes('provider_content'), false)

  for (const entry of [...(request.body.system ?? []), ...request.body.messages]) {
    const blocks = entry.content ?? [entry]
    for (const block of blocks) assert.equal(block.type, 'text')
  }
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
  console.warn = ORIGINAL_WARN
})

// Validates: Requirements 12.4, 16.7, 7.8, 7.9, 8.18, 8.19, 19.3, 19.19
describe('Anthropic sidecar mock HTTP integration', () => {
  test('intent, SummarizingMemory, and skill filtering inherit version/beta without main thinking, reasoning, replay, or images', async () => {
    const requests = installAnthropicFetch(SUCCESS_TEXTS)
    const { events, root } = telemetryHarness()
    const agent = makeAnthropicSidecarAgent()

    assert.deepEqual(agent.mainTarget.protocolOptions, {
      version: '2026-10-21',
      beta: ['main-beta-a', 'main-beta-b'],
      thinking: { type: 'adaptive' },
    })
    assert.deepEqual(agent.simpleTarget.protocolOptions, {
      version: '2026-10-21',
      beta: ['main-beta-a', 'main-beta-b'],
    })

    const { intent, selected, summary } = await exerciseSidecars(agent, root)
    assert.equal(intent.reasoning, 'the prior turn resolves the follow-up')
    assert.deepEqual(intent.filteredToolNames, ['lookup'])
    assert.equal(summary, 'compact sidecar summary')
    assert.deepEqual(selected.map(skill => skill.name), ['skill-b', 'skill-a'])

    assert.equal(requests.length, 3)
    for (const request of requests) {
      assertAnthropicTextSidecarRequest(request, {
        version: '2026-10-21',
        beta: 'main-beta-a,main-beta-b',
      })
    }
    assert.deepEqual(
      events.map(event => [
        event['gen_ai.operation.name'],
        event['gen_ai.system'],
        event['gen_ai.request.model'],
        event.ok,
      ]),
      [
        ['agent.intent', 'anthropic', 'simple-model', true],
        ['agent.summarize', 'anthropic', 'simple-model', true],
        ['agent.skill_filter', 'anthropic', 'simple-model', true],
      ],
    )
    assert.ok(events.every(event => event.traceId === root.traceId))
  })

  test('all three sidecars use an overridden simple target and explicit independent thinking', async () => {
    const requests = installAnthropicFetch(SUCCESS_TEXTS)
    const { events, root } = telemetryHarness()
    const agent = makeAnthropicSidecarAgent({
      simpleProtocol: 'anthropic-messages',
      simpleAnthropicVersion: '2027-01-01',
      simpleAnthropicBeta: ['sidecar-beta'],
      simpleAnthropicThinking: { type: 'disabled' },
    })

    assert.deepEqual(agent.simpleTarget.protocolOptions, {
      version: '2027-01-01',
      beta: ['sidecar-beta'],
      thinking: { type: 'disabled' },
    })
    assert.strictEqual(agent.intentRecognizer.target, agent.simpleTarget)
    assert.strictEqual(agent._skillFilter.target, agent.simpleTarget)

    const result = await exerciseSidecars(agent, root)
    assert.equal(result.summary, 'compact sidecar summary')
    assert.deepEqual(result.selected.map(skill => skill.name), ['skill-b', 'skill-a'])
    assert.equal(requests.length, 3)
    for (const request of requests) {
      assertAnthropicTextSidecarRequest(request, {
        version: '2027-01-01',
        beta: 'sidecar-beta',
        thinking: { type: 'disabled' },
      })
    }
    assert.deepEqual(
      events.map(event => event['gen_ai.operation.name']),
      ['agent.intent', 'agent.summarize', 'agent.skill_filter'],
    )
  })

  test('HTTP errors fail open for intent, SummarizingMemory, and skill filtering', async () => {
    const requests = installAnthropicFetch([
      anthropicErrorResponse('intent rejected'),
      anthropicErrorResponse('skill filter rejected'),
      anthropicErrorResponse('summary rejected'),
    ])
    const warnings = []
    console.warn = (...args) => warnings.push(args.join(' '))
    const { events, root } = telemetryHarness()
    const agent = makeAnthropicSidecarAgent({ memoryOpts: { threshold: 2, keepRecent: 1 } })
    agent._currentRun = { rootCtx: root }

    try {
      const intent = await agent.intentRecognizer.analyze('continue', ['lookup'], { telemetry: root })
      assert.deepEqual(intent, {
        clarity: 'CLEAR',
        complexity: 'SIMPLE',
        recommendedStrategy: 'react',
        reasoning: 'default fallback',
        filteredToolNames: [],
      })

      const selected = await agent._skillFilter.filter('pick one', SKILLS, {
        topK: 1,
        telemetry: root,
      })
      assert.deepEqual(selected, SKILLS)

      agent.memory.add({ role: 'user', content: 'old one' })
      agent.memory.add({ role: 'assistant', content: 'old two' })
      agent.memory.add({ role: 'user', content: 'latest survives' })
      const messages = await agent.memory.getMessages()
      assert.equal(agent.memory.lastSummary, null)
      assert.equal(messages.at(-1).content, 'latest survives')
    } finally {
      agent._currentRun = null
    }

    assert.equal(requests.length, 3)
    assert.deepEqual(
      events.map(event => [event['gen_ai.operation.name'], event.ok]),
      [
        ['agent.intent', false],
        ['agent.skill_filter', false],
        ['agent.summarize', false],
      ],
    )
    assert.ok(warnings.some(message => message.includes('[IntentRecognizer] Failed, using default:')))
    assert.ok(warnings.some(message => message.includes('[SkillFilter] Failed, returning all skills:')))
    assert.ok(warnings.some(message => message.includes('[SummarizingMemory] Summarization failed:')))
  })

  test('pre-HTTP adaptation errors also fail open and never dispatch image or replay data', async () => {
    let fetchCalls = 0
    globalThis.fetch = async () => {
      fetchCalls++
      throw new Error('adaptation failure must happen before fetch')
    }
    const warnings = []
    console.warn = (...args) => warnings.push(args.join(' '))
    const { events, root } = telemetryHarness()
    const agent = makeAnthropicSidecarAgent({ memoryOpts: { threshold: 2, keepRecent: 1 } })
    const invalidTarget = Object.freeze({
      protocol: 'anthropic-messages',
      protocolOptions: Object.freeze({
        version: '2026-10-21',
        thinking: Object.freeze({ type: 'enabled', budget_tokens: 4096 }),
      }),
    })
    agent.simpleTarget = invalidTarget
    agent.intentRecognizer.target = invalidTarget
    agent._skillFilter.target = invalidTarget
    agent._currentRun = { rootCtx: root }

    try {
      const intent = await agent.intentRecognizer.analyze(
        [{ type: 'text', text: 'continue' }, IMAGE],
        ['lookup'],
        { telemetry: root },
      )
      assert.equal(intent.reasoning, 'default fallback')

      const selected = await agent._skillFilter.filter(
        [{ type: 'text', text: 'pick' }, IMAGE],
        SKILLS,
        { topK: 1, telemetry: root },
      )
      assert.deepEqual(selected, SKILLS)

      agent.memory.add({ role: 'user', content: 'old one' })
      agent.memory.add({ role: 'assistant', content: 'old two' })
      agent.memory.add({ role: 'user', content: 'latest survives' })
      const messages = await agent.memory.getMessages()
      assert.equal(messages.at(-1).content, 'latest survives')
      assert.equal(agent.memory.lastSummary, null)
    } finally {
      agent._currentRun = null
    }

    assert.equal(fetchCalls, 0)
    assert.deepEqual(
      events.map(event => [event['gen_ai.operation.name'], event.ok]),
      [
        ['agent.intent', false],
        ['agent.skill_filter', false],
        ['agent.summarize', false],
      ],
    )
    assert.ok(warnings.every(message => !message.includes(BASE64)))
    assert.ok(warnings.every(message => !message.includes(PROVIDER_REPLAY_SECRET)))
  })
})