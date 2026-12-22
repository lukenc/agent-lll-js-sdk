import { readFile } from 'node:fs/promises'
import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'

import { Agent } from '../agent.js'

import {
  createLlmSamplingHandler,
  mcpSamplingToCanonical,
  mcpSamplingToModelRequest,
  modelTurnResultToMcpSamplingResult,
} from './sampling.js'
import {
  createModelTurnResult,
  createNormalizedToolCall,
} from '../model-io/model-result.js'
import { createProviderState } from '../model-io/provider-state.js'
import { TelemetryBus } from '../telemetry.js'

const ORIGINAL_FETCH = globalThis.fetch

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

const TARGET = Object.freeze({
  protocol: 'openai-chat-completions',
  protocolOptions: Object.freeze({ sampling: 'test' }),
})

function samplingParams() {
  return {
    systemPrompt: 'be brief',
    maxTokens: 10000,
    temperature: 0.2,
    stopSequences: ['END'],
    messages: [
      { role: 'user', content: { type: 'text', text: 'who owns billing?' } },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'checking' },
          { type: 'tool_use', id: 't1', name: 'lookup_owner', input: { area: 'billing' } },
        ],
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          toolUseId: 't1',
          content: [{ type: 'text', text: 'Alice' }],
        }],
      },
    ],
    tools: [{
      name: 'lookup_owner',
      description: 'find owner',
      inputSchema: {
        type: 'object',
        properties: { area: { type: 'string' } },
      },
    }],
    toolChoice: { mode: 'auto' },
  }
}

test('MCP sampling request becomes a credential-free ModelRequest with ordered local semantics', () => {
  const canonical = mcpSamplingToCanonical(samplingParams(), {
    model: 'unused',
    maxTokensCap: 4096,
  })
  assert.deepEqual(canonical.generation, {
    maxOutputTokens: 4096,
    temperature: 0.2,
    stopSequences: ['END'],
    toolChoice: 'auto',
  })
  assert.equal(canonical.messages[0].role, 'system')
  assert.equal(canonical.messages[2].tool_calls[0].function.name, 'lookup_owner')
  assert.equal(canonical.messages[3].tool_call_id, 't1')

  const request = mcpSamplingToModelRequest(samplingParams(), {
    model: 'm',
    target: TARGET,
    maxTokensCap: 4096,
  })

  assert.deepEqual(request.instructions, [{
    scope: 'conversation',
    role: 'system',
    content: 'be brief',
  }])
  assert.deepEqual(request.input, [
    { kind: 'message', role: 'user', content: 'who owns billing?' },
    { kind: 'message', role: 'assistant', content: 'checking' },
    {
      kind: 'local_tool_call',
      call: {
        id: 't1',
        name: 'lookup_owner',
        arguments: { area: 'billing' },
        argumentsJson: '{"area":"billing"}',
        executable: true,
      },
    },
    {
      kind: 'local_tool_result',
      result: { callId: 't1', content: 'Alice' },
    },
  ])
  assert.deepEqual(request.tools, [{
    name: 'lookup_owner',
    description: 'find owner',
    inputSchema: {
      type: 'object',
      properties: { area: { type: 'string' } },
    },
  }])
  assert.deepEqual(request.generation, canonical.generation)
  assert.deepEqual(request.target, TARGET)
  for (const forbidden of ['url', 'apiKey', 'messages', 'choices', 'blocks']) {
    assert.equal(Object.hasOwn(request, forbidden), false)
  }
})

test('MCP text and image blocks preserve canonical content semantics', () => {
  const request = mcpSamplingToModelRequest({
    maxTokens: 50,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'what is this' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      ],
    }],
  }, { model: 'm', target: TARGET, maxTokensCap: 4096 })

  assert.deepEqual(request.input, [{
    kind: 'message',
    role: 'user',
    content: [
      { kind: 'text', text: 'what is this' },
      { kind: 'image', url: 'data:image/png;base64,AAAA' },
    ],
  }])
})

