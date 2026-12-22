// OpenAI/Anthropic same-process runtime regression coverage.
//
// These tests deliberately use literal wire expectations instead of adapter
// helpers. They prove that selecting Anthropic for one call cannot alter the
// default OpenAI request, memory, stream-event, telemetry, or reset behavior.
//
// Validates: Requirements 14.1, 14.3, 14.5, 14.6, 14.8, 14.9, 20.1

import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'

import * as sdk from './index.js'
import { Agent } from './agent.js'
import { contentResult, imagePart } from './content/index.js'
import { SlidingWindowMemory } from './memory.js'
import {
  ANTHROPIC_MESSAGES_PROTOCOL,
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  resolveProtocolAdapter,
} from './protocols/index.js'
import { reasoningText } from './reasoning.js'
import { defineTool } from './tool.js'

const ORIGINAL_FETCH = globalThis.fetch

function pngBytes(width = 2, height = 3) {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

const IMAGE = imagePart(pngBytes(), { detail: 'low' })
const IMAGE_DATA_URL = IMAGE.image_url.url
const IMAGE_DATA = IMAGE_DATA_URL.slice(IMAGE_DATA_URL.indexOf(',') + 1)
const IMAGE_INPUT = text => [{ type: 'text', text }, IMAGE]

function jsonResponse(value, { headers = {} } = {}) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function openAIResponse({
  id,
  model,
  message,
  finishReason = 'stop',
  usage,
}) {
  return {
    id,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  }
}

function anthropicResponse({ id, model, content, stopReason = 'end_turn', usage }) {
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

function openAISse(chunks) {
  const source = chunks
    .map(chunk => `data: ${JSON.stringify(chunk)}\n\n`)
    .join('') + 'data: [DONE]\n\n'
  return new Response(source, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function anthropicSse(records, { requestId } = {}) {
  const source = records.map(({ event, data }) => [
    `event: ${event}`,
    `data: ${JSON.stringify({ type: event, ...data })}`,
    '',
  ].join('\n')).join('\n') + '\n'
  return new Response(source, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      ...(requestId ? { 'request-id': requestId } : {}),
    },
  })
}

function installMockHost(responses) {
  const requests = []
  let index = 0
  globalThis.fetch = async (url, init) => {
    const request = {
      url: String(url),
      method: init.method,
      headers: { ...init.headers },
      bodyText: init.body,
      body: JSON.parse(init.body),
    }
    requests.push(request)
    if (index >= responses.length) {
      throw new Error(`cross-protocol mock host exhausted at request ${index + 1}`)
    }
    const response = responses[index++]
    return typeof response === 'function' ? response(request) : response
  }
  return {
    requests,
    get consumed() { return index },
  }
}

function imageTool(executions) {
  return defineTool({
    name: 'inspect_image',
    description: 'Inspect and return the shared image.',
    parameters: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
    },
    execute: async ({ label }) => {
      executions.push(label)
      return contentResult([
        { type: 'text', text: `tool-image:${label}` },
        IMAGE,
      ])
    },
  })
}

function lookupTool(executions) {
  return defineTool({
    name: 'lookup',
    description: 'Look up one deterministic value.',
    parameters: {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q'],
    },
    execute: async ({ q }) => {
      executions.push(q)
      return `value:${q}`
    },
  })
}

function makeAgent({ protocol, model, apiKey, tools = [], vision = false, ...options }) {
  return new Agent({
    provider: protocol === ANTHROPIC_MESSAGES_PROTOCOL ? 'anthropic' : 'openai',
    ...(protocol === ANTHROPIC_MESSAGES_PROTOCOL ? { protocol } : {}),
    apiKey,
    model,
    systemPrompt: 'same-process-system',
    memory: new SlidingWindowMemory(50),
    context: { contextWindow: 16_384, compaction: false },
    maxRounds: 3,
    tools,
    vision,
    ...options,
  })
}

function noProviderState(messages) {
  for (const message of messages) {
    assert.equal(Object.hasOwn(message, 'provider_state'), false)
    assert.equal(Object.hasOwn(message, 'provider_content'), false)
  }
}

function toolSchemaOpenAI() {
  return [{
    type: 'function',
    function: {
      name: 'inspect_image',
      description: 'Inspect and return the shared image.',
      parameters: {
        type: 'object',
        properties: { label: { type: 'string' } },
        required: ['label'],
      },
    },
  }]
}

function toolSchemaAnthropic() {
  return [{
    name: 'inspect_image',
    description: 'Inspect and return the shared image.',
    input_schema: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
    },
  }]
}

