import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { Agent } from './agent.js'
import { contentResult, imagePart, UnsupportedContentError } from './content/index.js'
import { defaultTokenBudget } from './context-manager.js'
import { SlidingWindowMemory } from './memory.js'
import { reasoningText } from './reasoning.js'
import { MemorySpillStore, utf8Bytes } from './spill/index.js'
import { defineTool } from './tool.js'

const ORIGINAL_FETCH = globalThis.fetch

function pngBytes(width, height, padBytes = 0) {
  const bytes = Buffer.alloc(33 + padBytes)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

const OLD_IMAGE = imagePart(pngBytes(64, 48, 40_000))
const CURRENT_IMAGE = imagePart(pngBytes(80, 60, 60_000))
const imageMessage = (text, image = CURRENT_IMAGE) => [{ type: 'text', text }, image]
const imageData = part => part.image_url.url.slice(part.image_url.url.indexOf(',') + 1)

function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

let responseId = 0
function openAIResponse(message, finishReason = 'stop') {
  return jsonResponse({
    id: `chatcmpl-cross-${++responseId}`,
    model: 'openai-cross-result',
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: { prompt_tokens: 12, completion_tokens: 5 },
  })
}

function anthropicResponse(content, stopReason = 'end_turn') {
  return jsonResponse({
    id: `msg_cross_${++responseId}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-cross-result',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 5 },
  })
}

function sseResponse(records, { named = false } = {}) {
  const source = records.map(record => {
    if (record === '[DONE]') return 'data: [DONE]\n\n'
    if (named) {
      return `event: ${record.event}\ndata: ${JSON.stringify({ type: record.event, ...record.data })}\n\n`
    }
    return `data: ${JSON.stringify(record)}\n\n`
  }).join('')
  return new Response(source, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function openAIToolStream() {
  return sseResponse([
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call-dump',
            type: 'function',
            function: { name: 'dump', arguments: '{}' },
          }],
        },
      }],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    '[DONE]',
  ])
}

function openAIFinalStream(text) {
  return sseResponse([
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    '[DONE]',
  ])
}

function anthropicStreamStart() {
  return {
    event: 'message_start',
    data: {
      message: {
        id: `msg_cross_stream_${++responseId}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-cross-stream-result',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
  }
}

function anthropicToolStream() {
  return sseResponse([
    anthropicStreamStart(),
    {
      event: 'content_block_start',
      data: {
        index: 0,
        content_block: { type: 'tool_use', id: 'call-dump', name: 'dump', input: {} },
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
  ], { named: true })
}

function anthropicFinalStream(text) {
  return sseResponse([
    anthropicStreamStart(),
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
  ], { named: true })
}

const PROTOCOL_CASES = [
  {
    name: 'OpenAI Chat Completions',
    options: {
      provider: 'openai',
      protocol: 'openai-chat-completions',
      url: 'https://openai.cross.test/v1/chat/completions',
      apiKey: 'openai-cross-key',
      model: 'openai-cross-model',
    },
    final: text => openAIResponse({ role: 'assistant', content: text }),
    toolTurn({ name, reasoning } = {}) {
      return openAIResponse({
        role: 'assistant',
        content: null,
        ...(reasoning === undefined ? {} : { reasoning_content: reasoning }),
        tool_calls: [{
          id: `call-${name}`,
          type: 'function',
          function: { name, arguments: '{}' },
        }],
      }, 'tool_calls')
    },
    toolStream: openAIToolStream,
    finalStream: openAIFinalStream,
  },
  {
    name: 'Anthropic Messages',
    options: {
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      url: 'https://anthropic.cross.test/v1/messages',
      apiKey: 'anthropic-cross-key',
      model: 'claude-cross-model',
    },
    final: text => anthropicResponse([{ type: 'text', text }]),
    toolTurn({ name, thinking } = {}) {
      return anthropicResponse([
        ...(thinking ?? []),
        { type: 'tool_use', id: `call-${name}`, name, input: {} },
      ], 'tool_use')
    },
    toolStream: anthropicToolStream,
    finalStream: anthropicFinalStream,
  },
]

function installFetch(responses) {
  const requests = []
  let index = 0
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), ...init, body: JSON.parse(init.body) })
    if (index >= responses.length) throw new Error('mock fetch response queue exhausted')
    const response = responses[index++]
    return typeof response === 'function' ? response() : response
  }
  return requests
}

function makeAgent(protocolCase, options = {}) {
  return new Agent({
    ...protocolCase.options,
    memory: new SlidingWindowMemory(50),
    context: { contextWindow: 131_072, compaction: false },
    maxRounds: 4,
    ...options,
  })
}

function tool(name, execute) {
  return defineTool({
    name,
    description: `${name} fixture`,
    parameters: { type: 'object', properties: {} },
    execute,
  })
}

