import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { Agent } from './agent.js'
import { SlidingWindowMemory } from './memory.js'
import { defineTool } from './tool.js'

const ORIGINAL_FETCH = globalThis.fetch
const ORIGINAL_WINDOW_DESCRIPTOR = Object.getOwnPropertyDescriptor(globalThis, 'window')

function restoreWindow() {
  if (ORIGINAL_WINDOW_DESCRIPTOR) {
    Object.defineProperty(globalThis, 'window', ORIGINAL_WINDOW_DESCRIPTOR)
  } else {
    delete globalThis.window
  }
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
  restoreWindow()
})

function jsonResponse(value, { headers = {} } = {}) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function anthropicResponse(text, overrides = {}) {
  return {
    id: 'msg_agent_sync',
    type: 'message',
    role: 'assistant',
    model: 'claude-agent-result',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 9, output_tokens: 4 },
    ...overrides,
  }
}

function namedSseResponse(records) {
  const source = records.map(({ event, data }) => [
    `event: ${event}`,
    `data: ${JSON.stringify({ type: event, ...data })}`,
    '',
  ].join('\n')).join('\n') + '\n'
  return new Response(source, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function anthropicStreamRecords(text) {
  return [
    {
      event: 'message_start',
      data: {
        message: {
          id: 'msg_agent_stream',
          type: 'message',
          role: 'assistant',
          model: 'claude-agent-stream-result',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 11, output_tokens: 0 },
        },
      },
    },
    {
      event: 'content_block_start',
      data: { index: 0, content_block: { type: 'text', text: '' } },
    },
    {
      event: 'content_block_delta',
      data: { index: 0, delta: { type: 'text_delta', text } },
    },
    { event: 'content_block_stop', data: { index: 0 } },
    {
      event: 'message_delta',
      data: {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 5 },
      },
    },
    { event: 'message_stop', data: {} },
  ]
}

function openAIResponse(text) {
  return {
    id: 'chatcmpl-agent-default',
    model: 'openai-compatible-result',
    choices: [{
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: text },
    }],
    usage: { prompt_tokens: 8, completion_tokens: 2 },
  }
}

