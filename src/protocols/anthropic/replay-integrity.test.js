import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { attachModelTurn } from '../../model-io/attach-turn.js'
import {
  createLocalFunctionTool,
  createModelRequestFromMessages,
} from '../../model-io/model-request.js'
import {
  LlmProtocolAdaptationError,
  resolveProtocolAdapter,
} from '../index.js'
import {
  decodeAnthropicResponse,
  projectAnthropicProviderContent,
} from './response.js'

const PROTOCOL = 'anthropic-messages'
const API_KEY = 'anthropic-prefix-api-key-secret'
const RUNTIME_NOTE = 'runtime system note secret sentinel'
const SKILL_NOTE = 'skill listing note secret sentinel'
const USER_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'
const TOOL_IMAGE = 'https://images.example.test/tool-result-secret.png'
const SIGNATURE = 'thinking-signature-secret-sentinel'
const REDACTED_DATA = 'redacted-thinking-secret-sentinel'

function target(overrides = {}) {
  return {
    protocol: PROTOCOL,
    protocolOptions: {
      version: '2026-10-21',
      thinking: { type: 'adaptive' },
      ...overrides,
    },
  }
}

function dynamicTools(schemaSuffix = 'string') {
  return [
    createLocalFunctionTool({
      name: 'local_release_lookup',
      description: 'Locally inspect a release record',
      inputSchema: {
        type: 'object',
        properties: {
          release: { type: 'string' },
        },
        required: ['release'],
        additionalProperties: false,
      },
    }),
    createLocalFunctionTool({
      name: 'mcp_workspace_lookup',
      description: 'Dynamically mounted MCP workspace lookup',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: schemaSuffix },
        },
        required: ['query'],
        additionalProperties: false,
      },
    }),
  ]
}

function prefixMessages() {
  return [
    { role: 'system', content: RUNTIME_NOTE },
    { role: 'system', content: SKILL_NOTE },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Inspect this earlier image.' },
        { type: 'image_url', image_url: { url: USER_IMAGE } },
      ],
    },
    {
      role: 'assistant',
      content: 'I will inspect the workspace.',
      tool_calls: [{
        id: 'call-prefix-1',
        type: 'function',
        function: {
          name: 'mcp_workspace_lookup',
          arguments: '{"query":"release"}',
        },
      }],
    },
    {
      role: 'tool',
      tool_call_id: 'call-prefix-1',
      name: 'mcp_workspace_lookup',
      content: [
        { type: 'text', text: 'Workspace result.' },
        { type: 'image_url', image_url: { url: TOOL_IMAGE } },
      ],
    },
    { role: 'user', content: 'Use the result and continue.' },
  ]
}

function modelRequest({
  messages,
  tools = dynamicTools(),
  generation = { maxOutputTokens: 4096 },
  selectedTarget = target(),
} = {}) {
  return createModelRequestFromMessages({
    model: 'claude-prefix-test',
    messages,
    tools,
    generation,
    target: selectedTarget,
    resolveAdapter: resolveProtocolAdapter,
  })
}

function rawResponse() {
  return {
    id: 'msg-prefix-response',
    type: 'message',
    role: 'assistant',
    model: 'claude-prefix-test',
    content: [
      { type: 'thinking', thinking: 'visible reasoning', signature: SIGNATURE },
      { type: 'redacted_thinking', data: REDACTED_DATA },
      { type: 'text', text: 'Recorded answer.' },
    ],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 20, output_tokens: 5 },
  }
}

async function recordedScenario() {
  const adapter = resolveProtocolAdapter(PROTOCOL)
  const messages = prefixMessages()
  const tools = dynamicTools()
  const initialRequest = modelRequest({ messages, tools })
  const initialPrepared = await adapter.prepareRequest({
    apiKey: API_KEY,
    request: initialRequest,
    target: initialRequest.target,
    runtime: 'node',
  })
  const result = decodeAnthropicResponse(rawResponse(), {
    prefixDigest: initialPrepared.requestContext.prefixDigest,
  })
  const entry = attachModelTurn(result, adapter)
  return { adapter, entry, initialPrepared, messages, tools }
}

function replayMessages(messages, entry) {
  return [
    ...structuredClone(messages),
    entry,
    { role: 'user', content: 'Continue after the preserved turn.' },
  ]
}

function assertSanitizedPrefixError(error) {
  assert.equal(error instanceof LlmProtocolAdaptationError, true)
  assert.equal(error.code, 'anthropic_thinking_prefix_mismatch')
  assert.equal(error.contentType, 'provider-replay-prefix')
  assert.match(error.message, /system, tools, or earlier messages/)
  for (const protectedValue of [
    API_KEY,
    RUNTIME_NOTE,
    SKILL_NOTE,
    USER_IMAGE,
    TOOL_IMAGE,
    SIGNATURE,
    REDACTED_DATA,
  ]) {
    assert.equal(error.message.includes(protectedValue), false)
    assert.equal(JSON.stringify(error).includes(protectedValue), false)
  }
  return true
}

