import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { Agent } from './agent.js'
import {
  contentResult,
  imagePart,
  UnsupportedContentError,
} from './content/index.js'
import { invokeModel } from './llm-client.js'
import { SlidingWindowMemory } from './memory.js'
import {
  createMessageInput,
  createModelInstruction,
  createModelRequest,
} from './model-io/model-request.js'
import { reasoningText } from './reasoning.js'
import { defineTool } from './tool.js'

const ORIGINAL_FETCH = globalThis.fetch
const TARGET = Object.freeze({
  protocol: 'anthropic-messages',
  protocolOptions: Object.freeze({ version: '2026-10-21' }),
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

const PNG = imagePart(pngBytes())
const PNG_URL = PNG.image_url.url
const PNG_DATA = PNG_URL.slice(PNG_URL.indexOf(',') + 1)
const imageMessage = text => [{ type: 'text', text }, PNG]

function makeAnthropicAgent(options = {}) {
  return new Agent({
    provider: 'anthropic',
    protocol: 'anthropic-messages',
    apiKey: 'anthropic-content-test-key',
    model: 'claude-content-test',
    memory: new SlidingWindowMemory(30),
    context: { contextWindow: 16_384, compaction: false },
    maxRounds: 4,
    ...options,
  })
}

function makeOpenAIAgent(options = {}) {
  return new Agent({
    provider: 'openai',
    apiKey: 'openai-content-test-key',
    model: 'openai-content-test',
    memory: new SlidingWindowMemory(30),
    context: { contextWindow: 16_384, compaction: false },
    maxRounds: 4,
    ...options,
  })
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

let responseId = 0
function anthropicResponse(content, stopReason = 'end_turn') {
  responseId += 1
  return {
    id: `msg_content_${responseId}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-content-result',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 5 },
  }
}

function openAIResponse(message, finishReason = 'stop') {
  return {
    id: `chatcmpl-content-${++responseId}`,
    model: 'openai-content-result',
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: { prompt_tokens: 12, completion_tokens: 5 },
  }
}

function namedSseResponse(records) {
  const source = records.map(({ event, data }) => [
    `event: ${event}`,
    `data: ${JSON.stringify({ type: event, ...data })}`,
    '',
  ].join('\n')).join('\n') + '\n'
  return new Response(source, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function streamStart(id = `msg_stream_${++responseId}`) {
  return {
    event: 'message_start',
    data: {
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: 'claude-content-stream-result',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
  }
}

function textStream(text) {
  return namedSseResponse([
    streamStart(),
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
        usage: { output_tokens: 3 },
      },
    },
    { event: 'message_stop', data: {} },
  ])
}

function toolUseStream({ id = 'call-render', name = 'render' } = {}) {
  return namedSseResponse([
    streamStart(),
    {
      event: 'content_block_start',
      data: {
        index: 0,
        content_block: { type: 'tool_use', id, name, input: {} },
      },
    },
    {
      event: 'content_block_delta',
      data: { index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } },
    },
    { event: 'content_block_stop', data: { index: 0 } },
    {
      event: 'message_delta',
      data: {
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 3 },
      },
    },
    { event: 'message_stop', data: {} },
  ])
}

function thinkingStream({ visible, signature, redacted, answer }) {
  return namedSseResponse([
    streamStart(),
    {
      event: 'content_block_start',
      data: { index: 0, content_block: { type: 'thinking', thinking: '' } },
    },
    {
      event: 'content_block_delta',
      data: { index: 0, delta: { type: 'thinking_delta', thinking: visible } },
    },
    {
      event: 'content_block_delta',
      data: { index: 0, delta: { type: 'signature_delta', signature } },
    },
    { event: 'content_block_stop', data: { index: 0 } },
    {
      event: 'content_block_start',
      data: { index: 1, content_block: { type: 'redacted_thinking', data: redacted } },
    },
    { event: 'content_block_stop', data: { index: 1 } },
    {
      event: 'content_block_start',
      data: { index: 2, content_block: { type: 'text', text: '' } },
    },
    {
      event: 'content_block_delta',
      data: { index: 2, delta: { type: 'text_delta', text: answer } },
    },
    { event: 'content_block_stop', data: { index: 2 } },
    {
      event: 'message_delta',
      data: {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 8, output_tokens_details: { thinking_tokens: 4 } },
      },
    },
    { event: 'message_stop', data: {} },
  ])
}

function installFetch(responses) {
  const requests = []
  let index = 0
  globalThis.fetch = async (url, init) => {
    requests.push({ url, ...init, body: JSON.parse(init.body) })
    if (index >= responses.length) throw new Error('mock fetch response queue exhausted')
    const response = responses[index++]
    return typeof response === 'function' ? response() : response
  }
  return requests
}

function renderTool(result) {
  return defineTool({
    name: 'render',
    description: 'Render an image.',
    parameters: { type: 'object', properties: {} },
    execute: async () => result,
  })
}

async function nonSystemMessages(agent) {
  return (await agent.memory.getMessages()).filter(message => message.role !== 'system')
}

async function assistantMessages(agent) {
  return (await agent.memory.getMessages()).filter(message => message.role === 'assistant')
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

// Validates: Requirements 7.5, 12.1, 12.2
describe('Anthropic Agent user-image admission and rejection timing', () => {
  it('rejects sync and stream user images before memory.add and before HTTP when vision is disabled', async () => {
    let dispatches = 0
    globalThis.fetch = async () => {
      dispatches += 1
      throw new Error('must not dispatch')
    }

    const syncAgent = makeAnthropicAgent()
    await assert.rejects(
      syncAgent.chat(imageMessage('sync image')),
      error => error instanceof UnsupportedContentError && error.code === 'vision_disabled',
    )
    assert.deepEqual(await nonSystemMessages(syncAgent), [])

    const streamAgent = makeAnthropicAgent()
    await assert.rejects(
      async () => {
        for await (const _event of streamAgent.stream(imageMessage('stream image'))) {
          // drain
        }
      },
      error => error instanceof UnsupportedContentError && error.code === 'vision_disabled',
    )
    assert.deepEqual(await nonSystemMessages(streamAgent), [])
    assert.equal(dispatches, 0)
  })

  it('maps accepted sync and stream user images while memory retains canonical content parts', async () => {
    const syncRequests = installFetch([
      jsonResponse(anthropicResponse([{ type: 'text', text: 'sync answer' }])),
    ])
    const syncAgent = makeAnthropicAgent({ vision: true })
    assert.equal(await syncAgent.chat(imageMessage('inspect sync')), 'sync answer')
    assert.deepEqual(syncRequests[0].body.messages[0], {
      role: 'user',
      content: [
        { type: 'text', text: 'inspect sync' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_DATA } },
      ],
    })
    assert.deepEqual((await nonSystemMessages(syncAgent))[0].content, imageMessage('inspect sync'))

    const streamRequests = installFetch([() => textStream('stream answer')])
    const streamAgent = makeAnthropicAgent({ vision: true })
    const events = []
    for await (const event of streamAgent.stream(imageMessage('inspect stream'))) events.push(event)
    assert.equal(events.at(-1).content, 'stream answer')
    assert.deepEqual(streamRequests[0].body.messages[0].content[1], {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: PNG_DATA },
    })
    assert.deepEqual((await nonSystemMessages(streamAgent))[0].content, imageMessage('inspect stream'))
  })
})

// Validates: Requirements 7.6, 12.1, 12.2
describe('Anthropic assistant/system image rejection', () => {
  it('rejects synthesized assistant and system images before HTTP', async () => {
    let dispatches = 0
    globalThis.fetch = async () => {
      dispatches += 1
      throw new Error('must not dispatch')
    }

    const agent = makeAnthropicAgent({ vision: true })
    agent.memory.add({ role: 'assistant', content: [PNG] })
    await assert.rejects(
      agent.chat('continue'),
      error => error instanceof UnsupportedContentError
        && error.code === 'image_in_role'
        && error.role === 'assistant',
    )

    const systemImageRequest = createModelRequest({
      model: 'claude-content-test',
      instructions: [createModelInstruction({
        role: 'system',
        content: [{ kind: 'image', url: PNG_URL }],
      })],
      input: [createMessageInput({ role: 'user', content: 'hello' })],
      tools: [],
      generation: {},
      target: TARGET,
    })
    await assert.rejects(
      invokeModel({
        endpoint: {
          url: 'https://api.anthropic.com/v1/messages',
          apiKey: 'anthropic-content-test-key',
        },
        target: TARGET,
        request: systemImageRequest,
      }),
      error => error instanceof UnsupportedContentError
        && error.code === 'image_in_role'
        && error.role === 'system',
    )
    assert.equal(dispatches, 0)
  })
})

// Validates: Requirements 7.4, 7.5, 12.1, 12.2
describe('Anthropic tool-result image ownership and recovery', () => {
  it('keeps a valid sync tool image nested in its owning tool_result', async () => {
    const requests = installFetch([
      jsonResponse(anthropicResponse([
        { type: 'tool_use', id: 'call-render', name: 'render', input: {} },
      ], 'tool_use')),
      jsonResponse(anthropicResponse([{ type: 'text', text: 'done' }])),
    ])
    const agent = makeAnthropicAgent({
      vision: true,
      tools: [renderTool(contentResult([{ type: 'text', text: 'chart ready' }, PNG]))],
    })

    assert.equal(await agent.chat('draw'), 'done')
    const secondTurn = requests[1].body.messages
    assert.equal(secondTurn.length, 3)
    assert.deepEqual(secondTurn[2], {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'call-render',
        content: [
          { type: 'text', text: 'chart ready' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_DATA } },
        ],
      }],
    })
    assert.equal(JSON.stringify(secondTurn).includes('Attached image(s) from tool result:'), false)
    const storedTool = (await nonSystemMessages(agent)).find(message => message.role === 'tool')
    assert.deepEqual(storedTool.content, [{ type: 'text', text: 'chart ready' }, PNG])
  })

  it('keeps a valid stream tool image nested and emits the existing tool_end result', async () => {
    const requests = installFetch([
      () => toolUseStream(),
      () => textStream('stream done'),
    ])
    const toolValue = contentResult([{ type: 'text', text: 'stream chart' }, PNG])
    const agent = makeAnthropicAgent({ vision: true, tools: [renderTool(toolValue)] })
    const events = []
    for await (const event of agent.stream('draw')) events.push(event)

    const toolEnd = events.find(event => event.type === 'tool_end')
    assert.equal(toolEnd.name, 'render')
    assert.equal(toolEnd.result.parts[0].text, 'stream chart')
    assert.equal(events.at(-1).content, 'stream done')
    assert.deepEqual(requests[1].body.messages[2].content[0], {
      type: 'tool_result',
      tool_use_id: 'call-render',
      content: [
        { type: 'text', text: 'stream chart' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_DATA } },
      ],
    })
    assert.equal(JSON.stringify(requests[1].body).includes('Attached image(s) from tool result:'), false)
  })

  it('converts an invalid tool image to a paired tool-level error and lets the run finish', async () => {
    const requests = installFetch([
      jsonResponse(anthropicResponse([
        { type: 'tool_use', id: 'call-render', name: 'render', input: {} },
      ], 'tool_use')),
      jsonResponse(anthropicResponse([{ type: 'text', text: 'recovered' }])),
    ])
    const calls = []
    const invalid = contentResult([{
      type: 'image_url',
      image_url: { url: 'data:image/svg+xml;base64,AAAA' },
    }])
    const agent = makeAnthropicAgent({ vision: true, tools: [renderTool(invalid)] })
    agent.on('tool.call', event => calls.push(event))

    assert.equal(await agent.chat('draw'), 'recovered')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].ok, false)
    assert.equal(calls[0].errorKind, 'invalid_content')
    const toolResultMessage = requests[1].body.messages[2]
    assert.equal(toolResultMessage.role, 'user')
    assert.equal(toolResultMessage.content.length, 1)
    assert.equal(toolResultMessage.content[0].type, 'tool_result')
    assert.equal(toolResultMessage.content[0].tool_use_id, 'call-render')
    assert.match(toolResultMessage.content[0].content, /^Error: Tool "render" returned invalid content:/)
    assert.equal(toolResultMessage.content.some(block => block.type === 'image'), false)
    assert.equal(JSON.stringify(requests[1].body).includes('AAAA'), false)
  })
})

// Validates: Requirements 7.7, 8.7, 8.6, 21.2
describe('text-only identity, thinking privacy, and cross-protocol projection', () => {
  it('keeps pure-text Canonical content strings for Anthropic sync and OpenAI wire parity', async () => {
    const anthropicRequests = installFetch([
      jsonResponse(anthropicResponse([{ type: 'text', text: 'anthropic answer' }])),
    ])
    const anthropic = makeAnthropicAgent()
    assert.equal(
      await anthropic.chat([{ type: 'text', text: 'plain text' }]),
      'anthropic answer',
    )
    assert.equal((await nonSystemMessages(anthropic))[0].content, 'plain text')
    assert.deepEqual(anthropicRequests[0].body.messages, [{
      role: 'user',
      content: [{ type: 'text', text: 'plain text' }],
    }])

    const openAIRequests = installFetch([
      jsonResponse(openAIResponse({ role: 'assistant', content: 'openai answer' })),
    ])
    const openAI = makeOpenAIAgent()
    assert.equal(await openAI.chat('plain text'), 'openai answer')
    assert.equal((await nonSystemMessages(openAI))[0].content, 'plain text')
    assert.deepEqual(openAIRequests[0].body.messages, [
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'plain text' },
    ])
  })

  it('exposes only visible Anthropic thinking while opaque state preserves signature and redacted data', async () => {
    const syncSignature = 'sync-signature-secret'
    const syncRedacted = 'sync-redacted-secret'
    installFetch([
      jsonResponse(anthropicResponse([
        { type: 'thinking', thinking: 'visible sync thought', signature: syncSignature },
        { type: 'redacted_thinking', data: syncRedacted },
        { type: 'text', text: 'sync final' },
      ])),
    ])
    const syncAgent = makeAnthropicAgent()
    assert.equal(await syncAgent.chat('think'), 'sync final')
    const [syncAssistant] = await assistantMessages(syncAgent)
    assert.equal(reasoningText(syncAssistant), 'visible sync thought')
    assert.equal(reasoningText(syncAssistant).includes(syncSignature), false)
    assert.equal(reasoningText(syncAssistant).includes(syncRedacted), false)
    assert.equal(syncAssistant.provider_state.replay.payload.blocks[0].signature, syncSignature)
    assert.equal(syncAssistant.provider_state.replay.payload.blocks[1].data, syncRedacted)

    const streamSignature = 'stream-signature-secret'
    const streamRedacted = 'stream-redacted-secret'
    installFetch([() => thinkingStream({
      visible: 'visible stream thought',
      signature: streamSignature,
      redacted: streamRedacted,
      answer: 'stream final',
    })])
    const streamAgent = makeAnthropicAgent()
    const events = []
    for await (const event of streamAgent.stream('think')) events.push(event)
    assert.deepEqual(
      events.filter(event => event.type === 'reasoning').map(event => event.content),
      ['visible stream thought'],
    )
    assert.equal(JSON.stringify(events).includes(streamSignature), false)
    assert.equal(JSON.stringify(events).includes(streamRedacted), false)
    const [streamAssistant] = await assistantMessages(streamAgent)
    assert.equal(reasoningText(streamAssistant), 'visible stream thought')
    assert.equal(streamAssistant.provider_state.replay.payload.blocks[0].signature, streamSignature)
    assert.equal(streamAssistant.provider_state.replay.payload.blocks[1].data, streamRedacted)
  })

  it('leaves OpenAI final tool-image splitting and reasoning echo in the adapter', async () => {
    const requests = installFetch([
      jsonResponse(openAIResponse({
        role: 'assistant',
        content: null,
        reasoning_content: 'inspect before rendering',
        tool_calls: [{
          id: 'call-render',
          type: 'function',
          function: { name: 'render', arguments: '{}' },
        }],
      }, 'tool_calls')),
      jsonResponse(openAIResponse({ role: 'assistant', content: 'done' })),
    ])
    const agent = makeOpenAIAgent({
      vision: true,
      tools: [renderTool(contentResult([{ type: 'text', text: 'chart ready' }, PNG]))],
    })

    assert.equal(await agent.chat('draw'), 'done')
    const secondTurn = requests[1].body.messages
    const assistant = secondTurn.find(message => message.role === 'assistant')
    const toolIndex = secondTurn.findIndex(message => message.role === 'tool')
    assert.equal(assistant.reasoning_content, 'inspect before rendering')
    assert.equal(secondTurn[toolIndex].content, 'chart ready')
    assert.deepEqual(secondTurn[toolIndex + 1], {
      role: 'user',
      content: [{ type: 'text', text: 'Attached image(s) from tool result:' }, PNG],
    })
    const storedTool = (await nonSystemMessages(agent)).find(message => message.role === 'tool')
    assert.deepEqual(storedTool.content, [{ type: 'text', text: 'chart ready' }, PNG])
  })
})