function openAIStreamResponse(text) {
  const records = [
    `data: ${JSON.stringify({
      model: 'openai-compatible-result',
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    })}`,
    `data: ${JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 8, completion_tokens: 2 },
    })}`,
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}`,
    'data: [DONE]',
  ]
  return new Response(`${records.join('\n\n')}\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function makeAgent(options = {}) {
  return new Agent({
    provider: 'openai',
    apiKey: 'agent-main-key',
    model: 'agent-main-model',
    memory: new SlidingWindowMemory(20),
    maxRounds: 2,
    context: { contextWindow: 16_384, compaction: false },
    ...options,
  })
}

// Validates: Requirements 1.1, 1.4, 20.8, 20.9, 20.10
describe('Agent main and sidecar protocol target construction', () => {
  it('maps generic and convenience options into independent credential-free frozen targets', () => {
    const mainBeta = [' main-beta ', 'main-beta']
    const mainThinking = { type: 'adaptive', display: 'summarized' }
    const simpleBeta = ['side-beta']
    const simpleThinking = { type: 'disabled' }
    const agent = makeAgent({
      provider: 'anthropic',
      apiKey: 'main-secret',
      model: 'claude-main',
      protocol: 'anthropic-messages',
      protocolOptions: {
        version: '2026-10-21',
        beta: ['main-beta'],
        thinking: { display: 'summarized', type: 'adaptive' },
      },
      anthropicVersion: ' 2026-10-21 ',
      anthropicBeta: mainBeta,
      anthropicThinking: mainThinking,
      simpleProvider: 'anthropic',
      simpleUrl: 'https://sidecar.example/v1/messages',
      simpleApiKey: 'side-secret',
      simpleModel: 'claude-side',
      simpleProtocol: 'anthropic-messages',
      simpleProtocolOptions: {
        version: '2027-01-01',
        beta: ['side-beta'],
        thinking: { type: 'disabled' },
      },
      simpleAnthropicVersion: '2027-01-01',
      simpleAnthropicBeta: simpleBeta,
      simpleAnthropicThinking: simpleThinking,
    })

    mainBeta.push('caller-mutation')
    mainThinking.type = 'disabled'
    simpleBeta.push('caller-mutation')
    simpleThinking.type = 'adaptive'

    assert.equal(agent.url, 'https://api.anthropic.com/v1/messages')
    assert.equal(agent.apiKey, 'main-secret')
    assert.equal(agent.model, 'claude-main')
    assert.equal(agent.simpleUrl, 'https://sidecar.example/v1/messages')
    assert.equal(agent.simpleApiKey, 'side-secret')
    assert.equal(agent.simpleModel, 'claude-side')
    assert.deepEqual(agent.mainTarget, {
      protocol: 'anthropic-messages',
      protocolOptions: {
        version: '2026-10-21',
        beta: ['main-beta'],
        thinking: { type: 'adaptive', display: 'summarized' },
      },
    })
    assert.deepEqual(agent.simpleTarget, {
      protocol: 'anthropic-messages',
      protocolOptions: {
        version: '2027-01-01',
        beta: ['side-beta'],
        thinking: { type: 'disabled' },
      },
    })

    for (const target of [agent.mainTarget, agent.simpleTarget]) {
      assert.equal(Object.isFrozen(target), true)
      assert.equal(Object.isFrozen(target.protocolOptions), true)
      assert.equal(Object.isFrozen(target.protocolOptions.beta), true)
      assert.equal(Object.isFrozen(target.protocolOptions.thinking), true)
      assert.deepEqual(Object.keys(target), ['protocol', 'protocolOptions'])
      assert.equal('url' in target, false)
      assert.equal('apiKey' in target, false)
      assert.equal('model' in target, false)
    }
    assert.equal(JSON.stringify(agent.mainTarget).includes('main-secret'), false)
    assert.equal(JSON.stringify(agent.simpleTarget).includes('side-secret'), false)
  })

  it('rejects invalid protocols and conflicting main or sidecar aliases before HTTP', () => {
    let dispatches = 0
    globalThis.fetch = async () => {
      dispatches++
      throw new Error('must not dispatch')
    }

    assert.throws(
      () => makeAgent({ protocol: 'openai-responses-preview' }),
      error => error instanceof TypeError
        && error.message.includes('openai-responses-preview')
        && error.message.includes('openai-chat-completions')
        && error.message.includes('anthropic-messages')
        && error.message.includes('openai-responses'),
    )
    assert.throws(
      () => makeAgent({
        protocol: 'anthropic-messages',
        protocolOptions: { version: '2026-10-21' },
        anthropicVersion: '2027-01-01',
      }),
      /protocolOptions\.version conflicts with anthropicVersion/,
    )
    assert.throws(
      () => makeAgent({
        protocol: 'anthropic-messages',
        simpleProtocolOptions: { beta: ['side-a'] },
        simpleAnthropicBeta: ['side-b'],
      }),
      /protocolOptions\.beta conflicts with anthropicBeta/,
    )
    assert.equal(dispatches, 0)
  })
})

// Validates: Requirements 1.3, 1.8, 12.1, 20.8-20.10
describe('Agent Anthropic non-stream target wiring', () => {
  it('uses the selected main target and endpoint for chat without supplier-shape control flow', async () => {
    const requests = []
    globalThis.fetch = async (url, init) => {
      requests.push({ url, ...init, body: JSON.parse(init.body) })
      return jsonResponse(anthropicResponse('anthropic sync answer'), {
        headers: { 'request-id': 'req_agent_sync' },
      })
    }

    const agent = makeAgent({
      provider: 'anthropic',
      apiKey: 'anthropic-sync-key',
      model: 'claude-sync',
      systemPrompt: 'Answer from the configured target.',
      protocol: 'anthropic-messages',
      protocolOptions: {
        version: '2026-10-21',
        beta: ['agent-beta'],
        thinking: { type: 'adaptive', display: 'summarized' },
      },
      anthropicVersion: '2026-10-21',
      anthropicBeta: ' agent-beta ',
      anthropicThinking: { display: 'summarized', type: 'adaptive' },
      reasoningEffort: 'high',
      context: {
        contextWindow: 16_384,
        maxOutputTokens: 3072,
        compaction: false,
      },
    })

    assert.equal(await agent.chat('hello Claude'), 'anthropic sync answer')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://api.anthropic.com/v1/messages')
    assert.equal(requests[0].method, 'POST')
    assert.deepEqual(requests[0].headers, {
      'Content-Type': 'application/json',
      'x-api-key': 'anthropic-sync-key',
      'anthropic-version': '2026-10-21',
      'anthropic-beta': 'agent-beta',
    })
    assert.deepEqual(requests[0].body, {
      model: 'claude-sync',
      max_tokens: 3072,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'hello Claude' }],
      }],
      system: [{ type: 'text', text: 'Answer from the configured target.' }],
      output_config: { effort: 'high' },
      thinking: { type: 'adaptive', display: 'summarized' },
    })
    for (const forbidden of [
      'temperature',
      'top_p',
      'top_k',
      'reasoning_effort',
      'stream_options',
      'effort',
    ]) {
      assert.equal(Object.hasOwn(requests[0].body, forbidden), false)
    }
    assert.equal(Object.hasOwn(requests[0].headers, 'Authorization'), false)
    assert.equal(
      Object.hasOwn(requests[0].headers, 'anthropic-dangerous-direct-browser-access'),
      false,
    )
  })
})