// Validates: Requirements 8.9, 8.10, 8.11, 8.14, 15.1
describe('Anthropic replay prefix digest recording and validation', () => {
  it('records the actual projected prefix and accepts an unchanged replay', async () => {
    const { adapter, entry, initialPrepared, messages, tools } = await recordedScenario()
    const recordedDigest = initialPrepared.requestContext.prefixDigest

    assert.match(recordedDigest, /^[0-9a-f]{64}$/)
    assert.deepEqual(entry.provider_state.replay.payload.integrity, {
      prefixDigest: recordedDigest,
    })
    assert.deepEqual(entry.provider_content, projectAnthropicProviderContent(entry.provider_state))
    assert.equal(entry.provider_content.prefix_digest, recordedDigest)

    const request = modelRequest({
      messages: replayMessages(messages, entry),
      tools,
    })
    const prepared = await adapter.prepareRequest({
      apiKey: API_KEY,
      request,
      target: request.target,
      runtime: 'node',
    })

    assert.equal(prepared.requestContext.replayPrefixDigests.length, 1)
    assert.equal(
      prepared.requestContext.replayPrefixDigests[0].prefixDigest,
      recordedDigest,
    )
    assert.match(prepared.requestContext.prefixDigest, /^[0-9a-f]{64}$/)
    assert.notEqual(prepared.requestContext.prefixDigest, recordedDigest)

    const safeContext = JSON.stringify(prepared.requestContext)
    for (const rawPrefixValue of [
      API_KEY,
      RUNTIME_NOTE,
      SKILL_NOTE,
      USER_IMAGE,
      TOOL_IMAGE,
      SIGNATURE,
      REDACTED_DATA,
    ]) {
      assert.equal(safeContext.includes(rawPrefixValue), false)
    }
  })

  it('excludes non-prefix generation, thinking, and stream controls', async () => {
    const { adapter, entry, messages, tools } = await recordedScenario()
    const request = modelRequest({
      messages: replayMessages(messages, entry),
      tools,
      generation: {
        maxOutputTokens: 8192,
        reasoningEffort: 'high',
        temperature: 0.9,
      },
      selectedTarget: target({ thinking: { type: 'disabled' } }),
    })

    const prepared = await adapter.prepareRequest({
      apiKey: API_KEY,
      request,
      target: request.target,
      stream: true,
      runtime: 'node',
    })

    assert.equal(prepared.wireBody.max_tokens, 8192)
    assert.equal(prepared.wireBody.stream, true)
    assert.deepEqual(prepared.wireBody.output_config, { effort: 'high' })
    assert.deepEqual(prepared.wireBody.thinking, { type: 'disabled' })
  })

  const mutationCases = [
    {
      name: 'runtime system note mutation',
      mutate(messages) {
        messages[0].content = `${RUNTIME_NOTE} changed`
      },
    },
    {
      name: 'skill listing and unavailable-tools note mutation',
      mutate(messages) {
        messages[1].content = `${SKILL_NOTE} changed`
      },
    },
    {
      name: 'local tool description mutation',
      mutate(_messages, tools) {
        tools[0].description = 'Changed local tool description'
      },
    },
    {
      name: 'dynamic MCP tool schema mutation',
      mutate(_messages, tools) {
        tools[1].inputSchema.properties.query.type = 'number'
      },
    },
    {
      name: 'dynamic MCP tool removal',
      mutate(_messages, tools) {
        tools.pop()
      },
    },
    {
      name: 'earlier message mutation',
      mutate(messages) {
        messages[2].content[0].text = 'Changed earlier user text.'
      },
    },
    {
      name: 'earlier user image projection mutation',
      mutate(messages) {
        messages[2].content[1].image_url.url = 'https://images.example.test/changed-user.png'
      },
    },
    {
      name: 'earlier tool-result image projection mutation',
      mutate(messages) {
        messages[4].content[1].image_url.url = 'https://images.example.test/changed-tool.png'
      },
    },
  ]

  for (const mutationCase of mutationCases) {
    it(`rejects ${mutationCase.name} before dispatch`, async () => {
      const { adapter, entry, messages, tools } = await recordedScenario()
      const changedMessages = structuredClone(messages)
      const changedTools = structuredClone(tools)
      mutationCase.mutate(changedMessages, changedTools)
      const request = modelRequest({
        messages: replayMessages(changedMessages, entry),
        tools: changedTools,
      })
      let fetchCalls = 0
      const fetchAfterPreparation = async () => {
        await adapter.prepareRequest({
          apiKey: API_KEY,
          request,
          target: request.target,
          runtime: 'node',
        })
        fetchCalls++
      }

      await assert.rejects(fetchAfterPreparation(), assertSanitizedPrefixError)
      assert.equal(fetchCalls, 0)
    })
  }

  it('rejects replay state whose recorded digest is unavailable', async () => {
    const adapter = resolveProtocolAdapter(PROTOCOL)
    const entry = attachModelTurn(decodeAnthropicResponse(rawResponse()), adapter)
    const request = modelRequest({
      messages: replayMessages(prefixMessages(), entry),
      tools: dynamicTools(),
    })
    let fetchCalls = 0

    await assert.rejects(
      (async () => {
        await adapter.prepareRequest({
          apiKey: API_KEY,
          request,
          target: request.target,
          runtime: 'node',
        })
        fetchCalls++
      })(),
      assertSanitizedPrefixError,
    )
    assert.equal(fetchCalls, 0)
  })
})
