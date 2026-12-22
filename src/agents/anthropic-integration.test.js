import test from 'node:test'
import assert from 'node:assert/strict'

import { Agent } from '../agent.js'
import { SlidingWindowMemory } from '../memory.js'
import { reasoningText } from '../reasoning.js'
import { GRAPH_TOOLS, FLOOR_TOOLS } from './runner.js'
import { resetAgentTypes } from './types.js'

const ORIGINAL_FETCH = globalThis.fetch

function jsonResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function anthropicResponse({
  id = 'msg_child',
  model = 'claude-child-result',
  content = [{ type: 'text', text: 'child complete' }],
  stopReason = 'end_turn',
  usage = { input_tokens: 12, output_tokens: 4 },
} = {}) {
  return {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  }
}

function openAIResponse(content, usage = { prompt_tokens: 8, completion_tokens: 2 }) {
  return {
    id: 'chatcmpl-child',
    model: 'openai-child-result',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage,
  }
}

function installQueue(entries) {
  const requests = []
  let index = 0
  globalThis.fetch = async (url, init) => {
    requests.push({
      url,
      ...init,
      headers: { ...init.headers },
      body: JSON.parse(init.body),
    })
    const entry = entries[index++]
    if (entry === undefined) throw new Error('mock fetch response queue exhausted')
    return typeof entry === 'function' ? entry(requests.at(-1), index - 1) : entry
  }
  return requests
}

function makeParent(options = {}) {
  return new Agent({
    provider: 'anthropic',
    url: 'https://main.example/v1/messages',
    apiKey: 'main-anthropic-key',
    model: 'claude-main',
    protocol: 'anthropic-messages',
    protocolOptions: { version: 'main-version' },
    memory: new SlidingWindowMemory(50),
    context: { contextWindow: 32_768, compaction: false },
    subagents: { retry: { maxAttempts: 1, attemptTimeoutMs: null } },
    ...options,
  })
}

async function spawn(parent, {
  alias,
  type = 'general-purpose',
  description = `child using ${alias}`,
  prompt = 'Complete the delegated task.',
} = {}) {
  const tool = parent.getTools().find(candidate => candidate.name === 'agent')
  assert.ok(tool, 'parent must expose the agent meta-tool')
  return tool.execute({
    description,
    prompt,
    model: alias,
    subagent_type: type,
    run_in_background: false,
  }, { ...parent._toolContextExtra })
}

function finishedHandles(parent) {
  return parent.subagents.registry.list({ includeFinished: true })
}

test.beforeEach(() => resetAgentTypes())
test.afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
  resetAgentTypes()
})

// Validates: Requirements 12.5, 12.7, 16.7, 19.4
// Default main/fast aliases must retain the already-derived parent targets exactly;
// the real child Agent then rebuilds and uses those targets through its public options.
test('default main/simple aliases inherit exact targets and drive real Anthropic child requests', async () => {
  const requests = installQueue([
    jsonResponse(anthropicResponse({ content: [{ type: 'text', text: 'main child complete' }] })),
    jsonResponse(anthropicResponse({ content: [{ type: 'text', text: 'fast child complete' }] })),
  ])
  const parent = makeParent({
    protocolOptions: {
      version: 'main-version',
      beta: ['main-beta'],
      thinking: { type: 'adaptive' },
    },
    reasoningEffort: 'high',
    simpleProvider: 'anthropic',
    simpleUrl: 'https://simple.example/v1/messages',
    simpleApiKey: 'simple-anthropic-key',
    simpleModel: 'claude-fast',
    simpleProtocol: 'anthropic-messages',
    simpleProtocolOptions: { version: 'simple-version', beta: ['simple-beta'] },
  })

  assert.equal(parent.subagents.aliases.main.protocolTarget, parent.mainTarget)
  assert.equal(parent.subagents.aliases.fast.protocolTarget, parent.simpleTarget)
  for (const target of [parent.subagents.aliases.main.protocolTarget, parent.subagents.aliases.fast.protocolTarget]) {
    assert.deepEqual(Object.keys(target), ['protocol', 'protocolOptions'])
    assert.equal(JSON.stringify(target).includes('anthropic-key'), false)
  }

  assert.match(await spawn(parent, { alias: 'main' }), /main child complete/)
  assert.match(await spawn(parent, { alias: 'fast' }), /fast child complete/)

  assert.equal(requests.length, 2)
  assert.equal(requests[0].url, 'https://main.example/v1/messages')
  assert.equal(requests[0].headers['x-api-key'], 'main-anthropic-key')
  assert.equal(requests[0].headers['anthropic-version'], 'main-version')
  assert.equal(requests[0].headers['anthropic-beta'], 'main-beta')
  assert.equal(requests[0].body.model, 'claude-main')
  assert.deepEqual(requests[0].body.output_config, { effort: 'high' })
  assert.deepEqual(requests[0].body.thinking, { type: 'adaptive' })

  assert.equal(requests[1].url, 'https://simple.example/v1/messages')
  assert.equal(requests[1].headers['x-api-key'], 'simple-anthropic-key')
  assert.equal(requests[1].headers['anthropic-version'], 'simple-version')
  assert.equal(requests[1].headers['anthropic-beta'], 'simple-beta')
  assert.equal(requests[1].body.model, 'claude-fast')
  assert.equal(Object.hasOwn(requests[1].body, 'output_config'), false,
    'the fast alias changed model/endpoint and must not inherit main reasoning effort')
  assert.equal(Object.hasOwn(requests[1].body, 'thinking'), false,
    'sidecar-derived targets strip main thinking unless explicitly configured')

  const [mainHandle, fastHandle] = finishedHandles(parent)
  assert.equal(mainHandle.model.protocolTarget, parent.mainTarget)
  assert.equal(fastHandle.model.protocolTarget, parent.simpleTarget)
  assert.equal(mainHandle.model.reasoningEffort, 'high')
  assert.equal(Object.hasOwn(fastHandle.model, 'reasoningEffort'), false)
})