async function nonSystemMessages(agent) {
  return (await agent.memory.getMessages()).filter(message => message.role !== 'system')
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

// Validates: Requirements 7.5, 7.7, 7.8, 7.9, 16.16, 18.22
for (const protocolCase of PROTOCOL_CASES) {
  describe(`${protocolCase.name}: multimodal projection and text identity`, () => {
    it('projects old images before context pricing and excludes base64 from text-token accounting', async () => {
      const requests = installFetch([
        protocolCase.final('first'),
        protocolCase.final('second'),
      ])
      const agent = makeAgent(protocolCase, {
        vision: true,
        tokenBudget: defaultTokenBudget(),
        imageLimits: { maxImages: 1, countQuantum: 1 },
        imageTokenEstimator: () => 5000,
      })
      const assemblies = []
      agent.on('context.assembled', event => assemblies.push(event))

      assert.equal(await agent.chat(imageMessage('old image', OLD_IMAGE)), 'first')
      assert.equal(await agent.chat(imageMessage('current image', CURRENT_IMAGE)), 'second')

      assert.equal(assemblies.length, 2)
      assert.ok(
        assemblies[1].historyTokens >= 5000 && assemblies[1].historyTokens < 10_000,
        `historyTokens=${assemblies[1].historyTokens}`,
      )
      const secondWire = JSON.stringify(requests[1].body)
      assert.equal(secondWire.includes(imageData(OLD_IMAGE)), false)
      assert.equal(secondWire.includes(imageData(CURRENT_IMAGE)), true)
      assert.equal(secondWire.includes('image omitted to fit request image limits'), true)
    })

    it('folds text-only parts to a Canonical string and keeps the protocol-specific wire exact', async () => {
      const requests = installFetch([protocolCase.final('plain answer')])
      const agent = makeAgent(protocolCase)

      assert.equal(await agent.chat([{ type: 'text', text: 'plain text' }]), 'plain answer')
      assert.equal((await nonSystemMessages(agent))[0].content, 'plain text')

      if (protocolCase.options.protocol === 'openai-chat-completions') {
        assert.deepEqual(requests[0].body.messages, [
          { role: 'system', content: 'You are a helpful assistant.' },
          { role: 'user', content: 'plain text' },
        ])
      } else {
        assert.deepEqual(requests[0].body.system, [
          { type: 'text', text: 'You are a helpful assistant.' },
        ])
        assert.deepEqual(requests[0].body.messages, [
          { role: 'user', content: [{ type: 'text', text: 'plain text' }] },
        ])
      }
    })

    it('rejects user images before memory and before protocol dispatch', async () => {
      let dispatches = 0
      globalThis.fetch = async () => {
        dispatches++
        throw new Error('must not dispatch')
      }
      const agent = makeAgent(protocolCase)

      await assert.rejects(
        agent.chat(imageMessage('blocked')),
        error => error instanceof UnsupportedContentError && error.code === 'vision_disabled',
      )
      assert.deepEqual(await nonSystemMessages(agent), [])
      assert.equal(dispatches, 0)
    })
  })
}

// Validates: Requirements 4.12, 7.4, 7.5, 7.7, 8.7, 16.16, 18.22
for (const protocolCase of PROTOCOL_CASES) {
  describe(`${protocolCase.name}: tool image ownership and reasoning state`, () => {
    it('keeps Canonical tool parts while applying only the selected adapter final wire projection', async () => {
      const signature = 'opaque-signature-cross-protocol'
      const redacted = 'opaque-redacted-cross-protocol'
      const thinking = [
        { type: 'thinking', thinking: 'visible plan', signature },
        { type: 'redacted_thinking', data: redacted },
      ]
      const requests = installFetch([
        protocolCase.toolTurn({ name: 'render', reasoning: 'visible plan', thinking }),
        protocolCase.final('rendered'),
      ])
      const agent = makeAgent(protocolCase, {
        vision: true,
        tools: [tool('render', async () => contentResult([
          { type: 'text', text: 'chart ready' },
          CURRENT_IMAGE,
        ]))],
      })

      assert.equal(await agent.chat('draw'), 'rendered')
      const history = await nonSystemMessages(agent)
      const storedTool = history.find(message => message.role === 'tool')
      assert.deepEqual(storedTool.content, [
        { type: 'text', text: 'chart ready' },
        CURRENT_IMAGE,
      ])

      const secondMessages = requests[1].body.messages
      if (protocolCase.options.protocol === 'openai-chat-completions') {
        const assistant = secondMessages.find(message => message.role === 'assistant')
        const toolIndex = secondMessages.findIndex(message => message.role === 'tool')
        assert.equal(assistant.reasoning_content, 'visible plan')
        assert.equal(secondMessages[toolIndex].content, 'chart ready')
        assert.deepEqual(secondMessages[toolIndex + 1], {
          role: 'user',
          content: [
            { type: 'text', text: 'Attached image(s) from tool result:' },
            CURRENT_IMAGE,
          ],
        })
        assert.equal(history.some(message => message.provider_state), false)
      } else {
        const assistant = secondMessages.find(message => message.role === 'assistant')
        assert.deepEqual(assistant.content, [
          ...thinking,
          { type: 'tool_use', id: 'call-render', name: 'render', input: {} },
        ])
        assert.deepEqual(secondMessages.at(-1), {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'call-render',
            content: [
              { type: 'text', text: 'chart ready' },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: imageData(CURRENT_IMAGE),
                },
              },
            ],
          }],
        })
        const providerTurn = history.find(message => message.provider_state)
        assert.equal(reasoningText(providerTurn), 'visible plan')
        assert.equal(providerTurn.provider_state.replay.payload.blocks[0].signature, signature)
        assert.equal(providerTurn.provider_state.replay.payload.blocks[1].data, redacted)
        assert.equal(JSON.stringify(await agent.getLastRunMetrics()).includes(signature), false)
        assert.equal(JSON.stringify(await agent.getLastRunMetrics()).includes(redacted), false)
      }
    })

    it('turns a tool image into a paired tool-level failure when vision is disabled', async () => {
      const requests = installFetch([
        protocolCase.toolTurn({ name: 'render' }),
        protocolCase.final('recovered'),
      ])
      const calls = []
      const agent = makeAgent(protocolCase, {
        tools: [tool('render', async () => contentResult([CURRENT_IMAGE]))],
      })
      agent.on('tool.call', event => calls.push(event))

      assert.equal(await agent.chat('draw'), 'recovered')
      assert.equal(calls.length, 1)
      assert.equal(calls[0].ok, false)
      assert.equal(calls[0].errorKind, 'unsupported_content')
      const secondWire = JSON.stringify(requests[1].body)
      assert.equal(secondWire.includes(imageData(CURRENT_IMAGE)), false)
      assert.match(secondWire, /returned image content.*vision is disabled/)
      const storedTool = (await nonSystemMessages(agent)).find(message => message.role === 'tool')
      assert.equal(typeof storedTool.content, 'string')
    })
  })
}