test('ModelTurnResult becomes MCP text/tool output without inspecting opaque provider state', () => {
  const state = createProviderState({
    protocol: 'openai-chat-completions',
    replay: { privateReasoning: 'must stay opaque' },
  })
  const call = createNormalizedToolCall({
    id: 'c1',
    name: 'lookup_owner',
    arguments: { area: 'billing' },
  })
  const result = createModelTurnResult({
    items: [
      { kind: 'reasoning', text: 'private chain' },
      { kind: 'message', role: 'assistant', content: 'checking' },
      { kind: 'local_tool_call', call },
    ],
    termination: { kind: 'local_tool_calls', providerReason: 'tool_calls' },
    model: 'real-model',
    providerState: state,
  })

  assert.deepEqual(modelTurnResultToMcpSamplingResult(result, 'fallback'), {
    role: 'assistant',
    model: 'real-model',
    content: [
      { type: 'text', text: 'checking' },
      { type: 'tool_use', id: 'c1', name: 'lookup_owner', input: { area: 'billing' } },
    ],
    stopReason: 'toolUse',
  })

  const cut = createModelTurnResult({
    text: 'hel',
    termination: { kind: 'length', providerReason: 'length' },
    model: null,
  })
  assert.deepEqual(modelTurnResultToMcpSamplingResult(cut, 'fallback'), {
    role: 'assistant',
    model: 'fallback',
    content: { type: 'text', text: 'hel' },
    stopReason: 'maxTokens',
  })

  const stoppedBySequence = createModelTurnResult({
    text: 'done',
    termination: { kind: 'stop', providerReason: 'stop_sequence' },
    model: 'm',
  })
  assert.equal(
    modelTurnResultToMcpSamplingResult(stoppedBySequence, 'fallback').stopReason,
    'stopSequence',
  )
})

test('handler passes endpoint, ProtocolTarget, ModelRequest, signal, and telemetry to invokeModel', async () => {
  const calls = []
  const controller = new AbortController()
  const telemetry = { ctx: { operationName: 'mcp.sampling' } }
  const handler = createLlmSamplingHandler({
    url: 'http://llm',
    apiKey: 'k',
    model: 'm',
    target: TARGET,
    telemetry: (_params, ctx) => {
      assert.equal(ctx.requestId, 7)
      return telemetry
    },
    invoke: async request => {
      calls.push(request)
      return createModelTurnResult({
        text: 'ok',
        termination: { kind: 'stop', providerReason: 'stop' },
        model: 'm-real',
      })
    },
    approve: params => params.messages[0].content.text !== 'deny me',
  })

  assert.equal(handler.supportsTools, true)
  const ok = await handler({
    maxTokens: 5,
    messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }],
  }, { signal: controller.signal, requestId: 7 })
  assert.equal(ok.content.text, 'ok')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].endpoint, { url: 'http://llm', apiKey: 'k' })
  assert.strictEqual(calls[0].target, TARGET)
  assert.deepEqual(calls[0].request.target, TARGET)
  assert.strictEqual(calls[0].signal, controller.signal)
  assert.strictEqual(calls[0].telemetry, telemetry)
  assert.deepEqual(calls[0].runtime, { mcpSampling: true })
  assert.equal(Object.hasOwn(calls[0].request, 'messages'), false)

  await assert.rejects(handler({
    maxTokens: 5,
    messages: [{ role: 'user', content: { type: 'text', text: 'deny me' } }],
  }), error => error.code === -1 && /rejected/.test(error.message))
  assert.equal(calls.length, 1)
})