// Validates: Requirements 12.5, 12.7, 12.8, 16.7, 19.4
// Changing any invocation-target field without a protocol declaration creates a
// fresh OpenAI target. Reasoning effort follows its narrower model+endpoint rule.
test('changed model, endpoint, or key falls back to OpenAI when protocol is undeclared', async () => {
  const requests = installQueue([
    jsonResponse(openAIResponse('model fallback complete')),
    jsonResponse(openAIResponse('endpoint fallback complete')),
    jsonResponse(openAIResponse('key fallback complete')),
  ])
  const parent = makeParent({
    reasoningEffort: 'high',
    subagents: {
      retry: { maxAttempts: 1, attemptTimeoutMs: null },
      modelAliases: {
        changedModel: { model: 'claude-other' },
        changedEndpoint: { url: 'https://openai-compatible.example/v1/chat/completions' },
        changedKey: { apiKey: 'alternate-key' },
      },
    },
  })

  for (const alias of ['changedModel', 'changedEndpoint', 'changedKey']) {
    assert.equal(parent.subagents.aliases[alias].protocolTarget.protocol, 'openai-chat-completions')
    assert.deepEqual(parent.subagents.aliases[alias].protocolTarget.protocolOptions, {})
    assert.match(await spawn(parent, { alias }), /fallback complete/)
  }

  assert.equal(requests.length, 3)
  assert.deepEqual(requests.map(request => request.body.model), [
    'claude-other',
    'claude-main',
    'claude-main',
  ])
  assert.deepEqual(requests.map(request => request.url), [
    'https://main.example/v1/messages',
    'https://openai-compatible.example/v1/chat/completions',
    'https://main.example/v1/messages',
  ])
  assert.deepEqual(requests.map(request => request.headers.Authorization), [
    'Bearer main-anthropic-key',
    'Bearer main-anthropic-key',
    'Bearer alternate-key',
  ])
  for (const request of requests) {
    assert.equal(Object.hasOwn(request.headers, 'x-api-key'), false)
    assert.equal(Object.hasOwn(request.headers, 'anthropic-version'), false)
    assert.equal(request.body.stream, false)
  }
  assert.equal(Object.hasOwn(requests[0].body, 'reasoning_effort'), false)
  assert.equal(Object.hasOwn(requests[1].body, 'reasoning_effort'), false)
  assert.equal(requests[2].body.reasoning_effort, 'high',
    'same model+endpoint inherits reasoning effort even when the credential changes')

  const handles = finishedHandles(parent)
  assert.equal(Object.hasOwn(handles[0].model, 'reasoningEffort'), false)
  assert.equal(Object.hasOwn(handles[1].model, 'reasoningEffort'), false)
  assert.equal(handles[2].model.reasoningEffort, 'high')
  assert.equal(JSON.stringify(handles.map(handle => handle.toStatus())).includes('alternate-key'), false)
})