// Validates: Requirements 1.3, 12.2, 20.8-20.10
describe('Agent Anthropic stream target wiring', () => {
  it('uses the selected target for stream and adds direct-browser access only with browser Origin', async () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { location: { origin: 'https://app.example' } },
    })
    const requests = []
    globalThis.fetch = async (url, init) => {
      requests.push({ url, ...init, body: JSON.parse(init.body) })
      return namedSseResponse(anthropicStreamRecords('anthropic stream answer'))
    }

    const agent = makeAgent({
      provider: 'openai',
      url: 'https://gateway.example/v1/messages',
      apiKey: 'anthropic-stream-key',
      model: 'claude-stream',
      protocol: 'anthropic-messages',
      anthropicVersion: '2027-01-01',
      anthropicBeta: ['stream-beta', 'stream-beta'],
      anthropicThinking: { type: 'disabled' },
      reasoningEffort: 'medium',
      context: {
        contextWindow: 16_384,
        maxOutputTokens: 2048,
        compaction: false,
      },
    })

    const events = []
    for await (const event of agent.stream('stream this')) events.push(event)

    assert.deepEqual(events, [
      { type: 'delta', content: 'anthropic stream answer' },
      { type: 'done', content: 'anthropic stream answer', stopReason: 'completed' },
    ])
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://gateway.example/v1/messages')
    assert.deepEqual(requests[0].headers, {
      'Content-Type': 'application/json',
      'x-api-key': 'anthropic-stream-key',
      'anthropic-version': '2027-01-01',
      'anthropic-beta': 'stream-beta',
      'anthropic-dangerous-direct-browser-access': 'true',
    })
    assert.equal(requests[0].body.model, 'claude-stream')
    assert.equal(requests[0].body.max_tokens, 2048)
    assert.equal(requests[0].body.stream, true)
    assert.deepEqual(requests[0].body.output_config, { effort: 'medium' })
    assert.deepEqual(requests[0].body.thinking, { type: 'disabled' })
    assert.equal(Object.hasOwn(requests[0].body, 'temperature'), false)
    assert.equal(Object.hasOwn(requests[0].body, 'reasoning_effort'), false)
    assert.equal(Object.hasOwn(requests[0].body, 'stream_options'), false)
  })
})

