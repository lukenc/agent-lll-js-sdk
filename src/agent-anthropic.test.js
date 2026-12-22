import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { Agent } from './agent.js'
import { contentResult, imagePart } from './content/index.js'
import { LlmApiError } from './llm-client.js'
import { SlidingWindowMemory } from './memory.js'
import { LlmProtocolAdaptationError } from './protocols/errors.js'
import { reasoningText } from './reasoning.js'
import { MemorySpillStore } from './spill/index.js'
import { defineTool } from './tool.js'

const ORIGINAL_FETCH = globalThis.fetch

function pngBytes(width = 72, height = 48) {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

const PNG = imagePart(pngBytes())
const PNG_DATA = PNG.image_url.url.slice(PNG.image_url.url.indexOf(',') + 1)

function jsonResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function anthropicResponse({
  id,
  content,
  stopReason = 'end_turn',
  model = 'claude-agent-integration-result',
  usage = { input_tokens: 10, output_tokens: 3 },
}) {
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

function namedSseResponse(records, { headers = {} } = {}) {
  const source = records.map(({ event, data }) => [
    `event: ${event}`,
    `data: ${JSON.stringify({ type: event, ...data })}`,
    '',
  ].join('\n')).join('\n') + '\n'
  const bytes = new TextEncoder().encode(source)
  const first = Math.max(1, Math.floor(bytes.length / 4))
  const second = Math.max(first + 1, Math.floor(bytes.length * 3 / 5))
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, first))
      controller.enqueue(bytes.slice(first, second))
      controller.enqueue(bytes.slice(second))
      controller.close()
    },
  }), {
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...headers },
  })
}

function streamStart({
  id,
  model = 'claude-agent-stream-result',
  usage = { input_tokens: 10, output_tokens: 0 },
}) {
  return {
    event: 'message_start',
    data: {
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    },
  }
}

function streamStop(stopReason, usage) {
  return [
    {
      event: 'message_delta',
      data: {
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage,
      },
    },
    { event: 'message_stop', data: {} },
  ]
}

function thinkingRecords({ index, thinking, signature }) {
  return [
    {
      event: 'content_block_start',
      data: { index, content_block: { type: 'thinking', thinking: '' } },
    },
    {
      event: 'content_block_delta',
      data: { index, delta: { type: 'thinking_delta', thinking } },
    },
    {
      event: 'content_block_delta',
      data: { index, delta: { type: 'signature_delta', signature } },
    },
    { event: 'content_block_stop', data: { index } },
  ]
}

function redactedThinkingRecords({ index, data }) {
  return [
    {
      event: 'content_block_start',
      data: { index, content_block: { type: 'redacted_thinking', data } },
    },
    { event: 'content_block_stop', data: { index } },
  ]
}

function textRecords({ index, text }) {
  return [
    {
      event: 'content_block_start',
      data: { index, content_block: { type: 'text', text: '' } },
    },
    {
      event: 'content_block_delta',
      data: { index, delta: { type: 'text_delta', text } },
    },
    { event: 'content_block_stop', data: { index } },
  ]
}

function toolRecords({ index, id, name, fragments }) {
  return [
    {
      event: 'content_block_start',
      data: { index, content_block: { type: 'tool_use', id, name, input: {} } },
    },
    ...fragments.map(partialJson => ({
      event: 'content_block_delta',
      data: { index, delta: { type: 'input_json_delta', partial_json: partialJson } },
    })),
    { event: 'content_block_stop', data: { index } },
  ]
}

function makeAgent(options = {}) {
  return new Agent({
    provider: 'anthropic',
    protocol: 'anthropic-messages',
    apiKey: 'sk-ant-agent-integration-key',
    model: 'claude-agent-integration-request',
    systemPrompt: 'Use tools precisely and keep provider state intact.',
    memory: new SlidingWindowMemory(40),
    context: { contextWindow: 32_768, compaction: false },
    maxRounds: 5,
    ...options,
  })
}

async function nonSystemMessages(agent) {
  return (await agent.memory.getMessages()).filter(message => message.role !== 'system')
}

