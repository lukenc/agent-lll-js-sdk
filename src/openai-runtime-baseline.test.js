// OpenAI runtime behavior baseline captured before protocol-neutral refactoring.
//
// These tests intentionally exercise the current public/runtime entry points with
// mock HTTP. Expectations are literal OpenAI-compatible memory, event, request,
// telemetry, and export shapes. They must not be rebuilt through future adapter
// helpers, because their purpose is to catch compatibility drift.
//
// Validates: Requirements 3.7, 5.15, 5.16, 11.7, 14.1, 14.3, 14.6, 16.11

import { afterEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import * as sdk from './index.js'
import { Agent } from './agent.js'
import { SlidingWindowMemory } from './memory.js'
import { defineTool } from './tool.js'
import { PlanAndExecuteStrategy } from './plan-and-execute.js'
import { IntentRecognizer } from './intent-recognizer.js'
import { SkillFilter } from './skills/filter.js'
import { createLlmSamplingHandler } from './mcp/sampling.js'
import { TelemetryBus } from './telemetry.js'

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions'
const API_KEY = 'sk-openai-runtime-baseline'
const ORIGINAL_FETCH = globalThis.fetch

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function sseResponse(chunks) {
  const encoder = new TextEncoder()
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function installFetch(responses) {
  const requests = []
  let index = 0
  globalThis.fetch = async (url, init) => {
    requests.push({
      url,
      method: init.method,
      headers: { ...init.headers },
      body: JSON.parse(init.body),
    })
    if (index >= responses.length) {
      throw new Error(`OpenAI runtime baseline fetch queue exhausted at call ${index + 1}`)
    }
    const next = responses[index++]
    return typeof next === 'function' ? next() : next
  }
  return requests
}

function completion({
  content = '',
  reasoning,
  toolCalls,
  finishReason = toolCalls ? 'tool_calls' : 'stop',
  model = 'gpt-4o-mini-2024-07-18',
  usage = { prompt_tokens: 10, completion_tokens: 2 },
} = {}) {
  const message = { role: 'assistant', content }
  if (reasoning !== undefined) message.reasoning_content = reasoning
  if (toolCalls) message.tool_calls = toolCalls
  return {
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  }
}

function toolCall(id, name, args) {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  }
}

function assertOpenAIRequest(request) {
  assert.equal(request.url, OPENAI_URL)
  assert.equal(request.method, 'POST')
  assert.deepEqual(request.headers, {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${API_KEY}`,
  })
}

function assertNoProviderState(messages) {
  for (const message of messages) {
    assert.equal(Object.hasOwn(message, 'provider_state'), false)
    assert.equal(Object.hasOwn(message, 'provider_content'), false)
  }
}

const LLM_CALL_KEYS = [
  'gen_ai.client.operation.duration',
  'gen_ai.operation.name',
  'gen_ai.request.max_tokens',
  'gen_ai.request.model',
  'gen_ai.response.finish_reasons',
  'gen_ai.response.model',
  'gen_ai.system',
  'gen_ai.usage.cached_tokens',
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.reasoning_tokens',
  'ok',
  'parentSpanId',
  'spanId',
  'traceId',
].sort()

function stableLlmCall(event) {
  assert.deepEqual(Object.keys(event).sort(), LLM_CALL_KEYS)
  assert.match(event.traceId, /^[0-9a-f]{32}$/)
  assert.match(event.spanId, /^[0-9a-f]{16}$/)
  assert.equal(typeof event['gen_ai.client.operation.duration'], 'number')
  assert.ok(event['gen_ai.client.operation.duration'] >= 0)
  return {
    system: event['gen_ai.system'],
    requestModel: event['gen_ai.request.model'],
    maxTokens: event['gen_ai.request.max_tokens'],
    responseModel: event['gen_ai.response.model'],
    finishReasons: event['gen_ai.response.finish_reasons'],
    usage: {
      input: event['gen_ai.usage.input_tokens'],
      output: event['gen_ai.usage.output_tokens'],
      cached: event['gen_ai.usage.cached_tokens'],
      reasoning: event['gen_ai.usage.reasoning_tokens'],
    },
    operation: event['gen_ai.operation.name'],
    ok: event.ok,
  }
}

function makeLookup() {
  return defineTool({
    name: 'lookup',
    description: 'Look up a deterministic value',
    parameters: {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q'],
    },
    execute: async ({ q }) => `value:${q}`,
  })
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

describe('OpenAI Agent runtime baseline', () => {
  test('chat pins text, tool loop, memory, reasoning, token anchor, and telemetry', async () => {
    const call = toolCall('call_sync', 'lookup', { q: 'sync' })
    const requests = installFetch([
      jsonResponse(completion({
        content: null,
        reasoning: 'need-sync-lookup',
        toolCalls: [call],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 8,
          prompt_tokens_details: { cached_tokens: 10 },
          completion_tokens_details: { reasoning_tokens: 2 },
        },
      })),
      jsonResponse(completion({
        content: 'sync-answer',
        reasoning: 'sync-confirmed',
        usage: {
          prompt_tokens: 140,
          completion_tokens: 11,
          prompt_tokens_details: { cached_tokens: 40 },
          completion_tokens_details: { reasoning_tokens: 3 },
        },
      })),
    ])

    const agent = new Agent({
      provider: 'openai',
      apiKey: API_KEY,
      model: 'gpt-4o-mini',
      systemPrompt: 'sys!',
      memory: new SlidingWindowMemory(50),
      tools: [makeLookup()],
      maxRounds: 3,
    })
    const llmCalls = []
    agent.on('llm.call', event => llmCalls.push(event))

    assert.equal(await agent.chat('go!!'), 'sync-answer')
    assert.equal(agent.lastStopReason, 'completed')

    assert.equal(requests.length, 2)
    for (const request of requests) assertOpenAIRequest(request)
    assert.equal(requests[0].body.stream, false)
    assert.equal(requests[1].body.stream, false)
    assertNoProviderState(requests[0].body.messages)
    assertNoProviderState(requests[1].body.messages)
    assert.deepEqual(
      requests[1].body.messages.find(message => message.role === 'assistant'),
      {
        role: 'assistant',
        content: null,
        tool_calls: [call],
        reasoning_content: 'need-sync-lookup',
      },
    )

    const history = await agent.memory.getMessages()
    assert.deepEqual(history, [
      { role: 'system', content: 'sys!' },
      { role: 'user', content: 'go!!' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [call],
        reasoning_content: 'need-sync-lookup',
      },
      { role: 'tool', tool_call_id: 'call_sync', name: 'lookup', content: 'value:sync' },
      { role: 'assistant', content: 'sync-answer', reasoning_content: 'sync-confirmed' },
    ])
    assertNoProviderState(history)

    assert.equal(llmCalls.length, 2)
    assert.deepEqual(llmCalls.map(stableLlmCall), [
      {
        system: 'openai',
        requestModel: 'gpt-4o-mini',
        maxTokens: null,
        responseModel: 'gpt-4o-mini-2024-07-18',
        finishReasons: ['tool_calls'],
        usage: { input: 100, output: 8, cached: 10, reasoning: 2 },
        operation: 'agent.chat',
        ok: true,
      },
      {
        system: 'openai',
        requestModel: 'gpt-4o-mini',
        maxTokens: null,
        responseModel: 'gpt-4o-mini-2024-07-18',
        finishReasons: ['stop'],
        usage: { input: 140, output: 11, cached: 40, reasoning: 3 },
        operation: 'agent.chat',
        ok: true,
      },
    ])

    const anchor = agent.getTokenAnchor()
    assert.deepEqual(Object.keys(anchor).sort(), [
      'estimatedAtAnchor', 'fingerprint', 'historyTokens', 'totalTokens',
    ])
    assert.equal(anchor.totalTokens, 151, 'cached tokens must not be added to the anchor again')
    assert.equal(anchor.historyTokens, 9, 'the first four-character user turn remains the anchor history')
    assert.equal(typeof anchor.fingerprint, 'string')
    assert.equal(typeof anchor.estimatedAtAnchor, 'number')

    const metrics = agent.getLastRunMetrics()
    assert.deepEqual({
      rounds: metrics.totalRounds,
      llmCalls: metrics.totalLlmCalls,
      toolCalls: metrics.totalToolCalls,
      usage: metrics.usage,
    }, {
      rounds: 2,
      llmCalls: 2,
      toolCalls: 1,
      usage: {
        input_tokens: 240,
        output_tokens: 19,
        cached_tokens: 50,
        reasoning_tokens: 5,
      },
    })
  })

  test('stream pins the existing public events and no-provider-state memory shape', async () => {
    const call = toolCall('call_stream', 'lookup', { q: 'stream' })
    const requests = installFetch([
      () => sseResponse([
        { model: 'gpt-4o-mini-2024-07-18', choices: [{ delta: { reasoning_content: 'stream-think' }, finish_reason: null }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason: null }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 50,
            completion_tokens: 4,
            prompt_tokens_details: { cached_tokens: 3 },
            completion_tokens_details: { reasoning_tokens: 1 },
          },
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]),
      () => sseResponse([
        { model: 'gpt-4o-mini-2024-07-18', choices: [{ delta: { reasoning_content: 'stream-final-think' }, finish_reason: null }] },
        { choices: [{ delta: { content: 'stream-answer' }, finish_reason: null }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 70,
            completion_tokens: 6,
            prompt_tokens_details: { cached_tokens: 5 },
            completion_tokens_details: { reasoning_tokens: 2 },
          },
        },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]),
    ])

    const agent = new Agent({
      provider: 'openai',
      apiKey: API_KEY,
      model: 'gpt-4o-mini',
      systemPrompt: 'stream-system',
      memory: new SlidingWindowMemory(50),
      tools: [makeLookup()],
      maxRounds: 3,
    })

    const events = []
    for await (const event of agent.stream('stream please')) events.push(event)

    assert.deepEqual(events, [
      { type: 'reasoning', content: 'stream-think' },
      {
        type: 'tool_call',
        index: 0,
        toolCall: {
          id: 'call_stream',
          type: 'function',
          name: 'lookup',
          arguments: '{"q":"stream"}',
        },
      },
      { type: 'tool_start', name: 'lookup', arguments: { q: 'stream' } },
      { type: 'tool_end', name: 'lookup', result: 'value:stream' },
      { type: 'reasoning', content: 'stream-final-think' },
      { type: 'delta', content: 'stream-answer' },
      { type: 'done', content: 'stream-answer', stopReason: 'completed' },
    ])

    const history = await agent.memory.getMessages()
    assert.deepEqual(history, [
      { role: 'system', content: 'stream-system' },
      { role: 'user', content: 'stream please' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [call],
        reasoning_content: 'stream-think',
      },
      { role: 'tool', tool_call_id: 'call_stream', name: 'lookup', content: 'value:stream' },
      { role: 'assistant', content: 'stream-answer', reasoning_content: 'stream-final-think' },
    ])
    assertNoProviderState(history)

    assert.equal(requests.length, 2)
    for (const request of requests) {
      assertOpenAIRequest(request)
      assert.equal(request.body.stream, true)
      assert.deepEqual(request.body.stream_options, { include_usage: true })
      assertNoProviderState(request.body.messages)
    }

    assert.deepEqual(agent.getLastRunMetrics().usage, {
      input_tokens: 120,
      output_tokens: 10,
      cached_tokens: 8,
      reasoning_tokens: 3,
    })
    assert.equal(agent.getTokenAnchor().totalTokens, 76)
  })
})

describe('OpenAI Plan-and-Execute runtime baseline', () => {
  test('step ReAct pins tool calls, reasoning fields, trace memory, and telemetry tags', async () => {
    const call = toolCall('call_plan', 'lookup', { q: 'plan' })
    const requests = installFetch([
      jsonResponse(completion({
        content: '[{"step":1,"description":"lookup once"}]',
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      })),
      jsonResponse(completion({
        content: null,
        reasoning: 'plan-tool-think',
        toolCalls: [call],
        usage: { prompt_tokens: 10, completion_tokens: 3 },
      })),
      jsonResponse(completion({
        content: 'plan-step-answer',
        reasoning: 'plan-final-think',
        usage: { prompt_tokens: 12, completion_tokens: 4 },
      })),
    ])

    const bus = new TelemetryBus()
    const llmCalls = []
    bus.on('llm.call', event => llmCalls.push(event))
    const root = {
      traceId: 'a'.repeat(32),
      parentSpanId: 'b'.repeat(16),
      operationName: 'agent.chat',
      bus,
    }
    const strategy = new PlanAndExecuteStrategy({
      url: OPENAI_URL,
      apiKey: API_KEY,
      model: 'gpt-4o-mini',
      tools: [makeLookup()],
      stepMaxRounds: 3,
    })

    const result = await strategy.execute('do the planned lookup', { telemetry: root })
    assert.equal(result.content, 'plan-step-answer')
    assert.equal(result.plan.length, 1)

    const step = result.plan[0]
    assert.equal(step.rounds, 2)
    assert.deepEqual(step.usage, {
      input_tokens: 22,
      output_tokens: 7,
      cached_tokens: 0,
      reasoning_tokens: 0,
    })
    assert.equal(step.messages[0].role, 'system')
    assert.deepEqual(step.messages.slice(1), [
      { role: 'user', content: 'Execute this step: lookup once' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [call],
        reasoning_content: 'plan-tool-think',
      },
      { role: 'tool', tool_call_id: 'call_plan', name: 'lookup', content: 'value:plan' },
      { role: 'assistant', content: 'plan-step-answer', reasoning_content: 'plan-final-think' },
    ])
    assertNoProviderState(step.messages)

    assert.equal(result.toolCallHistory.length, 1)
    const record = result.toolCallHistory[0]
    assert.deepEqual({
      stepIndex: record.stepIndex,
      id: record.id,
      name: record.name,
      arguments: record.arguments,
      result: record.result,
      ok: record.ok,
      bytes: record.bytes,
      keys: Object.keys(record).sort(),
    }, {
      stepIndex: 0,
      id: 'call_plan',
      name: 'lookup',
      arguments: { q: 'plan' },
      result: 'value:plan',
      ok: true,
      bytes: 10,
      keys: ['arguments', 'bytes', 'durationMs', 'id', 'name', 'ok', 'result', 'stepIndex'],
    })
    assert.equal(typeof record.durationMs, 'number')
    assert.ok(record.durationMs >= 0)

    assert.equal(requests.length, 3)
    for (const request of requests) {
      assertOpenAIRequest(request)
      assertNoProviderState(request.body.messages)
    }
    assert.deepEqual(
      requests[2].body.messages.find(message => message.role === 'assistant'),
      {
        role: 'assistant',
        content: null,
        tool_calls: [call],
        reasoning_content: 'plan-tool-think',
      },
    )

    assert.deepEqual(
      llmCalls.map(event => event['gen_ai.operation.name']),
      ['plan.planner', 'plan.step', 'plan.step'],
    )
    assert.ok(llmCalls.every(event => event['gen_ai.system'] === 'openai'))
    assert.ok(llmCalls.every(event => event.traceId === root.traceId))
    assert.ok(llmCalls.every(event => event.ok === true))
  })
})

describe('OpenAI sidecar baseline', () => {
  test('intent and skill-filter sidecars keep OpenAI bodies and telemetry operation names', async () => {
    const requests = installFetch([
      jsonResponse(completion({
        content: JSON.stringify({
          clarity: 'CLEAR',
          complexity: 'SIMPLE',
          recommendedStrategy: 'react',
          reasoning: 'prior context resolves it',
          filteredToolNames: ['lookup'],
        }),
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      })),
      jsonResponse(completion({
        content: '["skill-b","skill-a"]',
        usage: { prompt_tokens: 30, completion_tokens: 6 },
      })),
    ])

    const bus = new TelemetryBus()
    const llmCalls = []
    bus.on('llm.call', event => llmCalls.push(event))
    const root = {
      traceId: 'c'.repeat(32),
      parentSpanId: 'd'.repeat(16),
      operationName: 'agent.chat',
      bus,
    }

    const intent = new IntentRecognizer({ url: OPENAI_URL, apiKey: API_KEY, model: 'gpt-4o-mini' })
    const intentResult = await intent.analyze('continue', ['lookup'], {
      history: [
        { role: 'user', content: 'look up A' },
        { role: 'assistant', content: 'A is ready' },
      ],
      telemetry: root,
    })
    assert.deepEqual(intentResult, {
      clarity: 'CLEAR',
      complexity: 'SIMPLE',
      recommendedStrategy: 'react',
      reasoning: 'prior context resolves it',
      filteredToolNames: ['lookup'],
    })

    const skills = [
      { name: 'skill-a', description: 'Alpha' },
      { name: 'skill-b', description: 'Beta' },
    ]
    const filter = new SkillFilter({ url: OPENAI_URL, apiKey: API_KEY, model: 'gpt-4o-mini' })
    const selected = await filter.filter('use beta', skills, { topK: 2, telemetry: root })
    assert.deepEqual(selected.map(skill => skill.name), ['skill-b', 'skill-a'])

    assert.equal(requests.length, 2)
    for (const request of requests) {
      assertOpenAIRequest(request)
      assert.equal(request.body.stream, false)
      assert.equal(Object.hasOwn(request.body, 'reasoning_effort'), false)
      assert.equal(Object.hasOwn(request.body, 'protocol'), false)
      assertNoProviderState(request.body.messages)
    }
    assert.deepEqual(
      requests[0].body.messages.slice(1),
      [
        { role: 'user', content: 'look up A' },
        { role: 'assistant', content: 'A is ready' },
        { role: 'user', content: 'continue' },
      ],
    )
    assert.equal(requests[0].body.temperature, 0.3)
    assert.deepEqual(requests[1].body.messages[1], { role: 'user', content: 'use beta' })
    assert.equal(requests[1].body.temperature, 0)

    assert.deepEqual(
      llmCalls.map(event => event['gen_ai.operation.name']),
      ['agent.intent', 'agent.skill_filter'],
    )
    assert.ok(llmCalls.every(event => event['gen_ai.system'] === 'openai'))
    assert.ok(llmCalls.every(event => event.traceId === root.traceId))
  })

  test('default summarizer remains an OpenAI sidecar and cannot replace the main token anchor', async () => {
    const requests = installFetch([
      jsonResponse(completion({
        content: 'compact-summary',
        usage: { prompt_tokens: 30, completion_tokens: 4 },
      })),
      jsonResponse(completion({
        content: 'after-summary',
        usage: { prompt_tokens: 40, completion_tokens: 5 },
      })),
    ])

    const agent = new Agent({
      provider: 'openai',
      apiKey: API_KEY,
      model: 'gpt-4o-mini',
      systemPrompt: 'summary-system',
      memoryOpts: { threshold: 2, keepRecent: 1 },
      maxRounds: 2,
    })
    agent.memory.add({ role: 'user', content: 'old-a' })
    agent.memory.add({ role: 'assistant', content: 'old-b' })
    agent.memory.add({ role: 'user', content: 'old-c' })

    const llmCalls = []
    agent.on('llm.call', event => llmCalls.push(event))
    assert.equal(await agent.chat('new-question'), 'after-summary')

    assert.equal(requests.length, 2)
    for (const request of requests) {
      assertOpenAIRequest(request)
      assert.equal(request.body.stream, false)
      assert.equal(Object.hasOwn(request.body, 'reasoning_effort'), false)
      assertNoProviderState(request.body.messages)
    }
    assert.deepEqual(
      requests[0].body.messages.map(message => message.role),
      ['system', 'user'],
    )
    assert.match(requests[0].body.messages[1].content, /^<transcript>\n/)
    assert.equal(requests[0].body.temperature, 0)
    assert.deepEqual(
      llmCalls.map(event => event['gen_ai.operation.name']),
      ['agent.summarize', 'agent.chat'],
    )
    assert.equal(agent.getTokenAnchor().totalTokens, 45)

    const history = await agent.memory.getMessages()
    assertNoProviderState(history)
    for (const message of history) {
      assert.ok(['role', 'content'].every(key => Object.hasOwn(message, key)))
    }
  })
})

describe('OpenAI subagent and MCP sampling baselines', () => {
  test('a real child Agent uses the inherited OpenAI runtime and forwards attributed telemetry', async () => {
    const requests = installFetch([
      jsonResponse(completion({
        content: 'child-report',
        reasoning: 'child-think',
        usage: { prompt_tokens: 25, completion_tokens: 7 },
      })),
    ])

    const parent = new Agent({
      provider: 'openai',
      apiKey: API_KEY,
      model: 'gpt-4o-mini',
      memory: new SlidingWindowMemory(50),
      subagents: { retry: { maxAttempts: 1, attemptTimeoutMs: null } },
    })
    const forwarded = []
    parent.on('llm.call', event => forwarded.push(event))

    const spawn = parent.getTools().find(tool => tool.name === 'agent')
    const rendered = await spawn.execute({
      description: 'baseline child',
      prompt: 'Return the child baseline report.',
      run_in_background: false,
    }, { ...parent._toolContextExtra })

    assert.match(rendered, /^\[agent:general-purpose-1 succeeded\]/)
    assert.match(rendered, /child-report/)
    assert.equal(requests.length, 1)
    assertOpenAIRequest(requests[0])
    assert.equal(requests[0].body.stream, false)
    assertNoProviderState(requests[0].body.messages)

    const [handle] = parent.subagents.registry.list({ includeFinished: true })
    assert.equal(handle.state, 'succeeded')
    assert.deepEqual(handle.metrics.usage, {
      input_tokens: 25,
      output_tokens: 7,
      cached_tokens: null,
      reasoning_tokens: null,
    })
    const childHistory = await handle._child.memory.getMessages()
    assert.deepEqual(childHistory.at(-1), {
      role: 'assistant',
      content: 'child-report',
      reasoning_content: 'child-think',
    })
    assertNoProviderState(childHistory)

    assert.equal(forwarded.length, 1)
    assert.equal(forwarded[0]['gen_ai.system'], 'openai')
    assert.equal(forwarded[0]['gen_ai.operation.name'], 'agent.chat')
    assert.equal(forwarded[0].agentId, handle.agentId)
    assert.equal(forwarded[0].agentName, handle.name)
    assert.equal(forwarded[0].parentAgentId, 'main')
  })

  test('MCP sampling keeps the OpenAI request and OpenAI-compatible tool projection', async () => {
    const providerCall = toolCall('mcp_call_1', 'lookup_owner', { area: 'billing' })
    const requests = installFetch([
      jsonResponse(completion({
        content: 'checking',
        reasoning: 'mcp-private-reasoning',
        toolCalls: [providerCall],
        usage: { prompt_tokens: 14, completion_tokens: 3 },
      })),
    ])

    const handler = createLlmSamplingHandler({
      url: OPENAI_URL,
      apiKey: API_KEY,
      model: 'gpt-4o-mini',
      maxTokensCap: 64,
    })
    const result = await handler({
      systemPrompt: 'Be brief.',
      maxTokens: 32,
      messages: [{ role: 'user', content: { type: 'text', text: 'Who owns billing?' } }],
      tools: [{
        name: 'lookup_owner',
        description: 'Find an owner',
        inputSchema: {
          type: 'object',
          properties: { area: { type: 'string' } },
          required: ['area'],
        },
      }],
      toolChoice: { mode: 'required' },
    })

    assert.deepEqual(result, {
      role: 'assistant',
      model: 'gpt-4o-mini-2024-07-18',
      content: [
        { type: 'text', text: 'checking' },
        { type: 'tool_use', id: 'mcp_call_1', name: 'lookup_owner', input: { area: 'billing' } },
      ],
      stopReason: 'toolUse',
    })
    assert.equal(Object.hasOwn(result, 'provider_state'), false)

    assert.equal(requests.length, 1)
    assertOpenAIRequest(requests[0])
    assert.deepEqual(requests[0].body, {
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Who owns billing?' },
      ],
      max_tokens: 32,
      tools: [{
        type: 'function',
        function: {
          name: 'lookup_owner',
          description: 'Find an owner',
          parameters: {
            type: 'object',
            properties: { area: { type: 'string' } },
            required: ['area'],
          },
        },
      }],
      tool_choice: 'required',
      stream: false,
    })
  })
})

const CURRENT_PUBLIC_EXPORTS = [
  'A2AError', 'AGENT_TYPE_NAME_RE', 'Agent', 'AgentGraphError', 'AgentTypeError',
  'BASE_TOOLS', 'BLOCK_OVERHEAD', 'ContextManager', 'INITIAL_AGENT_TYPES',
  'INITIAL_BASE_TOOLS', 'InvalidContentError', 'ItemRetainer', 'KnowledgeBase',
  'LlmApiError', 'LlmStreamIncompleteError', 'MCPAuthRequiredError',
  'MCPClosedError', 'MCPConfigError', 'MCPManager', 'MCPProtocolError',
  'MCPRequestError', 'MCP_AUTH_KEY_PREFIX', 'MCP_AUTH_STORAGE_KEYS',
  'MCP_Client', 'MCP_ERROR_CODES', 'MCP_LOG_LEVELS', 'MCP_RESOURCE_TOOL_NAMES',
  'MCP_TOOL_METADATA_KEYS', 'MemorySpillStore', 'OAuthError', 'PlanAndExecuteStrategy',
  'PlanStep', 'REASONING_FIELDS', 'RESERVED_A2A_TRANSPORTS', 'ROLE_OVERHEAD',
  'RuntimeHistory', 'SPILL_READ_TOOL_NAME', 'SPILL_SEARCH_TOOL_NAME',
  'SUPPORTED_PROTOCOL_VERSIONS', 'SUBAGENT_TOOL_NAMES', 'SlidingWindowMemory',
  'SlidingWindowPolicy', 'SpillError', 'StepStatus', 'SubagentError', 'SummarizingMemory',
  'SummaryPolicy', 'TelemetryBus', 'TextRetainer', 'TokenAwareMemory',
  'TokenBudgetPolicy', 'ToolFilter', 'UnsupportedContentError',
  'UnsupportedTransportError', 'WorktreeIsolationError', 'assertMCPAuthStorage',
  'attachMcpToolMetadata', 'childContext', 'clearBaseTools', 'computeRetryDelayMs',
  'contentResult', 'contentText', 'createDefaultSpillStore', 'createFileAuthStorage',
  'createHttpSkillProvider', 'createIndexedDBAuthStorage', 'createIndexedDBSpillStore',
  'createIpcAuthStorage', 'createKnowledgeEntry', 'createLlmSamplingHandler',
  'createLocalSkillProvider', 'createLocalStorageAuthStorage', 'createLoopbackOAuthCallback',
  'createMCPClient', 'createMemoryAuthStorage', 'createNodeSpillStore', 'createOAuthProvider',
  'createSafeStorageAuthStorage', 'createSkillRegistry', 'createSpillPolicy',
  'createSubagentRuntime', 'defaultIntentResult', 'defaultTokenBudget', 'defineTool',
  'describeMcpToolForModel', 'describeOmitted', 'encodeSegment', 'estimateMessageTokens',
  'estimatePressure', 'estimateTokens', 'estimateToolsTokens', 'expandVariables',
  'extractUsage', 'finishMcpAuth', 'formatMcpToolSummary', 'formatRetentionNotice',
  'formatToolResult', 'formatToolsForOpenAI', 'getAgentType', 'getBaseTools',
  'getDefaultContextWindow', 'getModelInfo', 'headerFingerprint', 'imagePart',
  'isBaseTool', 'isContentResult', 'isRetryableError', 'listAgentTypes', 'newSpanId',
  'newTraceId', 'parseAuthorizationCallback', 'parseMcpConfig', 'parsePlan',
  'parseToolCalls', 'parseWWWAuthenticate', 'readMcpToolMetadata', 'reasoningText',
  'registerA2ATransport', 'registerAgentType', 'registerBaseTool', 'registerModel',
  'registerModels', 'registerProvider', 'registerSkillProvider', 'registerTransport',
  'resetAgentTypes', 'resetBaseTools', 'resolveContextConfig', 'resolveProviderUrl',
  'runMCPAuthStorageConformance', 'serializeMcpToolForBrowser', 'setBaseTools',
  'setDefaultContextWindow', 'streamChat', 'streamChatIter', 'summarizeMcpOutputSchema',
  'syncChat', 'unregisterAgentType', 'unregisterBaseTool', 'unregisterModel',
  'utf8ByteLength', 'utf8Bytes', 'withRetry',
]

test('OpenAI runtime baseline preserves every pre-protocol public export', () => {
  for (const name of CURRENT_PUBLIC_EXPORTS) {
    assert.notEqual(typeof sdk[name], 'undefined', `missing pre-protocol export: ${name}`)
  }
})