// Validates: Requirements 1.9, 12.1, 12.2
describe('Agent default OpenAI target parity', () => {
  it('keeps OpenAI wire behavior when an Anthropic provider URL is selected without a protocol', async () => {
    const requests = []
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      requests.push({ url, ...init, body })
      return body.stream
        ? openAIStreamResponse('default stream answer')
        : jsonResponse(openAIResponse('default sync answer'))
    }

    const syncAgent = makeAgent({
      provider: 'anthropic',
      apiKey: 'default-sync-key',
      model: 'openai-compatible-sync',
    })
    const streamAgent = makeAgent({
      provider: 'anthropic',
      apiKey: 'default-stream-key',
      model: 'openai-compatible-stream',
    })

    assert.equal(syncAgent.mainTarget.protocol, 'openai-chat-completions')
    assert.equal(streamAgent.mainTarget.protocol, 'openai-chat-completions')
    assert.equal(await syncAgent.chat('default sync'), 'default sync answer')
    const streamEvents = []
    for await (const event of streamAgent.stream('default stream')) streamEvents.push(event)
    assert.deepEqual(streamEvents, [
      { type: 'delta', content: 'default stream answer' },
      { type: 'done', content: 'default stream answer', stopReason: 'completed' },
    ])

    assert.equal(requests.length, 2)
    assert.deepEqual(requests.map(request => request.url), [
      'https://api.anthropic.com/v1/messages',
      'https://api.anthropic.com/v1/messages',
    ])
    assert.deepEqual(requests[0].headers, {
      'Content-Type': 'application/json',
      Authorization: 'Bearer default-sync-key',
    })
    assert.deepEqual(requests[0].body, {
      model: 'openai-compatible-sync',
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'default sync' },
      ],
      temperature: 0.6,
      stream: false,
    })
    assert.deepEqual(requests[1].headers, {
      'Content-Type': 'application/json',
      Authorization: 'Bearer default-stream-key',
    })
    assert.deepEqual(requests[1].body, {
      model: 'openai-compatible-stream',
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'default stream' },
      ],
      temperature: 0.6,
      stream: true,
      stream_options: { include_usage: true },
    })
    for (const request of requests) {
      assert.equal(Object.hasOwn(request.headers, 'x-api-key'), false)
      assert.equal(Object.hasOwn(request.headers, 'anthropic-version'), false)
    }
  })
})

function anthropicToolStreamRecords(blocks, { stopReason = 'tool_use', id = 'msg_agent_tools' } = {}) {
  const records = [{
    event: 'message_start',
    data: {
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: 'claude-agent-tools-result',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 17, output_tokens: 0 },
      },
    },
  }]

  for (let index = 0; index < blocks.length; index++) {
    const { partialJson, ...contentBlock } = blocks[index]
    records.push({
      event: 'content_block_start',
      data: { index, content_block: contentBlock },
    })
    if (partialJson !== undefined) {
      const fragments = Array.isArray(partialJson) ? partialJson : [partialJson]
      for (const partial_json of fragments) {
        records.push({
          event: 'content_block_delta',
          data: { index, delta: { type: 'input_json_delta', partial_json } },
        })
      }
    }
    records.push({ event: 'content_block_stop', data: { index } })
  }

  records.push({
    event: 'message_delta',
    data: {
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 13 },
    },
  })
  records.push({ event: 'message_stop', data: {} })
  return records
}