test('default OpenAI adapter preserves sampling request bytes, tool use, reasoning privacy, errors, and telemetry name', async () => {
  const requests = []
  const bus = new TelemetryBus()
  const events = []
  bus.on('llm.call', event => events.push(event))
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), ...init })
    return new Response(JSON.stringify({
      model: 'm-real',
      choices: [{
        message: {
          content: 'checking',
          reasoning_content: 'private chain',
          tool_calls: [{
            id: 'c1',
            type: 'function',
            function: { name: 'lookup_owner', arguments: '{"area":"billing"}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 12, completion_tokens: 3 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const handler = createLlmSamplingHandler({
    url: 'https://api.openai.com/v1/chat/completions',
    apiKey: 'k',
    model: 'm',
    temperature: 0.2,
    maxTokensCap: 64,
    telemetry: {
      ctx: {
        traceId: 'a'.repeat(32),
        parentSpanId: 'b'.repeat(16),
        operationName: 'mcp.sampling',
        bus,
      },
    },
  })
  const result = await handler({
    systemPrompt: 'be brief',
    maxTokens: 50,
    stopSequences: ['END'],
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'what is this' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      ],
    }],
    tools: [{
      name: 'lookup_owner',
      description: 'find owner',
      inputSchema: { type: 'object', properties: { area: { type: 'string' } } },
    }],
    toolChoice: { mode: 'auto' },
  })

  assert.deepEqual(result, {
    role: 'assistant',
    model: 'm-real',
    content: [
      { type: 'text', text: 'checking' },
      { type: 'tool_use', id: 'c1', name: 'lookup_owner', input: { area: 'billing' } },
    ],
    stopReason: 'toolUse',
  })
  assert.equal(JSON.stringify(result).includes('private chain'), false)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].body, '{"model":"m","messages":[{"role":"system","content":"be brief"},{"role":"user","content":[{"type":"text","text":"what is this"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]}],"max_tokens":50,"temperature":0.2,"stop":["END"],"tools":[{"type":"function","function":{"name":"lookup_owner","description":"find owner","parameters":{"type":"object","properties":{"area":{"type":"string"}}}}}],"tool_choice":"auto","stream":false}')
  assert.equal(events.length, 1)
  assert.equal(events[0]['gen_ai.operation.name'], 'mcp.sampling')
  assert.equal(events[0]['gen_ai.request.max_tokens'], 50)
  assert.equal(events[0]['gen_ai.response.finish_reasons'][0], 'tool_calls')

  globalThis.fetch = async () => new Response('provider failed', { status: 400 })
  await assert.rejects(handler({
    maxTokens: 5,
    messages: [{ role: 'user', content: { type: 'text', text: 'fail' } }],
  }), error => error.status === 400 && error.body === 'provider failed')
})

function anthropicSamplingAgent(overrides = {}) {
  return new Agent({
    provider: 'anthropic',
    url: 'https://sampling.anthropic.test/v1/messages',
    apiKey: 'agent-anthropic-key',
    model: 'claude-agent-sampling',
    protocol: 'anthropic-messages',
    anthropicVersion: '2026-10-21-sampling',
    anthropicBeta: ['sampling-tools-2026', 'sampling-images-2026'],
    mcpServers: {
      mcpServers: {
        samplingFixture: {
          url: 'https://mcp.invalid/sampling',
          disabled: true,
        },
      },
    },
    mcp: {
      sampling: true,
      resourceTools: false,
      ...(overrides.mcp ?? {}),
    },
    ...overrides.agent,
  })
}

function agentSamplingHandler(agent) {
  const handler = agent.mcp?._options?.clientOptions?.sampling
  assert.equal(typeof handler, 'function', 'Agent must install its MCP sampling handler')
  assert.equal(handler.supportsTools, true)
  return handler
}

function anthropicSamplingResponse({
  id = 'msg_sampling',
  model = 'claude-sampled',
  content = [{ type: 'text', text: 'done' }],
  stopReason = 'end_turn',
  stopSequence = null,
  usage = { input_tokens: 4, output_tokens: 2 },
} = {}) {
  return {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: stopSequence,
    usage,
  }
}