function installQueue(entries, requests = []) {
  let index = 0
  globalThis.fetch = async (url, init) => {
    const request = { url, ...init, body: JSON.parse(init.body) }
    requests.push(request)
    const entry = entries[index++]
    if (entry === undefined) throw new Error('mock fetch response queue exhausted')
    return typeof entry === 'function' ? entry(request, index - 1) : entry
  }
  return requests
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

// Validates: Requirements 4.12, 5.15, 7.4, 9.8, 12.1, 14.5, 14.9, 16.5, 16.8, 16.9
describe('Agent Anthropic comprehensive sync integration', () => {
  it('replays exact provider blocks across parallel valid/invalid calls and a correction round', async () => {
    const firstBlocks = [
      {
        type: 'thinking',
        thinking: 'visible sync reasoning',
        signature: 'sync-signature-private',
        vendor_extension: { retained: true },
      },
      { type: 'redacted_thinking', data: 'sync-redacted-private' },
      { type: 'text', text: 'I will inspect the image and call the tools.' },
      { type: 'future_block', payload: { preserved: true } },
      { type: 'tool_use', id: 'call-render', name: 'render', input: { label: 'chart' } },
      { type: 'tool_use', id: 'call-invalid', name: 'lookup', input: '{"q":"must-not-execute"}' },
      { type: 'server_tool_use', id: 'server-search', name: 'web_search', input: { q: 'opaque' } },
      { type: 'tool_use', id: 'call-existing', name: 'lookup', input: { q: 'existing' } },
    ]
    const correctionBlocks = [
      { type: 'text', text: 'I will correct the malformed lookup.' },
      { type: 'tool_use', id: 'call-corrected', name: 'lookup', input: { q: 'fixed' } },
    ]
    const finalBlocks = [
      { type: 'thinking', thinking: 'visible final reasoning', signature: 'final-signature-private' },
      { type: 'redacted_thinking', data: 'final-redacted-private' },
      { type: 'text', text: 'sync final answer' },
    ]
    const requests = installQueue([
      jsonResponse(anthropicResponse({
        id: 'msg_sync_tools',
        content: firstBlocks,
        stopReason: 'tool_use',
        usage: {
          input_tokens: 4000,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 500,
          output_tokens: 100,
          output_tokens_details: { thinking_tokens: 30 },
        },
      }), { headers: { 'request-id': 'req_sync_tools' } }),
      jsonResponse(anthropicResponse({
        id: 'msg_sync_correction',
        content: correctionBlocks,
        stopReason: 'tool_use',
        usage: {
          input_tokens: 5000,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 500,
          output_tokens: 120,
        },
      }), { headers: { 'request-id': 'req_sync_correction' } }),
      jsonResponse(anthropicResponse({
        id: 'msg_sync_final',
        content: finalBlocks,
        usage: {
          input_tokens: 6000,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 500,
          output_tokens: 130,
          output_tokens_details: { thinking_tokens: 40 },
        },
      }), { headers: { 'request-id': 'req_sync_final' } }),
    ])

    const order = []
    const backingStore = new MemorySpillStore()
    const spillStore = {
      async saveText(input) {
        order.push(`spill:${input.toolName}:${input.callId}`)
        return backingStore.saveText(input)
      },
      readText: (...args) => backingStore.readText(...args),
      clear: (...args) => backingStore.clear(...args),
    }
    const longRenderText = `render-head:${'x'.repeat(1600)}:render-tail`
    const render = defineTool({
      name: 'render',
      description: 'Render one chart.',
      parameters: {
        type: 'object',
        properties: { label: { type: 'string' } },
        required: ['label'],
      },
      execute: async ({ label }) => {
        order.push(`execute:render:${label}`)
        return contentResult([{ type: 'text', text: longRenderText }, PNG])
      },
    })
    const lookup = defineTool({
      name: 'lookup',
      description: 'Look up one value.',
      parameters: {
        type: 'object',
        properties: { q: { type: 'string' } },
        required: ['q'],
      },
      execute: async ({ q }) => {
        order.push(`execute:lookup:${q}`)
        assert.notEqual(q, 'must-not-execute')
        return `value:${q}`
      },
    })
    const llmEvents = []
    const agent = makeAgent({
      vision: true,
      tools: [render, lookup],
      spill: { maxToolResultBytes: 460, store: spillStore },
      hooks: {
        beforeToolCall: async (name, args) => {
          order.push(`before:${name}:${args.label ?? args.q}`)
          return true
        },
        afterToolCall: (name, args, result) => {
          if (name === 'render') {
            assert.equal(result.parts[0].text, longRenderText, 'hook must see the unspilled result')
            order.push('after:render:raw')
          } else if (args.q === undefined) {
            assert.match(result, /invalid arguments/)
            order.push('after:lookup:invalid')
          } else {
            order.push(`after:lookup:${result}`)
          }
        },
      },
    })
    agent.on('llm.call', event => llmEvents.push(event))

    const userContent = [{ type: 'text', text: 'inspect this image and use the tools' }, PNG]
    assert.equal(await agent.chat(userContent), 'sync final answer')
    assert.deepEqual(order, [
      'before:render:chart',
      'execute:render:chart',
      'after:render:raw',
      'spill:render:call-render',
      'after:lookup:invalid',
      'before:lookup:existing',
      'execute:lookup:existing',
      'after:lookup:value:existing',
      'before:lookup:fixed',
      'execute:lookup:fixed',
      'after:lookup:value:fixed',
    ])

    assert.equal(requests.length, 3)
    assert.equal(requests[0].url, 'https://api.anthropic.com/v1/messages')
    assert.deepEqual(requests[0].body.messages[0], {
      role: 'user',
      content: [
        { type: 'text', text: 'inspect this image and use the tools' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_DATA } },
      ],
    })
    assert.deepEqual(requests[1].body.messages[1], {
      role: 'assistant',
      content: firstBlocks,
    }, 'the first provider turn must replay byte-structurally intact')
    assert.deepEqual(requests[2].body.messages[1], {
      role: 'assistant',
      content: firstBlocks,
    })
    assert.deepEqual(requests[2].body.messages[3], {
      role: 'assistant',
      content: correctionBlocks,
    })

    const firstResults = requests[1].body.messages[2].content
    assert.deepEqual(firstResults.map(block => block.tool_use_id), [
      'call-render',
      'call-invalid',
      'call-existing',
    ])
    assert.equal(firstResults.every(block => block.type === 'tool_result'), true)
    assert.equal(Array.isArray(firstResults[0].content), true)
    assert.match(firstResults[0].content[0].text, /spill:\/\//)
    assert.deepEqual(firstResults[0].content[1], {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: PNG_DATA },
    })
    assert.match(firstResults[1].content, /invalid arguments/)
    assert.equal(firstResults[1].content.includes('must-not-execute'), false)
    assert.equal(firstResults[2].content, 'value:existing')
    assert.deepEqual(requests[2].body.messages[4], {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'call-corrected',
        content: 'value:fixed',
      }],
    })

    const history = await nonSystemMessages(agent)
    assert.deepEqual(history.map(message =>
      message.role === 'tool' ? `tool:${message.tool_call_id}` : message.role), [
      'user',
      'assistant',
      'tool:call-render',
      'tool:call-invalid',
      'tool:call-existing',
      'assistant',
      'tool:call-corrected',
      'assistant',
    ])
    assert.deepEqual(history[1].provider_state.replay.payload.blocks, firstBlocks)
    assert.deepEqual(history[1].provider_content.blocks, firstBlocks)
    assert.equal(history[1].provider_content.prefix_digest.length, 64)
    assert.equal(reasoningText(history[1]), 'visible sync reasoning')
    assert.equal(reasoningText(history.at(-1)), 'visible final reasoning')
    assert.equal(JSON.stringify(llmEvents).includes('sync-signature-private'), false)
    assert.equal(JSON.stringify(llmEvents).includes('sync-redacted-private'), false)

    assert.deepEqual(llmEvents.map(event => event['gen_ai.response.request_id']), [
      'req_sync_tools',
      'req_sync_correction',
      'req_sync_final',
    ])
    assert.equal(llmEvents.every(event => event['gen_ai.system'] === 'anthropic'), true)
    assert.equal(agent.getTokenAnchor().totalTokens, 7630)
    const run = agent.getLastRunMetrics()
    assert.equal(run.totalLlmCalls, 3)
    assert.equal(run.totalToolCalls, 3)
    assert.equal(run.toolCalls.length, 4)
    assert.deepEqual(run.toolCalls.map(event => event.errorKind), [
      undefined,
      'invalid_arguments',
      undefined,
      undefined,
    ])
    assert.deepEqual(run.usage, {
      input_tokens: 19_500,
      output_tokens: 350,
      cached_tokens: 1_500,
      reasoning_tokens: 70,
    })

    const locator = firstResults[0].content[0].text.match(/spill:\/\/[^\s]+/)?.[0]
    assert.ok(locator)
    assert.equal(await backingStore.readText(locator), longRenderText)
    assert.equal(agent.reset(), undefined)
    await new Promise(resolve => setImmediate(resolve))
    await assert.rejects(() => backingStore.readText(locator), /not found|不存在|已被清理/)
    assert.deepEqual(await agent.memory.getMessages(), [{
      role: 'system',
      content: 'Use tools precisely and keep provider state intact.',
    }])
    assert.equal(agent.getTokenAnchor(), null)
    assert.equal(agent.getLastRunMetrics(), null)
    assert.deepEqual(agent.getSessionMetrics(), {
      totalRuns: 0,
      totalRounds: 0,
      totalLlmCalls: 0,
      totalToolCalls: 0,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cached_tokens: 0,
        reasoning_tokens: 0,
      },
      wallClockMs: 0,
    })
  })
})