// Validates: Requirements 12.5, 12.6, 16.7, 19.4, 19.20
// This exercises the complete child ReAct loop instead of a child factory double:
// explicit Anthropic alias, opaque ProviderState replay, hooks, permissions, and
// telemetry all cross the parent/child boundary together.
test('explicit Anthropic child alias preserves opaque state while forwarding hooks, permissions, and attribution', async () => {
  const privateThinking = 'child-visible-reasoning-private'
  const privateSignature = 'child-signature-private'
  const privateRedacted = 'child-redacted-private'
  const firstBlocks = [
    { type: 'thinking', thinking: privateThinking, signature: privateSignature },
    { type: 'redacted_thinking', data: privateRedacted },
    { type: 'text', text: 'I will inspect the target.' },
    { type: 'tool_use', id: 'call-child-inspect', name: 'inspect', input: { target: 'auth' } },
  ]
  const requests = installQueue([
    jsonResponse(anthropicResponse({
      id: 'msg_child_tools',
      content: firstBlocks,
      stopReason: 'tool_use',
      usage: { input_tokens: 30, output_tokens: 8 },
    }), { headers: { 'request-id': 'req_child_tools' } }),
    jsonResponse(anthropicResponse({
      id: 'msg_child_final',
      content: [{ type: 'text', text: 'child tool loop complete' }],
      usage: { input_tokens: 45, output_tokens: 6 },
    }), { headers: { 'request-id': 'req_child_final' } }),
  ])

  const hookCalls = []
  const inspect = {
    name: 'inspect',
    description: 'Inspect one target.',
    parameters: {
      type: 'object',
      properties: { target: { type: 'string' } },
      required: ['target'],
    },
    async execute({ target }, ctx) {
      hookCalls.push(`execute:${target}:${ctx.depth}:${ctx.agentId}`)
      throw new Error('expected child failure')
    },
  }
  const writeFile = {
    name: 'write_file',
    description: 'Must remain outside the narrow child type.',
    parameters: { type: 'object', properties: {} },
    async execute() { return 'must not execute' },
  }
  const parent = new Agent({
    provider: 'openai',
    apiKey: 'parent-openai-key',
    model: 'parent-openai-model',
    memory: new SlidingWindowMemory(50),
    context: { contextWindow: 32_768, compaction: false },
    tools: [inspect, writeFile],
    hooks: {
      async beforeToolCall(name, args) {
        hookCalls.push(`before:${name}:${args.target}`)
        return true
      },
      afterToolCall(name, args, result) {
        hookCalls.push(`after:${name}:${args.target}:${String(result).includes('expected child failure')}`)
      },
      onError(error, context) {
        hookCalls.push(`error:${context.toolName}:${error.message}`)
      },
    },
    subagents: {
      retry: { maxAttempts: 1, attemptTimeoutMs: null },
      types: [{
        name: 'narrow-spawner',
        description: 'A narrow child that may spawn another child.',
        systemPrompt: 'Use only the delegated tools.',
        tools: ['inspect'],
        canSpawn: true,
        maxRounds: 3,
      }],
      modelAliases: {
        anthropicChild: {
          model: 'claude-child-explicit',
          apiKey: 'child-anthropic-key',
          url: 'https://child.example/v1/messages',
          protocol: 'anthropic-messages',
          protocolOptions: {
            version: 'child-version',
            beta: ['child-beta'],
            thinking: { type: 'adaptive' },
          },
          reasoningEffort: 'medium',
        },
      },
    },
  })

  const forwarded = []
  for (const eventType of [
    'agent.spawn', 'agent.succeeded', 'llm.call', 'tool.call', 'round.start', 'round.end',
  ]) {
    parent.on(eventType, payload => forwarded.push({ eventType, payload }))
  }

  const rendered = await spawn(parent, {
    alias: 'anthropicChild',
    type: 'narrow-spawner',
    description: 'inspect auth through a real child Agent',
    prompt: 'Inspect auth and report after handling the tool result.',
  })

  assert.match(rendered, /^\[agent:narrow-spawner-1 succeeded\]/)
  assert.match(rendered, /child tool loop complete/)
  for (const secret of [privateThinking, privateSignature, privateRedacted, 'child-anthropic-key']) {
    assert.equal(rendered.includes(secret), false)
    assert.equal(JSON.stringify(forwarded).includes(secret), false)
  }

  assert.equal(requests.length, 2)
  for (const request of requests) {
    assert.equal(request.url, 'https://child.example/v1/messages')
    assert.equal(request.headers['x-api-key'], 'child-anthropic-key')
    assert.equal(request.headers['anthropic-version'], 'child-version')
    assert.equal(request.headers['anthropic-beta'], 'child-beta')
    assert.equal(request.body.model, 'claude-child-explicit')
    assert.deepEqual(request.body.output_config, { effort: 'medium' })
    assert.deepEqual(request.body.thinking, { type: 'adaptive' })
  }

  const advertised = new Set(requests[0].body.tools.map(tool => tool.name))
  assert.equal(advertised.has('inspect'), true)
  assert.equal(advertised.has('agent'), true,
    'canSpawn is a capability and must grant agent even for an explicit task-tool list')
  for (const floor of FLOOR_TOOLS) assert.equal(advertised.has(floor), true, `missing floor tool ${floor}`)
  for (const graphTool of GRAPH_TOOLS) assert.equal(advertised.has(graphTool), false)
  assert.equal(advertised.has('write_file'), false)

  const replay = requests[1].body.messages.find(message => message.role === 'assistant')
  assert.deepEqual(replay.content, firstBlocks)
  const resultTurn = requests[1].body.messages.find(message =>
    message.role === 'user' && message.content.some(block => block.type === 'tool_result'))
  assert.deepEqual(resultTurn.content, [{
    type: 'tool_result',
    tool_use_id: 'call-child-inspect',
    content: 'Error executing inspect: expected child failure',
  }])
  assert.equal(hookCalls.length, 4)
  assert.equal(hookCalls[0], 'before:inspect:auth')
  assert.match(hookCalls[1], /^execute:auth:1:agt_/)
  assert.equal(hookCalls[2], 'error:inspect:expected child failure')
  assert.equal(hookCalls[3], 'after:inspect:auth:true')

  const [handle] = finishedHandles(parent)
  assert.equal(handle.state, 'succeeded')
  assert.equal(hookCalls[1], `execute:auth:1:${handle.agentId}`)
  assert.equal(handle.model.protocolTarget.protocol, 'anthropic-messages')
  assert.equal(handle.model.reasoningEffort, 'medium')
  assert.equal(JSON.stringify(handle.toStatus()).includes('child-anthropic-key'), false)

  const childHistory = await handle._child.memory.getMessages()
  const providerTurn = childHistory.find(message => message.provider_state)
  assert.ok(providerTurn)
  assert.equal(providerTurn.provider_state.protocol, 'anthropic-messages')
  assert.deepEqual(providerTurn.provider_state.replay.payload.blocks, firstBlocks)
  assert.equal(reasoningText(providerTurn), privateThinking)
  const parentHistory = await parent.memory.getMessages()
  assert.equal(JSON.stringify(parentHistory).includes(privateSignature), false)
  assert.equal(JSON.stringify(parentHistory).includes(privateRedacted), false)

  const llmEvents = forwarded.filter(event => event.eventType === 'llm.call').map(event => event.payload)
  const toolEvents = forwarded.filter(event => event.eventType === 'tool.call').map(event => event.payload)
  assert.equal(llmEvents.length, 2)
  assert.equal(toolEvents.length, 1)
  assert.equal(new Set(llmEvents.map(event => event.traceId)).size, 1)
  assert.equal(toolEvents[0].traceId, llmEvents[0].traceId)
  for (const event of [...llmEvents, ...toolEvents]) {
    assert.equal(event.agentId, handle.agentId)
    assert.equal(event.agentName, handle.name)
    assert.equal(event.parentAgentId, 'main')
  }
  assert.deepEqual(llmEvents.map(event => event['gen_ai.system']), ['anthropic', 'anthropic'])
  assert.deepEqual(llmEvents.map(event => event['gen_ai.response.request_id']), [
    'req_child_tools',
    'req_child_final',
  ])
  assert.equal(toolEvents[0].name, 'inspect')
  assert.equal(toolEvents[0].ok, false)
  assert.equal(toolEvents[0].errorKind, 'exception')
})