// Validates: Requirements 12.9, 16.7, 19.5, 19.21
// The Agent owns endpoint/model/target derivation. MCP sampling only translates
// MCP semantic blocks to ModelRequest and normalized ModelTurnResult back.
test('Agent-derived Anthropic MCP sampling keeps images/tools semantic and provider state private', async () => {
  const requests = []
  const events = []
  const privateThinking = 'sampling-private-thinking'
  const privateSignature = 'sampling-private-signature'
  const privateRedacted = 'sampling-private-redacted'
  const privateUnknown = 'sampling-private-unknown'

  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), ...init })
    return new Response(JSON.stringify(anthropicSamplingResponse({
      id: 'msg_sampling_tool',
      model: 'claude-sampled-tool',
      content: [
        { type: 'thinking', thinking: privateThinking, signature: privateSignature },
        { type: 'redacted_thinking', data: privateRedacted },
        { type: 'future_private_block', payload: privateUnknown },
        { type: 'text', text: 'checking owner' },
        {
          type: 'tool_use',
          id: 'toolu_sampling_owner',
          name: 'lookup_owner',
          input: { area: 'billing' },
        },
      ],
      stopReason: 'tool_use',
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 3,
        output_tokens: 7,
        output_tokens_details: { thinking_tokens: 4 },
      },
    })), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'request-id': 'req_sampling_anthropic',
      },
    })
  }

  const agent = anthropicSamplingAgent()
  agent.on('llm.call', event => events.push(event))
  const handler = agentSamplingHandler(agent)

  try {
    const result = await agent._runWithSession(() => handler({
      systemPrompt: 'Use the supplied evidence.',
      maxTokens: 321,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Who owns this chart?' },
            { type: 'image', mimeType: 'image/png', data: 'AAAA' },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'I will inspect the prior result.' },
            {
              type: 'tool_use',
              id: 'toolu_prior',
              name: 'lookup_owner',
              input: { area: 'platform' },
            },
          ],
        },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            toolUseId: 'toolu_prior',
            content: [
              { type: 'text', text: 'The highlighted team is Billing.' },
              { type: 'image', mimeType: 'image/webp', data: 'BBBB' },
            ],
          }],
        },
      ],
      tools: [{
        name: 'lookup_owner',
        description: 'Find the owner for one area.',
        inputSchema: {
          type: 'object',
          properties: { area: { type: 'string' } },
          required: ['area'],
        },
      }],
      toolChoice: { mode: 'required' },
    }))

    assert.deepEqual(result, {
      role: 'assistant',
      model: 'claude-sampled-tool',
      content: [
        { type: 'text', text: 'checking owner' },
        {
          type: 'tool_use',
          id: 'toolu_sampling_owner',
          name: 'lookup_owner',
          input: { area: 'billing' },
        },
      ],
      stopReason: 'toolUse',
    })

    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://sampling.anthropic.test/v1/messages')
    assert.deepEqual(requests[0].headers, {
      'Content-Type': 'application/json',
      'x-api-key': 'agent-anthropic-key',
      'anthropic-version': '2026-10-21-sampling',
      'anthropic-beta': 'sampling-tools-2026,sampling-images-2026',
    })
    const body = JSON.parse(requests[0].body)
    assert.deepEqual(body, {
      model: 'claude-agent-sampling',
      max_tokens: 321,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Who owns this chart?' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
            },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'I will inspect the prior result.' },
            {
              type: 'tool_use',
              id: 'toolu_prior',
              name: 'lookup_owner',
              input: { area: 'platform' },
            },
          ],
        },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_prior',
            content: [
              { type: 'text', text: 'The highlighted team is Billing.' },
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/webp', data: 'BBBB' },
              },
            ],
          }],
        },
      ],
      system: [{ type: 'text', text: 'Use the supplied evidence.' }],
      tools: [{
        name: 'lookup_owner',
        description: 'Find the owner for one area.',
        input_schema: {
          type: 'object',
          properties: { area: { type: 'string' } },
          required: ['area'],
        },
      }],
    })
    assert.equal(Object.hasOwn(body, 'temperature'), false)
    assert.equal(Object.hasOwn(body, 'tool_choice'), false)
    assert.equal(Object.hasOwn(body, 'stop'), false)
    assert.equal(Object.hasOwn(requests[0].headers, 'Authorization'), false)

    assert.equal(events.length, 1)
    const event = events[0]
    assert.equal(event['gen_ai.system'], 'anthropic')
    assert.equal(event['gen_ai.operation.name'], 'mcp.sampling')
    assert.equal(event['gen_ai.request.model'], 'claude-agent-sampling')
    assert.equal(event['gen_ai.response.model'], 'claude-sampled-tool')
    assert.deepEqual(event['gen_ai.response.finish_reasons'], ['local_tool_calls'])
    assert.equal(event['gen_ai.usage.input_tokens'], 15)
    assert.equal(event['gen_ai.usage.output_tokens'], 7)
    assert.equal(event['gen_ai.usage.cached_tokens'], 3)
    assert.equal(event['gen_ai.usage.reasoning_tokens'], 4)
    assert.equal(event['gen_ai.response.request_id'], 'req_sampling_anthropic')
    assert.equal(agent.getLastRunMetrics().usage.input_tokens, 15)
    assert.equal(agent.getLastRunMetrics().usage.output_tokens, 7)

    const publicResult = JSON.stringify(result)
    for (const secret of [privateThinking, privateSignature, privateRedacted, privateUnknown]) {
      assert.equal(publicResult.includes(secret), false)
    }
  } finally {
    await agent.closeMCPClients()
  }
})