// Validates: Requirements 4.12, 5.16, 9.8, 12.2, 14.5, 16.5, 16.8, 16.9
describe('Agent Anthropic comprehensive stream integration', () => {
  it('retries only before visible output, repairs invalid calls, replays state, and emits one done', async () => {
    const streamSignature = 'stream-signature-private'
    const streamRedacted = 'stream-redacted-private'
    const retryBeforeOutput = namedSseResponse([
      streamStart({ id: 'msg_stream_retry', usage: { input_tokens: 1, output_tokens: 0 } }),
      {
        event: 'error',
        data: { error: { type: 'overloaded_error', message: 'retry before output' } },
      },
    ], {
      headers: {
        'request-id': 'req_stream_retry',
        'x-should-retry': 'true',
        'retry-after-ms': '0',
      },
    })
    const toolTurn = namedSseResponse([
      streamStart({
        id: 'msg_stream_tools',
        usage: {
          input_tokens: 5000,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 500,
          output_tokens: 0,
        },
      }),
      ...thinkingRecords({ index: 0, thinking: 'visible stream reasoning', signature: streamSignature }),
      ...redactedThinkingRecords({ index: 1, data: streamRedacted }),
      ...textRecords({ index: 2, text: 'stream tool preface' }),
      ...toolRecords({
        index: 3,
        id: 'call-stream-valid',
        name: 'lookup',
        fragments: ['{"q":', '"stream"}'],
      }),
      ...toolRecords({
        index: 4,
        id: 'call-stream-invalid',
        name: 'lookup',
        fragments: ['["not-an-object"]'],
      }),
      ...streamStop('tool_use', {
        output_tokens: 100,
        output_tokens_details: { thinking_tokens: 20 },
      }),
    ], { headers: { 'request-id': 'req_stream_tools' } })
    const finalTurn = namedSseResponse([
      streamStart({
        id: 'msg_stream_final',
        usage: {
          input_tokens: 7000,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 500,
          output_tokens: 0,
        },
      }),
      ...thinkingRecords({
        index: 0,
        thinking: 'visible stream final reasoning',
        signature: 'stream-final-signature-private',
      }),
      ...textRecords({ index: 1, text: 'stream final answer' }),
      ...streamStop('end_turn', {
        output_tokens: 120,
        output_tokens_details: { thinking_tokens: 25 },
      }),
    ], { headers: { 'request-id': 'req_stream_final' } })

    const requests = installQueue([retryBeforeOutput, toolTurn, finalTurn])
    const executions = []
    const agent = makeAgent({
      tools: [defineTool({
        name: 'lookup',
        description: 'Look up one value.',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
        execute: async ({ q }) => {
          executions.push(q)
          return `value:${q}`
        },
      })],
    })
    const llmEvents = []
    agent.on('llm.call', event => llmEvents.push(event))

    const events = []
    for await (const event of agent.stream('stream the lookup')) events.push(event)

    assert.deepEqual(executions, ['stream'])
    assert.equal(requests.length, 3)
    assert.deepEqual(requests[0].body, requests[1].body, 'pre-output retry must replay the same request')
    assert.equal(requests[0].body.stream, true)
    assert.deepEqual(
      requests[2].body.messages[1].content.map(block => block.type),
      ['thinking', 'redacted_thinking', 'text', 'tool_use', 'tool_use'],
    )
    assert.equal(requests[2].body.messages[1].content[0].signature, streamSignature)
    assert.equal(requests[2].body.messages[1].content[1].data, streamRedacted)
    assert.deepEqual(
      requests[2].body.messages[2].content.map(block => block.tool_use_id),
      ['call-stream-valid', 'call-stream-invalid'],
    )
    assert.equal(requests[2].body.messages[2].content[0].content, 'value:stream')
    assert.match(requests[2].body.messages[2].content[1].content, /invalid arguments/)

    assert.deepEqual(events.filter(event => event.type === 'reasoning').map(event => event.content), [
      'visible stream reasoning',
      'visible stream final reasoning',
    ])
    assert.deepEqual(events.filter(event => event.type === 'delta').map(event => event.content), [
      'stream tool preface',
      'stream final answer',
    ])
    assert.deepEqual(events.filter(event => event.type === 'tool_start').map(event => event.arguments), [
      { q: 'stream' },
      {},
    ])
    assert.equal(events.filter(event => event.type === 'tool_end').length, 2)
    assert.deepEqual(events.filter(event => event.type === 'done'), [{
      type: 'done',
      content: 'stream final answer',
      stopReason: 'completed',
    }])
    assert.equal(JSON.stringify(events).includes(streamSignature), false)
    assert.equal(JSON.stringify(events).includes(streamRedacted), false)

    const history = await nonSystemMessages(agent)
    assert.deepEqual(history.map(message =>
      message.role === 'tool' ? `tool:${message.tool_call_id}` : message.role), [
      'user',
      'assistant',
      'tool:call-stream-valid',
      'tool:call-stream-invalid',
      'assistant',
    ])
    assert.equal(reasoningText(history[1]), 'visible stream reasoning')
    assert.equal(history[1].provider_state.replay.payload.blocks[0].signature, streamSignature)
    assert.equal(history[1].provider_state.replay.payload.blocks[1].data, streamRedacted)
    assert.deepEqual(llmEvents.map(event => event['gen_ai.response.request_id']), [
      'req_stream_tools',
      'req_stream_final',
    ])
    assert.equal(agent.getTokenAnchor().totalTokens, 8620)
    const run = agent.getLastRunMetrics()
    assert.equal(run.totalLlmCalls, 2)
    assert.equal(run.totalToolCalls, 1)
    assert.equal(run.toolCalls.length, 2)
    assert.deepEqual(run.usage, {
      input_tokens: 15_000,
      output_tokens: 220,
      cached_tokens: 1_000,
      reasoning_tokens: 45,
    })
  })

  it('does not replay a retryable stream error after a public delta', async () => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return namedSseResponse([
        streamStart({ id: 'msg_post_delta_error' }),
        {
          event: 'content_block_start',
          data: { index: 0, content_block: { type: 'text', text: '' } },
        },
        {
          event: 'content_block_delta',
          data: { index: 0, delta: { type: 'text_delta', text: 'visible before failure' } },
        },
        {
          event: 'error',
          data: { error: { type: 'overloaded_error', message: 'must not replay' } },
        },
      ], {
        headers: {
          'request-id': 'req_post_delta_error',
          'x-should-retry': 'true',
          'retry-after-ms': '0',
        },
      })
    }
    const agent = makeAgent()
    const events = []

    await assert.rejects(
      async () => {
        for await (const event of agent.stream('fail after a delta')) events.push(event)
      },
      error => error instanceof LlmApiError
        && error.type === 'overloaded_error'
        && error.requestId === 'req_post_delta_error',
    )

    assert.equal(calls, 1)
    assert.deepEqual(events, [{ type: 'delta', content: 'visible before failure' }])
    assert.deepEqual(await nonSystemMessages(agent), [{
      role: 'user',
      content: 'fail after a delta',
    }])
    const run = agent.getLastRunMetrics()
    assert.equal(run.totalLlmCalls, 0)
    assert.equal(run.llmCalls.length, 1)
    assert.equal(run.llmCalls[0].ok, false)
    assert.equal(run.llmCalls[0]['gen_ai.response.request_id'], 'req_post_delta_error')
  })

  it('aborts after a public delta, cancels the reader, and never replays or emits done', async () => {
    const controller = new AbortController()
    let calls = 0
    let reads = 0
    let cancelled = false
    const firstChunk = new TextEncoder().encode([
      'event: message_start',
      `data: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: 'msg_agent_abort',
          type: 'message',
          role: 'assistant',
          model: 'claude-agent-abort',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      })}`,
      '',
      'event: content_block_start',
      `data: ${JSON.stringify({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })}`,
      '',
      'event: content_block_delta',
      `data: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'visible before abort' },
      })}`,
      '',
    ].join('\n') + '\n')
    const reader = {
      read() {
        reads++
        if (reads === 1) return Promise.resolve({ done: false, value: firstChunk })
        return new Promise(() => {})
      },
      cancel() {
        cancelled = true
        return Promise.resolve()
      },
      releaseLock() {},
    }
    globalThis.fetch = async () => {
      calls++
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          'content-type': 'text/event-stream',
          'request-id': 'req_agent_abort',
        }),
        body: { getReader: () => reader },
      }
    }
    const agent = makeAgent()
    const events = []

    await assert.rejects(
      async () => {
        for await (const event of agent.stream('abort after a delta', { signal: controller.signal })) {
          events.push(event)
          if (event.type === 'delta') controller.abort(new Error('agent stream cancelled'))
        }
      },
      error => error?.name === 'AbortError' && error.message === 'agent stream cancelled',
    )

    assert.equal(calls, 1)
    assert.equal(cancelled, true)
    assert.deepEqual(events, [{ type: 'delta', content: 'visible before abort' }])
    assert.equal(events.some(event => event.type === 'done'), false)
    assert.deepEqual(await nonSystemMessages(agent), [{
      role: 'user',
      content: 'abort after a delta',
    }])
    const run = agent.getLastRunMetrics()
    assert.equal(run.llmCalls.length, 1)
    assert.equal(run.llmCalls[0].ok, false)
    assert.equal(run.llmCalls[0].error.type, 'aborted')
  })
})