function openAIToolStream() {
  return openAISse([
    {
      model: 'openai-stream-tool-result',
      choices: [{
        index: 0,
        delta: { reasoning_content: 'shared-visible-reasoning' },
        finish_reason: null,
      }],
    },
    {
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call-stream-shared',
            type: 'function',
            function: { name: 'lookup', arguments: '{"q":"same-stream"}' },
          }],
        },
        finish_reason: null,
      }],
    },
    {
      choices: [],
      usage: {
        prompt_tokens: 40,
        completion_tokens: 6,
        prompt_tokens_details: { cached_tokens: 4 },
        completion_tokens_details: { reasoning_tokens: 2 },
      },
    },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ])
}

function openAIFinalStream() {
  return openAISse([
    {
      model: 'openai-stream-final-result',
      choices: [{
        index: 0,
        delta: { content: 'shared-stream-answer' },
        finish_reason: null,
      }],
    },
    {
      choices: [],
      usage: {
        prompt_tokens: 61,
        completion_tokens: 7,
        prompt_tokens_details: { cached_tokens: 8 },
      },
    },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ])
}

function anthropicToolStream({ signature, redacted }) {
  return anthropicSse([
    {
      event: 'message_start',
      data: {
        message: {
          id: 'msg_stream_tool_shared',
          type: 'message',
          role: 'assistant',
          model: 'anthropic-stream-tool-result',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 31,
            cache_creation_input_tokens: 3,
            cache_read_input_tokens: 2,
            output_tokens: 0,
          },
        },
      },
    },
    {
      event: 'content_block_start',
      data: { index: 0, content_block: { type: 'thinking', thinking: '' } },
    },
    {
      event: 'content_block_delta',
      data: {
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'shared-visible-reasoning' },
      },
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
      data: {
        index: 2,
        content_block: {
          type: 'tool_use',
          id: 'call-stream-shared',
          name: 'lookup',
          input: {},
        },
      },
    },
    {
      event: 'content_block_delta',
      data: {
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{"q":"same-stream"}' },
      },
    },
    { event: 'content_block_stop', data: { index: 2 } },
    {
      event: 'message_delta',
      data: {
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 6, output_tokens_details: { thinking_tokens: 2 } },
      },
    },
    { event: 'message_stop', data: {} },
  ], { requestId: 'req_anthropic_stream_tool' })
}

function anthropicFinalStream() {
  return anthropicSse([
    {
      event: 'message_start',
      data: {
        message: {
          id: 'msg_stream_final_shared',
          type: 'message',
          role: 'assistant',
          model: 'anthropic-stream-final-result',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 50,
            cache_creation_input_tokens: 5,
            cache_read_input_tokens: 3,
            output_tokens: 0,
          },
        },
      },
    },
    {
      event: 'content_block_start',
      data: { index: 0, content_block: { type: 'text', text: '' } },
    },
    {
      event: 'content_block_delta',
      data: {
        index: 0,
        delta: { type: 'text_delta', text: 'shared-stream-answer' },
      },
    },
    { event: 'content_block_stop', data: { index: 0 } },
    {
      event: 'message_delta',
      data: {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 7 },
      },
    },
    { event: 'message_stop', data: {} },
  ], { requestId: 'req_anthropic_stream_final' })
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