// Validates: Requirements 12.9, 16.7, 19.5, 19.21
test('Anthropic MCP sampling maps normalized termination and contains invalid tool arguments', async () => {
  const responses = [
    anthropicSamplingResponse({
      id: 'msg_invalid_tool',
      content: [{
        type: 'tool_use',
        id: 'toolu_invalid',
        name: 'lookup_owner',
        input: '{"area":"billing"}',
      }],
      stopReason: 'tool_use',
    }),
    anthropicSamplingResponse({ stopReason: 'end_turn' }),
    anthropicSamplingResponse({ stopReason: 'stop_sequence', stopSequence: 'END' }),
    anthropicSamplingResponse({ stopReason: 'max_tokens' }),
    anthropicSamplingResponse({ stopReason: 'model_context_window_exceeded' }),
  ]
  globalThis.fetch = async () => new Response(JSON.stringify(responses.shift()), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

  const agent = anthropicSamplingAgent()
  const handler = agentSamplingHandler(agent)
  const params = {
    maxTokens: 20,
    messages: [{ role: 'user', content: { type: 'text', text: 'continue' } }],
    tools: [{
      name: 'lookup_owner',
      inputSchema: { type: 'object', properties: { area: { type: 'string' } } },
    }],
  }

  try {
    const invalid = await handler(params)
    assert.deepEqual(invalid, {
      role: 'assistant',
      model: 'claude-sampled',
      content: [{
        type: 'tool_use',
        id: 'toolu_invalid',
        name: 'lookup_owner',
        input: {},
      }],
      stopReason: 'toolUse',
    })
    assert.equal(JSON.stringify(invalid).includes('{\\"area\\"'), false)

    assert.equal((await handler(params)).stopReason, 'endTurn')
    assert.equal((await handler(params)).stopReason, 'stopSequence')
    assert.equal((await handler(params)).stopReason, 'maxTokens')
    assert.equal((await handler(params)).stopReason, 'maxTokens')
    assert.equal(responses.length, 0)
  } finally {
    await agent.closeMCPClients()
  }
})

// The Agent-level approve callback and AbortSignal remain outside the adapter;
// both must stop dispatch before any Anthropic HTTP request is attempted.
test('Agent-derived Anthropic MCP sampling preserves approval and cancellation gates', async () => {
  let dispatches = 0
  globalThis.fetch = async () => {
    dispatches += 1
    return new Response(JSON.stringify(anthropicSamplingResponse()), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const agent = anthropicSamplingAgent({
    mcp: {
      approveSampling: params => params.systemPrompt !== 'deny sampling',
    },
  })
  const handler = agentSamplingHandler(agent)

  try {
    await assert.rejects(handler({
      systemPrompt: 'deny sampling',
      maxTokens: 5,
      messages: [{ role: 'user', content: { type: 'text', text: 'blocked' } }],
    }), error => error.code === -1 && /rejected/.test(error.message))
    assert.equal(dispatches, 0)

    const controller = new AbortController()
    controller.abort(new Error('cancel sampling'))
    await assert.rejects(handler({
      systemPrompt: 'allowed',
      maxTokens: 5,
      messages: [{ role: 'user', content: { type: 'text', text: 'cancelled' } }],
    }, { signal: controller.signal }), error => error?.name === 'AbortError')
    assert.equal(dispatches, 0)
  } finally {
    await agent.closeMCPClients()
  }
})

// The overlap between MCP and Anthropic block vocabulary (for example
// tool_use) is semantic. Supplier headers, body keys, replay internals, and
// named-SSE lifecycle parsing must remain in the selected adapter.
test('MCP sampling source contains no Anthropic wire or ProviderState parser', async () => {
  const source = await readFile(new URL('./sampling.js', import.meta.url), 'utf8')
  const forbidden = [
    /protocols\/anthropic/,
    /anthropic-version/,
    /anthropic-beta/,
    /x-api-key/,
    /input_schema/,
    /stop_reason/,
    /content_block_(?:start|delta|stop)/,
    /message_(?:start|delta|stop)/,
    /provider_state/,
    /prefixDigest/,
    /redacted_thinking/,
  ]
  for (const pattern of forbidden) {
    assert.doesNotMatch(source, pattern)
  }
})