// Validates: Requirements 10.1-10.4, 10.9, 10.10, 12.1, 14.5, 16.8, 16.9
describe('Agent Anthropic replay integrity and safe failures', () => {
  it('rejects a mutated thinking prefix before HTTP and reset removes the stale replay state', async () => {
    const signature = 'prefix-signature-private'
    const redacted = 'prefix-redacted-private'
    let dispatches = 0
    globalThis.fetch = async () => {
      dispatches++
      return jsonResponse(anthropicResponse({
        id: 'msg_prefix_state',
        content: [
          { type: 'thinking', thinking: 'visible prefix reasoning', signature },
          { type: 'redacted_thinking', data: redacted },
          { type: 'text', text: 'prefix answer' },
        ],
        usage: { input_tokens: 5000, output_tokens: 50 },
      }), { headers: { 'request-id': 'req_prefix_state' } })
    }
    const agent = makeAgent()

    assert.equal(await agent.chat('establish replay state'), 'prefix answer')
    assert.equal(dispatches, 1)
    agent.systemPrompt = 'A changed system prompt invalidates the preserved prefix.'

    await assert.rejects(
      agent.chat('this must fail before dispatch'),
      error => {
        assert.equal(error instanceof LlmProtocolAdaptationError, true)
        assert.equal(error.code, 'anthropic_thinking_prefix_mismatch')
        const exposed = `${error.message}\n${error.stack}`
        assert.equal(exposed.includes(signature), false)
        assert.equal(exposed.includes(redacted), false)
        assert.equal(exposed.includes('sk-ant-agent-integration-key'), false)
        return true
      },
    )
    assert.equal(dispatches, 1)

    assert.equal(agent.reset(), undefined)
    globalThis.fetch = async () => {
      dispatches++
      return jsonResponse(anthropicResponse({
        id: 'msg_after_reset',
        content: [{ type: 'text', text: 'recovered after reset' }],
      }), { headers: { 'request-id': 'req_after_reset' } })
    }
    assert.equal(await agent.chat('new conversation'), 'recovered after reset')
    assert.equal(dispatches, 2)
    const history = await nonSystemMessages(agent)
    assert.deepEqual(history.map(message => message.content), [
      'new conversation',
      'recovered after reset',
    ])
    assert.equal(history.some(message => reasoningText(message) === 'visible prefix reasoning'), false)
  })

  it('retries a sync request before success without duplicating memory or telemetry', async () => {
    const requests = []
    let calls = 0
    globalThis.fetch = async (url, init) => {
      calls++
      requests.push({ url, ...init, body: JSON.parse(init.body) })
      if (calls === 1) {
        return jsonResponse({
          type: 'error',
          error: { type: 'overloaded_error', message: 'retry once' },
        }, {
          status: 503,
          headers: {
            'request-id': 'req_sync_retry_first',
            'x-should-retry': 'true',
            'retry-after-ms': '0',
          },
        })
      }
      return jsonResponse(anthropicResponse({
        id: 'msg_sync_retry_success',
        content: [{ type: 'text', text: 'sync retry answer' }],
        usage: { input_tokens: 5000, output_tokens: 50 },
      }), { headers: { 'request-id': 'req_sync_retry_success' } })
    }
    const agent = makeAgent()
    const llmEvents = []
    agent.on('llm.call', event => llmEvents.push(event))

    assert.equal(await agent.chat('retry safely'), 'sync retry answer')
    assert.equal(calls, 2)
    assert.deepEqual(requests[0].body, requests[1].body)
    assert.deepEqual((await nonSystemMessages(agent)).map(message => message.content), [
      'retry safely',
      'sync retry answer',
    ])
    assert.equal(llmEvents.length, 1)
    assert.equal(llmEvents[0].ok, true)
    assert.equal(llmEvents[0]['gen_ai.response.request_id'], 'req_sync_retry_success')
  })

  it('surfaces a bounded sanitized HTTP error and safe failure telemetry', async () => {
    const apiKey = 'sk-ant-agent-integration-key'
    const base64Secret = 'A'.repeat(120)
    const signatureSecret = 'unsafe-signature-value'
    const redactedSecret = 'unsafe-redacted-value'
    globalThis.fetch = async () => jsonResponse({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: `x-api-key=${apiKey} data:image/png;base64,${base64Secret} `
          + `signature=${signatureSecret} redacted_data=${redactedSecret}`,
      },
      request_id: 'req_body_fallback',
    }, {
      status: 400,
      headers: {
        'request-id': 'req_safe_error',
        'x-should-retry': 'false',
      },
    })
    const agent = makeAgent()
    const llmEvents = []
    agent.on('llm.call', event => llmEvents.push(event))

    let caught
    await assert.rejects(
      agent.chat('trigger a safe error'),
      error => {
        caught = error
        return error instanceof LlmApiError
          && error.status === 400
          && error.type === 'invalid_request_error'
          && error.requestId === 'req_safe_error'
          && error.protocol === 'anthropic-messages'
      },
    )

    assert.equal(llmEvents.length, 1)
    assert.equal(llmEvents[0].ok, false)
    assert.equal(llmEvents[0]['gen_ai.response.request_id'], 'req_safe_error')
    const exposed = JSON.stringify({
      message: caught.message,
      body: caught.body,
      headers: caught.headers,
      telemetry: llmEvents,
      metrics: agent.getLastRunMetrics(),
    })
    for (const secret of [apiKey, base64Secret, signatureSecret, redactedSecret]) {
      assert.equal(exposed.includes(secret), false, `safe failure leaked ${secret}`)
    }
    assert.match(exposed, /REDACTED/)
  })
})