// Validates: Requirements 4.12, 16.16, 18.22
for (const protocolCase of PROTOCOL_CASES) {
  describe(`${protocolCase.name}: spill hook ordering and lifecycle`, () => {
    const raw = `HEAD-${'界'.repeat(2500)}-TAIL`

    it('runs afterToolCall before byte-capped spill and reset clears the original session', async () => {
      const store = new MemorySpillStore()
      const seenByHook = []
      const requests = installFetch([
        protocolCase.toolTurn({ name: 'dump' }),
        protocolCase.final('done'),
      ])
      const agent = makeAgent(protocolCase, {
        tools: [tool('dump', async () => raw)],
        hooks: { afterToolCall: (_name, _args, result) => seenByHook.push(result) },
        spill: { maxToolResultBytes: 500, store },
      })

      assert.equal(await agent.chat('dump it'), 'done')
      assert.deepEqual(seenByHook, [raw])
      const storedTool = (await nonSystemMessages(agent)).find(message => message.role === 'tool')
      assert.notEqual(storedTool.content, raw)
      assert.ok(utf8Bytes(storedTool.content) <= 500)
      const locator = storedTool.content.match(/spill:\/\/[^\s]+/)?.[0]
      assert.ok(locator)
      assert.equal(JSON.stringify(requests[1].body).includes(locator), true)
      assert.equal(await store.readText(locator), raw)

      assert.equal(agent.reset(), undefined)
      await new Promise(resolve => setTimeout(resolve, 20))
      await assert.rejects(() => store.readText(locator), /不存在|已被清理/)
    })

    it('keeps the original result when spill storage fails', async () => {
      const warnings = []
      const brokenStore = {
        async saveText() { throw new Error('storage unavailable') },
        async readText() {},
        async clear() {},
      }
      const requests = installFetch([
        protocolCase.toolTurn({ name: 'dump' }),
        protocolCase.final('done'),
      ])
      const agent = makeAgent(protocolCase, {
        tools: [tool('dump', async () => raw)],
        spill: {
          maxToolResultBytes: 500,
          store: brokenStore,
          onWarn: warning => warnings.push(warning),
        },
      })

      assert.equal(await agent.chat('dump it'), 'done')
      const storedTool = (await nonSystemMessages(agent)).find(message => message.role === 'tool')
      assert.equal(storedTool.content, raw)
      assert.equal(JSON.stringify(requests[1].body).includes(raw), true)
      assert.ok(warnings.length > 0)
    })

    it('keeps the same afterToolCall → spill order in the streaming ReAct loop', async () => {
      const seenByHook = []
      installFetch([
        () => protocolCase.toolStream(),
        () => protocolCase.finalStream('stream done'),
      ])
      const agent = makeAgent(protocolCase, {
        tools: [tool('dump', async () => raw)],
        hooks: { afterToolCall: (_name, _args, result) => seenByHook.push(result) },
        spill: { maxToolResultBytes: 500, store: new MemorySpillStore() },
      })
      const events = []

      for await (const event of agent.stream('dump it')) events.push(event)

      assert.deepEqual(seenByHook, [raw])
      const toolEnd = events.find(event => event.type === 'tool_end')
      assert.equal(typeof toolEnd.result, 'string')
      assert.notEqual(toolEnd.result, raw)
      assert.ok(utf8Bytes(toolEnd.result) <= 500)
      assert.match(toolEnd.result, /spill:\/\//)
      assert.equal(events.at(-1).content, 'stream done')
    })
  })
}