// Validates: Requirements 4.4, 4.5, 4.11, 4.12, 19.13, 19.14, 19.22
describe('Agent Anthropic local tool execution and invalid-arguments recovery', () => {
  it('sync executes only valid parallel local calls, pairs invalid calls, and repairs next round', async () => {
    const requests = []
    const invalidSentinel = 'must-not-reach-tool-execute'
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      requests.push(body)
      if (requests.length === 1) {
        return jsonResponse(anthropicResponse('', {
          id: 'msg_agent_sync_tools',
          content: [
            { type: 'future_block', payload: { ignored: true } },
            { type: 'server_tool_use', id: 'server-1', name: 'web_search', input: { q: 'opaque' } },
            { type: 'tool_use', id: 'call-valid-1', name: 'lookup', input: { q: 'first' } },
            { type: 'tool_use', id: 'call-invalid', name: 'lookup', input: `{"q":"${invalidSentinel}"}` },
            { type: 'tool_use', id: 'call-valid-2', name: 'lookup', input: { q: 'second' } },
          ],
          stop_reason: 'tool_use',
        }))
      }
      return jsonResponse(anthropicResponse('sync repaired', { id: 'msg_agent_sync_repaired' }))
    }

    const order = []
    const telemetry = []
    const spillStore = {
      async saveText({ callId }) {
        order.push(`spill:${callId}`)
        return {
          locator: `spill://agent/${callId}`,
          bytes: 900,
          retrievalHint: 'read later',
        }
      },
    }
    const agent = makeAgent({
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      model: 'claude-tool-sync',
      maxRounds: 3,
      tools: [defineTool({
        name: 'lookup',
        description: 'Look up one value',
        parameters: {
          type: 'object',
          properties: { q: { type: 'string' } },
          required: ['q'],
        },
        execute: async ({ q }) => {
          order.push(`execute:${q}`)
          return q === 'first' ? 'x'.repeat(900) : `value:${q}`
        },
      })],
      hooks: {
        beforeToolCall: async (_name, { q }) => {
          order.push(`before:${q}`)
          return true
        },
        afterToolCall: (_name, args, result) => {
          order.push(`after:${args.q ?? 'invalid'}:${String(result).includes(invalidSentinel)}`)
        },
      },
      spill: { maxToolResultBytes: 400, store: spillStore },
    })
    agent.on('tool.call', event => telemetry.push(event))

    assert.equal(await agent.chat('run the parallel lookups'), 'sync repaired')
    assert.deepEqual(order, [
      'before:first',
      'execute:first',
      'after:first:false',
      'spill:call-valid-1',
      'after:invalid:false',
      'before:second',
      'execute:second',
      'after:second:false',
    ])
    assert.deepEqual(telemetry.map(event => ({
      name: event.name,
      ok: event.ok,
      errorKind: event.errorKind,
      arguments: event.arguments,
    })), [
      { name: 'lookup', ok: true, errorKind: undefined, arguments: { q: 'first' } },
      { name: 'lookup', ok: false, errorKind: 'invalid_arguments', arguments: {} },
      { name: 'lookup', ok: true, errorKind: undefined, arguments: { q: 'second' } },
    ])

    assert.equal(requests.length, 2)
    const replay = requests[1].messages.find(message => message.role === 'assistant')
    assert.deepEqual(replay.content.map(block => block.type), [
      'future_block',
      'server_tool_use',
      'tool_use',
      'tool_use',
      'tool_use',
    ])
    const resultTurn = requests[1].messages.find(message =>
      message.role === 'user' && message.content.some(block => block.type === 'tool_result'))
    const results = resultTurn.content.filter(block => block.type === 'tool_result')
    assert.deepEqual(results.map(block => block.tool_use_id), [
      'call-valid-1',
      'call-invalid',
      'call-valid-2',
    ])
    assert.equal(results[0].content.includes('spill://agent/call-valid-1'), true)
    assert.match(results[1].content, /invalid arguments/)
    assert.equal(results[1].content.includes(invalidSentinel), false)
    assert.equal(results[2].content, 'value:second')

    const history = await agent.memory.getMessages()
    const assistantIndex = history.findIndex(message =>
      message.role === 'assistant' && Array.isArray(message.tool_calls))
    assert.deepEqual(
      history.slice(assistantIndex, assistantIndex + 4).map(message =>
        message.role === 'tool' ? `${message.role}:${message.tool_call_id}` : message.role),
      ['assistant', 'tool:call-valid-1', 'tool:call-invalid', 'tool:call-valid-2'],
    )
    assert.deepEqual(history[assistantIndex].tool_calls.map(call => call.id), [
      'call-valid-1',
      'call-invalid',
      'call-valid-2',
    ])
  })

  // Validates: Requirements 4.4, 4.5, 4.11, 4.12, 6.9, 19.13, 19.14, 19.22
  it('stream skips malformed, non-object, opaque, and server-like items while preserving call order and correction', async () => {
    const requests = []
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      requests.push(body)
      if (requests.length === 1) {
        return namedSseResponse(anthropicToolStreamRecords([
          { type: 'future_block', future: true },
          { type: 'server_tool_use', id: 'server-stream', name: 'web_search', input: { q: 'opaque' } },
          { type: 'tool_use', id: 'call-stream-1', name: 'lookup', input: {}, partialJson: ['{"q":', '"first"}'] },
          { type: 'tool_use', id: 'call-truncated', name: 'lookup', input: {}, partialJson: '{"q":' },
          { type: 'tool_use', id: 'call-non-object', name: 'lookup', input: {}, partialJson: '["not-an-object"]' },
          { type: 'tool_use', id: 'call-stream-2', name: 'lookup', input: {}, partialJson: '{"q":"second"}' },
        ]))
      }
      return namedSseResponse(anthropicStreamRecords('stream repaired'))
    }

    const executions = []
    const before = []
    const after = []
    const telemetry = []
    const agent = makeAgent({
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      model: 'claude-tool-stream',
      maxRounds: 3,
      tools: [defineTool({
        name: 'lookup',
        description: 'Look up one value',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
        execute: async ({ q }) => {
          executions.push(q)
          return `value:${q}`
        },
      })],
      hooks: {
        beforeToolCall: async (_name, args) => {
          before.push(args)
          return true
        },
        afterToolCall: (_name, args, result) => after.push({ args, result }),
      },
    })
    agent.on('tool.call', event => telemetry.push(event))

    const events = []
    for await (const event of agent.stream('stream the parallel lookups')) events.push(event)

    assert.deepEqual(executions, ['first', 'second'])
    assert.deepEqual(before, [{ q: 'first' }, { q: 'second' }])
    assert.deepEqual(after.map(entry => entry.args), [
      { q: 'first' },
      {},
      {},
      { q: 'second' },
    ])
    assert.match(after[1].result, /invalid arguments/)
    assert.match(after[2].result, /invalid arguments/)
    assert.deepEqual(telemetry.map(event => event.errorKind), [
      undefined,
      'invalid_arguments',
      'invalid_arguments',
      undefined,
    ])
    assert.deepEqual(telemetry.map(event => event.arguments), [
      { q: 'first' },
      {},
      {},
      { q: 'second' },
    ])

    assert.deepEqual(
      events.filter(event => event.type === 'tool_start').map(event => event.arguments),
      [{ q: 'first' }, {}, {}, { q: 'second' }],
    )
    const toolEnds = events.filter(event => event.type === 'tool_end')
    assert.deepEqual(toolEnds.map(event => event.name), ['lookup', 'lookup', 'lookup', 'lookup'])
    assert.match(toolEnds[1].result, /invalid arguments/)
    assert.match(toolEnds[2].result, /invalid arguments/)
    assert.deepEqual(events.filter(event => event.type === 'done'), [{
      type: 'done',
      content: 'stream repaired',
      stopReason: 'completed',
    }])

    assert.equal(requests.length, 2)
    const replay = requests[1].messages.find(message => message.role === 'assistant')
    assert.deepEqual(replay.content.map(block => block.type), [
      'future_block',
      'server_tool_use',
      'tool_use',
      'tool_use',
      'tool_use',
      'tool_use',
    ])
    const resultTurn = requests[1].messages.find(message =>
      message.role === 'user' && message.content.some(block => block.type === 'tool_result'))
    assert.deepEqual(
      resultTurn.content.filter(block => block.type === 'tool_result').map(block => block.tool_use_id),
      ['call-stream-1', 'call-truncated', 'call-non-object', 'call-stream-2'],
    )

    const history = await agent.memory.getMessages()
    const assistantIndex = history.findIndex(message =>
      message.role === 'assistant' && Array.isArray(message.tool_calls))
    assert.deepEqual(
      history.slice(assistantIndex, assistantIndex + 5).map(message =>
        message.role === 'tool' ? message.tool_call_id : message.role),
      ['assistant', 'call-stream-1', 'call-truncated', 'call-non-object', 'call-stream-2'],
    )
  })
})