describe('OpenAI and Anthropic Agents share one process without protocol leakage', () => {
  test('sync tool/image runs preserve wire, memory, usage, telemetry, reset, and registry isolation', async () => {
    const openAIAdapter = resolveProtocolAdapter(OPENAI_CHAT_COMPLETIONS_PROTOCOL)
    const anthropicAdapter = resolveProtocolAdapter(ANTHROPIC_MESSAGES_PROTOCOL)
    assert.notStrictEqual(openAIAdapter, anthropicAdapter)
    assert.equal(Object.isFrozen(openAIAdapter), true)
    assert.equal(Object.isFrozen(anthropicAdapter), true)
    assert.equal(sdk.resolveProtocolAdapter, undefined)
    assert.equal(sdk.registerProtocolAdapter, undefined)

    const signature = 'anthropic-sync-signature-private'
    const redacted = 'anthropic-sync-redacted-private'
    const host = installMockHost([
      jsonResponse(openAIResponse({
        id: 'chatcmpl_same_process_tool',
        model: 'openai-sync-tool-result',
        message: {
          role: 'assistant',
          content: null,
          reasoning_content: 'openai-tool-reasoning',
          tool_calls: [{
            id: 'call-image-shared',
            type: 'function',
            function: {
              name: 'inspect_image',
              arguments: '{"label":"shared"}',
            },
          }],
        },
        finishReason: 'tool_calls',
        usage: {
          prompt_tokens: 40,
          completion_tokens: 6,
          prompt_tokens_details: { cached_tokens: 4 },
          completion_tokens_details: { reasoning_tokens: 2 },
        },
      })),
      jsonResponse(openAIResponse({
        id: 'chatcmpl_same_process_final',
        model: 'openai-sync-final-result',
        message: {
          role: 'assistant',
          content: 'shared-sync-answer',
          reasoning_content: 'openai-final-reasoning',
        },
        usage: {
          prompt_tokens: 90,
          completion_tokens: 5,
          prompt_tokens_details: { cached_tokens: 10 },
          completion_tokens_details: { reasoning_tokens: 1 },
        },
      })),
      jsonResponse(anthropicResponse({
        id: 'msg_same_process_tool',
        model: 'anthropic-sync-tool-result',
        content: [
          { type: 'thinking', thinking: 'anthropic visible thought', signature },
          { type: 'redacted_thinking', data: redacted },
          {
            type: 'tool_use',
            id: 'call-image-shared',
            name: 'inspect_image',
            input: { label: 'shared' },
          },
        ],
        stopReason: 'tool_use',
        usage: {
          input_tokens: 30,
          cache_creation_input_tokens: 5,
          cache_read_input_tokens: 4,
          output_tokens: 6,
          output_tokens_details: { thinking_tokens: 3 },
        },
      }), { headers: { 'request-id': 'req_anthropic_sync_tool' } }),
      jsonResponse(anthropicResponse({
        id: 'msg_same_process_final',
        model: 'anthropic-sync-final-result',
        content: [{ type: 'text', text: 'shared-sync-answer' }],
        usage: {
          input_tokens: 80,
          cache_creation_input_tokens: 10,
          cache_read_input_tokens: 7,
          output_tokens: 6,
        },
      }), { headers: { 'request-id': 'req_anthropic_sync_final' } }),
      jsonResponse(openAIResponse({
        id: 'chatcmpl_after_reset',
        model: 'openai-after-reset-result',
        message: { role: 'assistant', content: 'openai-after-reset' },
        usage: { prompt_tokens: 12, completion_tokens: 2 },
      })),
      jsonResponse(anthropicResponse({
        id: 'msg_after_reset',
        model: 'anthropic-after-reset-result',
        content: [{ type: 'text', text: 'anthropic-after-reset' }],
        usage: {
          input_tokens: 11,
          cache_creation_input_tokens: 1,
          cache_read_input_tokens: 1,
          output_tokens: 2,
        },
      }), { headers: { 'request-id': 'req_anthropic_after_reset' } }),
    ])

    const openAIExecutions = []
    const anthropicExecutions = []
    const openAI = makeAgent({
      protocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
      model: 'openai-same-process',
      apiKey: 'openai-same-process-key',
      tools: [imageTool(openAIExecutions)],
      vision: true,
    })
    const anthropic = makeAgent({
      protocol: ANTHROPIC_MESSAGES_PROTOCOL,
      model: 'anthropic-same-process',
      apiKey: 'anthropic-same-process-key',
      tools: [imageTool(anthropicExecutions)],
      vision: true,
    })
    const openAITelemetry = []
    const anthropicTelemetry = []
    openAI.on('llm.call', event => openAITelemetry.push(event))
    anthropic.on('llm.call', event => anthropicTelemetry.push(event))

    assert.deepEqual(openAI.mainTarget, {
      protocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
      protocolOptions: {},
    })
    assert.equal(anthropic.mainTarget.protocol, ANTHROPIC_MESSAGES_PROTOCOL)
    assert.equal(Object.isFrozen(openAI.mainTarget), true)
    assert.equal(Object.isFrozen(anthropic.mainTarget), true)

    assert.equal(await openAI.chat(IMAGE_INPUT('inspect the shared image')), 'shared-sync-answer')
    assert.equal(await anthropic.chat(IMAGE_INPUT('inspect the shared image')), 'shared-sync-answer')
    assert.deepEqual(openAIExecutions, ['shared'])
    assert.deepEqual(anthropicExecutions, ['shared'])
    assert.equal(host.consumed, 4)

    assert.deepEqual(host.requests[0], {
      url: 'https://api.openai.com/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer openai-same-process-key',
      },
      bodyText: JSON.stringify({
        model: 'openai-same-process',
        messages: [
          { role: 'system', content: 'same-process-system' },
          { role: 'user', content: IMAGE_INPUT('inspect the shared image') },
        ],
        temperature: 0.6,
        tools: toolSchemaOpenAI(),
        stream: false,
      }),
      body: {
        model: 'openai-same-process',
        messages: [
          { role: 'system', content: 'same-process-system' },
          { role: 'user', content: IMAGE_INPUT('inspect the shared image') },
        ],
        temperature: 0.6,
        tools: toolSchemaOpenAI(),
        stream: false,
      },
    })
    assert.equal(host.requests[0].body.messages[1].content[1].image_url.detail, 'low')
    assert.equal(Object.hasOwn(host.requests[0].body, 'max_tokens'), false)
    assert.equal(Object.hasOwn(host.requests[0].headers, 'x-api-key'), false)

    assert.deepEqual(host.requests[2].headers, {
      'Content-Type': 'application/json',
      'x-api-key': 'anthropic-same-process-key',
      'anthropic-version': '2026-10-21',
    })
    assert.deepEqual(host.requests[2].body, {
      model: 'anthropic-same-process',
      max_tokens: 4096,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'inspect the shared image' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: IMAGE_DATA },
          },
        ],
      }],
      system: [{ type: 'text', text: 'same-process-system' }],
      tools: toolSchemaAnthropic(),
    })
    assert.equal(Object.hasOwn(host.requests[2].body, 'temperature'), false)
    assert.equal(Object.hasOwn(host.requests[2].headers, 'Authorization'), false)

    const openAISecondMessages = host.requests[1].body.messages
    const openAIToolIndex = openAISecondMessages.findIndex(message => message.role === 'tool')
    assert.deepEqual(openAISecondMessages.find(message => message.role === 'assistant'), {
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: 'call-image-shared',
        type: 'function',
        function: { name: 'inspect_image', arguments: '{"label":"shared"}' },
      }],
      reasoning_content: 'openai-tool-reasoning',
    })
    assert.equal(openAISecondMessages[openAIToolIndex].content, 'tool-image:shared')
    assert.deepEqual(openAISecondMessages[openAIToolIndex + 1], {
      role: 'user',
      content: [
        { type: 'text', text: 'Attached image(s) from tool result:' },
        IMAGE,
      ],
    })

    const anthropicSecondMessages = host.requests[3].body.messages
    assert.deepEqual(anthropicSecondMessages[1], {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'anthropic visible thought', signature },
        { type: 'redacted_thinking', data: redacted },
        {
          type: 'tool_use',
          id: 'call-image-shared',
          name: 'inspect_image',
          input: { label: 'shared' },
        },
      ],
    })
    assert.deepEqual(anthropicSecondMessages[2], {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'call-image-shared',
        content: [
          { type: 'text', text: 'tool-image:shared' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: IMAGE_DATA },
          },
        ],
      }],
    })
    assert.equal(JSON.stringify(anthropicSecondMessages).includes('Attached image(s) from tool result:'), false)

    const openAIHistory = await openAI.memory.getMessages()
    const anthropicHistory = await anthropic.memory.getMessages()
    noProviderState(openAIHistory)
    const openAIToolMessage = openAIHistory.find(message => message.role === 'tool')
    const anthropicToolMessage = anthropicHistory.find(message => message.role === 'tool')
    assert.deepEqual(openAIToolMessage, anthropicToolMessage)
    const openAIToolTurn = openAIHistory.find(message => Array.isArray(message.tool_calls))
    const anthropicToolTurn = anthropicHistory.find(message => Array.isArray(message.tool_calls))
    assert.deepEqual({
      role: anthropicToolTurn.role,
      content: anthropicToolTurn.content,
      tool_calls: anthropicToolTurn.tool_calls,
    }, {
      role: openAIToolTurn.role,
      content: openAIToolTurn.content,
      tool_calls: openAIToolTurn.tool_calls,
    })
    assert.equal(openAIToolTurn.reasoning_content, 'openai-tool-reasoning')
    assert.equal(Object.hasOwn(openAIToolTurn, 'provider_state'), false)
    assert.equal(anthropicToolTurn.provider_state.protocol, ANTHROPIC_MESSAGES_PROTOCOL)
    assert.equal(anthropicToolTurn.provider_content.protocol, ANTHROPIC_MESSAGES_PROTOCOL)
    assert.equal(reasoningText(anthropicToolTurn), 'anthropic visible thought')
    assert.equal(reasoningText(anthropicToolTurn).includes(signature), false)
    assert.equal(reasoningText(anthropicToolTurn).includes(redacted), false)
    assert.equal(anthropicToolTurn.provider_state.replay.payload.blocks[0].signature, signature)
    assert.equal(anthropicToolTurn.provider_state.replay.payload.blocks[1].data, redacted)

    assert.equal(openAI.getTokenAnchor().totalTokens, 95)
    assert.equal(anthropic.getTokenAnchor().totalTokens, 103)
    assert.deepEqual(openAI.getLastRunMetrics().usage, {
      input_tokens: 130,
      output_tokens: 11,
      cached_tokens: 14,
      reasoning_tokens: 3,
    })
    assert.deepEqual(anthropic.getLastRunMetrics().usage, {
      input_tokens: 136,
      output_tokens: 12,
      cached_tokens: 11,
      reasoning_tokens: 3,
    })

    assert.deepEqual(openAITelemetry.map(event => ({
      system: event['gen_ai.system'],
      requestModel: event['gen_ai.request.model'],
      responseModel: event['gen_ai.response.model'],
      requestId: event['gen_ai.response.request_id'],
    })), [
      {
        system: 'openai',
        requestModel: 'openai-same-process',
        responseModel: 'openai-sync-tool-result',
        requestId: undefined,
      },
      {
        system: 'openai',
        requestModel: 'openai-same-process',
        responseModel: 'openai-sync-final-result',
        requestId: undefined,
      },
    ])
    assert.deepEqual(anthropicTelemetry.map(event => ({
      system: event['gen_ai.system'],
      requestModel: event['gen_ai.request.model'],
      responseModel: event['gen_ai.response.model'],
      requestId: event['gen_ai.response.request_id'],
    })), [
      {
        system: 'anthropic',
        requestModel: 'anthropic-same-process',
        responseModel: 'anthropic-sync-tool-result',
        requestId: 'req_anthropic_sync_tool',
      },
      {
        system: 'anthropic',
        requestModel: 'anthropic-same-process',
        responseModel: 'anthropic-sync-final-result',
        requestId: 'req_anthropic_sync_final',
      },
    ])
    assert.equal(JSON.stringify(openAITelemetry).includes(signature), false)
    assert.equal(JSON.stringify(anthropicTelemetry).includes(signature), false)
    assert.equal(JSON.stringify(anthropicTelemetry).includes(redacted), false)

    const openAITarget = openAI.mainTarget
    const anthropicTarget = anthropic.mainTarget
    assert.equal(openAI.reset(), undefined)
    assert.equal(anthropic.reset(), undefined)
    assert.strictEqual(openAI.mainTarget, openAITarget)
    assert.strictEqual(anthropic.mainTarget, anthropicTarget)
    assert.equal(openAI.getTokenAnchor(), null)
    assert.equal(anthropic.getTokenAnchor(), null)
    assert.equal(openAI.getLastRunMetrics(), null)
    assert.equal(anthropic.getLastRunMetrics(), null)
    assert.deepEqual(await openAI.memory.getMessages(), [
      { role: 'system', content: 'same-process-system' },
    ])
    assert.deepEqual(await anthropic.memory.getMessages(), [
      { role: 'system', content: 'same-process-system' },
    ])

    assert.equal(await openAI.chat('after reset'), 'openai-after-reset')
    assert.equal(await anthropic.chat('after reset'), 'anthropic-after-reset')
    assert.deepEqual(host.requests[4].body, {
      model: 'openai-same-process',
      messages: [
        { role: 'system', content: 'same-process-system' },
        { role: 'user', content: 'after reset' },
      ],
      temperature: 0.6,
      tools: toolSchemaOpenAI(),
      stream: false,
    })
    assert.deepEqual(host.requests[5].body, {
      model: 'anthropic-same-process',
      max_tokens: 4096,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'after reset' }],
      }],
      system: [{ type: 'text', text: 'same-process-system' }],
      tools: toolSchemaAnthropic(),
    })
    assert.equal(JSON.stringify(host.requests[4].body).includes(signature), false)
    assert.equal(JSON.stringify(host.requests[5].body).includes(signature), false)
    assert.equal(openAI.getTokenAnchor().totalTokens, 14)
    assert.equal(anthropic.getTokenAnchor().totalTokens, 15)

    assert.strictEqual(
      resolveProtocolAdapter(OPENAI_CHAT_COMPLETIONS_PROTOCOL),
      openAIAdapter,
    )
    assert.strictEqual(
      resolveProtocolAdapter(ANTHROPIC_MESSAGES_PROTOCOL),
      anthropicAdapter,
    )
  })

  test('stream text/tool runs expose identical public control flow without thinking leakage', async () => {
    const signature = 'anthropic-stream-signature-private'
    const redacted = 'anthropic-stream-redacted-private'
    const host = installMockHost([
      () => openAIToolStream(),
      () => openAIFinalStream(),
      () => anthropicToolStream({ signature, redacted }),
      () => anthropicFinalStream(),
    ])
    const openAIExecutions = []
    const anthropicExecutions = []
    const openAI = makeAgent({
      protocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
      model: 'openai-stream-same-process',
      apiKey: 'openai-stream-key',
      tools: [lookupTool(openAIExecutions)],
    })
    const anthropic = makeAgent({
      protocol: ANTHROPIC_MESSAGES_PROTOCOL,
      model: 'anthropic-stream-same-process',
      apiKey: 'anthropic-stream-key',
      tools: [lookupTool(anthropicExecutions)],
    })
    const openAITelemetry = []
    const anthropicTelemetry = []
    openAI.on('llm.call', event => openAITelemetry.push(event))
    anthropic.on('llm.call', event => anthropicTelemetry.push(event))

    const openAIEvents = []
    for await (const event of openAI.stream('run the shared stream lookup')) {
      openAIEvents.push(event)
    }
    const anthropicEvents = []
    for await (const event of anthropic.stream('run the shared stream lookup')) {
      anthropicEvents.push(event)
    }

    const expectedEvents = [
      { type: 'reasoning', content: 'shared-visible-reasoning' },
      {
        type: 'tool_call',
        index: 0,
        toolCall: {
          id: 'call-stream-shared',
          type: 'function',
          name: 'lookup',
          arguments: '{"q":"same-stream"}',
        },
      },
      { type: 'tool_start', name: 'lookup', arguments: { q: 'same-stream' } },
      { type: 'tool_end', name: 'lookup', result: 'value:same-stream' },
      { type: 'delta', content: 'shared-stream-answer' },
      { type: 'done', content: 'shared-stream-answer', stopReason: 'completed' },
    ]
    assert.deepEqual(openAIEvents, expectedEvents)
    assert.deepEqual(anthropicEvents, expectedEvents)
    assert.equal(openAIEvents.filter(event => event.type === 'done').length, 1)
    assert.equal(anthropicEvents.filter(event => event.type === 'done').length, 1)
    assert.equal(JSON.stringify(anthropicEvents).includes(signature), false)
    assert.equal(JSON.stringify(anthropicEvents).includes(redacted), false)
    assert.deepEqual(openAIExecutions, ['same-stream'])
    assert.deepEqual(anthropicExecutions, ['same-stream'])

    assert.deepEqual(host.requests.map(request => ({
      url: request.url,
      authorization: request.headers.Authorization,
      anthropicKey: request.headers['x-api-key'],
      stream: request.body.stream,
      streamOptions: request.body.stream_options,
    })), [
      {
        url: 'https://api.openai.com/v1/chat/completions',
        authorization: 'Bearer openai-stream-key',
        anthropicKey: undefined,
        stream: true,
        streamOptions: { include_usage: true },
      },
      {
        url: 'https://api.openai.com/v1/chat/completions',
        authorization: 'Bearer openai-stream-key',
        anthropicKey: undefined,
        stream: true,
        streamOptions: { include_usage: true },
      },
      {
        url: 'https://api.anthropic.com/v1/messages',
        authorization: undefined,
        anthropicKey: 'anthropic-stream-key',
        stream: true,
        streamOptions: undefined,
      },
      {
        url: 'https://api.anthropic.com/v1/messages',
        authorization: undefined,
        anthropicKey: 'anthropic-stream-key',
        stream: true,
        streamOptions: undefined,
      },
    ])

    const openAIHistory = await openAI.memory.getMessages()
    const anthropicHistory = await anthropic.memory.getMessages()
    noProviderState(openAIHistory)
    assert.equal(
      openAIHistory.find(message => Array.isArray(message.tool_calls)).reasoning_content,
      'shared-visible-reasoning',
    )
    const anthropicToolTurn = anthropicHistory.find(message => Array.isArray(message.tool_calls))
    assert.equal(reasoningText(anthropicToolTurn), 'shared-visible-reasoning')
    assert.equal(anthropicToolTurn.provider_state.replay.payload.blocks[0].signature, signature)
    assert.equal(anthropicToolTurn.provider_state.replay.payload.blocks[1].data, redacted)
    assert.equal(reasoningText(anthropicToolTurn).includes(signature), false)
    assert.equal(reasoningText(anthropicToolTurn).includes(redacted), false)

    assert.equal(openAI.getTokenAnchor().totalTokens, 68)
    assert.equal(anthropic.getTokenAnchor().totalTokens, 65)
    assert.deepEqual(openAI.getLastRunMetrics().usage, {
      input_tokens: 101,
      output_tokens: 13,
      cached_tokens: 12,
      reasoning_tokens: 2,
    })
    assert.deepEqual(anthropic.getLastRunMetrics().usage, {
      input_tokens: 94,
      output_tokens: 13,
      cached_tokens: 5,
      reasoning_tokens: 2,
    })
    assert.deepEqual(openAITelemetry.map(event => ({
      system: event['gen_ai.system'],
      requestModel: event['gen_ai.request.model'],
      responseModel: event['gen_ai.response.model'],
      requestId: event['gen_ai.response.request_id'],
    })), [
      {
        system: 'openai',
        requestModel: 'openai-stream-same-process',
        responseModel: 'openai-stream-tool-result',
        requestId: undefined,
      },
      {
        system: 'openai',
        requestModel: 'openai-stream-same-process',
        responseModel: 'openai-stream-final-result',
        requestId: undefined,
      },
    ])
    assert.deepEqual(anthropicTelemetry.map(event => ({
      system: event['gen_ai.system'],
      requestModel: event['gen_ai.request.model'],
      responseModel: event['gen_ai.response.model'],
      requestId: event['gen_ai.response.request_id'],
    })), [
      {
        system: 'anthropic',
        requestModel: 'anthropic-stream-same-process',
        responseModel: 'anthropic-stream-tool-result',
        requestId: 'req_anthropic_stream_tool',
      },
      {
        system: 'anthropic',
        requestModel: 'anthropic-stream-same-process',
        responseModel: 'anthropic-stream-final-result',
        requestId: 'req_anthropic_stream_final',
      },
    ])
    assert.equal(JSON.stringify(anthropicTelemetry).includes(signature), false)
    assert.equal(JSON.stringify(anthropicTelemetry).includes(redacted), false)
  })

  test('opposite-protocol sidecars stay isolated and never receive image bytes or replace the main anchor', async () => {
    const intentText = JSON.stringify({
      clarity: 'CLEAR',
      complexity: 'SIMPLE',
      recommendedStrategy: 'react',
      reasoning: 'same-process sidecar fixture',
      filteredToolNames: [],
    })
    const host = installMockHost([
      jsonResponse(anthropicResponse({
        id: 'msg_anthropic_sidecar',
        model: 'anthropic-sidecar-result',
        content: [{ type: 'text', text: intentText }],
        usage: { input_tokens: 100, output_tokens: 10 },
      }), { headers: { 'request-id': 'req_anthropic_sidecar' } }),
      jsonResponse(openAIResponse({
        id: 'chatcmpl_openai_main',
        model: 'openai-main-result',
        message: { role: 'assistant', content: 'openai-main-answer' },
        usage: { prompt_tokens: 40, completion_tokens: 5 },
      })),
      jsonResponse(openAIResponse({
        id: 'chatcmpl_openai_sidecar',
        model: 'openai-sidecar-result',
        message: { role: 'assistant', content: intentText },
        usage: { prompt_tokens: 200, completion_tokens: 20 },
      })),
      jsonResponse(anthropicResponse({
        id: 'msg_anthropic_main',
        model: 'anthropic-main-result',
        content: [{ type: 'text', text: 'anthropic-main-answer' }],
        usage: {
          input_tokens: 20,
          cache_creation_input_tokens: 3,
          cache_read_input_tokens: 2,
          output_tokens: 4,
        },
      }), { headers: { 'request-id': 'req_anthropic_main' } }),
    ])

    const openAIMain = makeAgent({
      protocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
      model: 'openai-main-model',
      apiKey: 'openai-main-key',
      vision: true,
      enableIntentRecognition: true,
      simpleProvider: 'anthropic',
      simpleApiKey: 'anthropic-sidecar-key',
      simpleModel: 'anthropic-sidecar-model',
      simpleProtocol: ANTHROPIC_MESSAGES_PROTOCOL,
    })
    const anthropicMain = makeAgent({
      protocol: ANTHROPIC_MESSAGES_PROTOCOL,
      model: 'anthropic-main-model',
      apiKey: 'anthropic-main-key',
      vision: true,
      enableIntentRecognition: true,
      simpleProvider: 'openai',
      simpleApiKey: 'openai-sidecar-key',
      simpleModel: 'openai-sidecar-model',
      simpleProtocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
    })
    const openAIMainTelemetry = []
    const anthropicMainTelemetry = []
    openAIMain.on('llm.call', event => openAIMainTelemetry.push(event))
    anthropicMain.on('llm.call', event => anthropicMainTelemetry.push(event))

    assert.equal(
      await openAIMain.chat(IMAGE_INPUT('analyze the image with the isolated sidecar')),
      'openai-main-answer',
    )
    assert.equal(
      await anthropicMain.chat(IMAGE_INPUT('analyze the image with the isolated sidecar')),
      'anthropic-main-answer',
    )

    assert.deepEqual([
      openAIMain.mainTarget.protocol,
      openAIMain.simpleTarget.protocol,
      anthropicMain.mainTarget.protocol,
      anthropicMain.simpleTarget.protocol,
    ], [
      OPENAI_CHAT_COMPLETIONS_PROTOCOL,
      ANTHROPIC_MESSAGES_PROTOCOL,
      ANTHROPIC_MESSAGES_PROTOCOL,
      OPENAI_CHAT_COMPLETIONS_PROTOCOL,
    ])

    assert.deepEqual(host.requests.map(request => ({
      authorization: request.headers.Authorization,
      anthropicKey: request.headers['x-api-key'],
      model: request.body.model,
    })), [
      {
        authorization: undefined,
        anthropicKey: 'anthropic-sidecar-key',
        model: 'anthropic-sidecar-model',
      },
      {
        authorization: 'Bearer openai-main-key',
        anthropicKey: undefined,
        model: 'openai-main-model',
      },
      {
        authorization: 'Bearer openai-sidecar-key',
        anthropicKey: undefined,
        model: 'openai-sidecar-model',
      },
      {
        authorization: undefined,
        anthropicKey: 'anthropic-main-key',
        model: 'anthropic-main-model',
      },
    ])

    assert.equal(host.requests[0].body.messages.length, 1)
    assert.match(host.requests[0].body.messages[0].content[0].text, /\[image png /)
    assert.equal(host.requests[0].bodyText.includes(IMAGE_DATA), false)
    assert.equal(Object.hasOwn(host.requests[0].body, 'thinking'), false)
    assert.equal(Object.hasOwn(host.requests[0].body, 'output_config'), false)
    assert.match(host.requests[2].body.messages.at(-1).content, /\[image png /)
    assert.equal(host.requests[2].bodyText.includes(IMAGE_DATA), false)
    assert.equal(host.requests[1].bodyText.includes(IMAGE_DATA), true)
    assert.equal(host.requests[3].bodyText.includes(IMAGE_DATA), true)

    assert.equal(openAIMain.getTokenAnchor().totalTokens, 45)
    assert.equal(anthropicMain.getTokenAnchor().totalTokens, 29)
    assert.deepEqual(openAIMainTelemetry.map(event => [
      event['gen_ai.operation.name'],
      event['gen_ai.system'],
      event['gen_ai.request.model'],
      event['gen_ai.response.request_id'],
    ]), [
      ['agent.intent', 'anthropic', 'anthropic-sidecar-model', 'req_anthropic_sidecar'],
      ['agent.chat', 'openai', 'openai-main-model', undefined],
    ])
    assert.deepEqual(anthropicMainTelemetry.map(event => [
      event['gen_ai.operation.name'],
      event['gen_ai.system'],
      event['gen_ai.request.model'],
      event['gen_ai.response.request_id'],
    ]), [
      ['agent.intent', 'openai', 'openai-sidecar-model', undefined],
      ['agent.chat', 'anthropic', 'anthropic-main-model', 'req_anthropic_main'],
    ])

    noProviderState(await openAIMain.memory.getMessages())
    const anthropicAssistant = (await anthropicMain.memory.getMessages())
      .find(message => message.role === 'assistant')
    assert.equal(anthropicAssistant.provider_state.protocol, ANTHROPIC_MESSAGES_PROTOCOL)
    assert.equal(anthropicAssistant.provider_content.protocol, ANTHROPIC_MESSAGES_PROTOCOL)
  })
})
