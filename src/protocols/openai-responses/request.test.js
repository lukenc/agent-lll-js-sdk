import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { UnsupportedContentError } from '../../content/errors.js'
import {
  createLocalFunctionTool,
  createLocalToolCallInput,
  createLocalToolResultInput,
  createMessageInput,
  createModelInstruction,
  createModelRequest,
  createProviderReplayInput,
} from '../../model-io/model-request.js'
import { createProviderState } from '../../model-io/provider-state.js'
import { LlmProtocolAdaptationError } from '../errors.js'
import {
  encodeOpenAIResponsesEntries,
  encodeOpenAIResponsesRequest,
  prepareOpenAIResponsesModelRequest,
} from './request.js'

const PROTOCOL = 'openai-responses'
const PNG_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'
const TOOL_IMAGE = 'https://images.example.test/tool.png'

function request(overrides = {}) {
  return createModelRequest({
    model: 'gpt-responses-test',
    instructions: [],
    input: [createMessageInput({ role: 'user', content: 'hello' })],
    tools: [],
    generation: {},
    target: { protocol: PROTOCOL, protocolOptions: {} },
    ...overrides,
  })
}

function prepare(modelRequest, options = {}) {
  return encodeOpenAIResponsesRequest({
    apiKey: 'responses-test-key',
    request: modelRequest,
    target: modelRequest.target,
    runtime: 'node',
    ...options,
  })
}

const replayState = () => createProviderState({
  protocol: PROTOCOL,
  replay: {
    kind: 'openai-responses-output-items',
    payload: {
      items: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'replayed' }] }],
    },
  },
})

describe('OpenAI Responses request envelope', () => {
  it('uses Bearer headers and omits unset generation fields', () => {
    const modelRequest = request({
      generation: { temperature: 0.4, stopSequences: ['stop'], toolChoice: 'required' },
    })
    const prepared = prepare(modelRequest)

    assert.equal(prepared.method, 'POST')
    assert.deepEqual(prepared.headers, {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer responses-test-key',
    })
    assert.deepEqual(prepared.wireBody, {
      model: 'gpt-responses-test',
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hello' }],
      }],
      temperature: 0.4,
    })
    assert.deepEqual(prepared.requestContext, {
      protocol: PROTOCOL,
      model: 'gpt-responses-test',
    })
    assert.equal(Object.hasOwn(prepared.wireBody, 'max_output_tokens'), false)
    assert.equal(Object.hasOwn(prepared.wireBody, 'stream'), false)
    assert.equal(Object.hasOwn(prepared.wireBody, 'stop'), false)
    assert.equal(Object.hasOwn(prepared.wireBody, 'tool_choice'), false)
    assert.equal(modelRequest.input[0].content, 'hello')
  })

  it('maps instructions, roles, content parts, and assistant output text', () => {
    const modelRequest = request({
      instructions: [
        createModelInstruction({ role: 'system', content: 'first instruction' }),
        createModelInstruction({ role: 'developer', content: 'second instruction' }),
      ],
      input: [
        createMessageInput({ role: 'system', content: 'mid system' }),
        createMessageInput({
          role: 'user',
          content: [
            { kind: 'text', text: 'look' },
            { kind: 'image', url: PNG_URL },
          ],
        }),
        createMessageInput({ role: 'assistant', content: 'earlier answer' }),
      ],
      generation: { maxOutputTokens: 128 },
      target: { protocol: PROTOCOL, protocolOptions: { store: false } },
    })
    const prepared = prepare(modelRequest)

    assert.equal(prepared.wireBody.instructions, 'first instruction\n\nsecond instruction')
    assert.equal(prepared.wireBody.max_output_tokens, 128)
    assert.equal(prepared.wireBody.store, false)
    assert.deepEqual(prepared.wireBody.input, [
      {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: 'mid system' }],
      },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'look' },
          { type: 'input_image', image_url: PNG_URL },
        ],
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'earlier answer' }],
      },
    ])
  })

  it('rejects images in instructions, assistant messages, and malformed image URLs', () => {
    const instructionRequest = request({
      instructions: [{
        scope: 'conversation',
        role: 'system',
        content: [{ kind: 'image', url: PNG_URL }],
      }],
    })
    assert.throws(
      () => prepare(instructionRequest),
      error => error instanceof UnsupportedContentError
        && error.code === 'image_in_role'
        && error.role === 'system',
    )

    const assistantImage = request({
      input: [createMessageInput({
        role: 'assistant',
        content: [{ kind: 'image', url: PNG_URL }],
      })],
    })
    assert.throws(
      () => prepare(assistantImage),
      error => error instanceof UnsupportedContentError
        && error.code === 'image_in_role'
        && error.role === 'assistant',
    )

    const invalidImage = request({
      input: [createMessageInput({
        role: 'user',
        content: [{ kind: 'image', url: 'ftp://invalid.example/image.png' }],
      })],
    })
    assert.throws(
      () => prepare(invalidImage),
      error => error instanceof LlmProtocolAdaptationError
        && error.protocol === PROTOCOL
        && error.code === 'unsupported_content'
        && error.contentType === 'image-url'
        && error.messageIndex === 0,
    )
  })

  it('encodes local tool calls, tool results, flat function tools, and tool controls', () => {
    const tool = createLocalFunctionTool({
      name: 'lookup',
      description: 'Look up a record',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    })
    const modelRequest = request({
      input: [
        createMessageInput({ role: 'user', content: 'find it' }),
        createLocalToolCallInput({
          id: 'call_1',
          name: 'lookup',
          arguments: { id: 'a' },
        }),
        createLocalToolResultInput({
          callId: 'call_1',
          content: [
            { kind: 'text', text: 'result image:' },
            { kind: 'image', url: TOOL_IMAGE },
          ],
        }),
        createLocalToolResultInput({
          callId: 'call_2',
          content: [
            { kind: 'text', text: 'line one' },
            { kind: 'text', text: 'line two' },
          ],
        }),
        createLocalToolResultInput({
          callId: 'call_3',
          content: 'plain result',
        }),
      ],
      tools: [tool],
      generation: { toolChoice: 'required', reasoningEffort: 'high' },
      target: {
        protocol: PROTOCOL,
        protocolOptions: {
          parallelToolCalls: false,
          reasoningSummary: 'detailed',
          serverTools: [{ type: 'web_search' }],
        },
      },
    })
    const prepared = prepare(modelRequest)

    assert.deepEqual(prepared.wireBody.tools, [
      {
        type: 'function',
        name: 'lookup',
        description: 'Look up a record',
        parameters: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
      },
      { type: 'web_search' },
    ])
    assert.equal(prepared.wireBody.tool_choice, 'required')
    assert.equal(prepared.wireBody.parallel_tool_calls, false)
    assert.deepEqual(prepared.wireBody.reasoning, { effort: 'high', summary: 'detailed' })
    assert.deepEqual(prepared.wireBody.input, [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'find it' }],
      },
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'lookup',
        arguments: '{"id":"a"}',
      },
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: [
          { type: 'input_text', text: 'result image:' },
          { type: 'input_image', image_url: TOOL_IMAGE },
        ],
      },
      {
        type: 'function_call_output',
        call_id: 'call_2',
        output: 'line one\nline two',
      },
      {
        type: 'function_call_output',
        call_id: 'call_3',
        output: 'plain result',
      },
    ])
  })

  it('maps every validated protocol option to its wire field', () => {
    const options = {
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoningSummary: 'concise',
      parallelToolCalls: true,
      truncation: 'disabled',
      serviceTier: 'priority',
      metadata: { trace: 't1' },
      promptCacheKey: 'cache-1',
      safetyIdentifier: 'safe-1',
      user: 'user-1',
      topP: 0.9,
      text: { format: { type: 'json_object' } },
      maxToolCalls: 3,
    }
    const modelRequest = request({
      tools: [createLocalFunctionTool({
        name: 'noop',
        description: 'noop',
        inputSchema: { type: 'object', properties: {} },
      })],
      target: { protocol: PROTOCOL, protocolOptions: options },
    })
    const prepared = prepare(modelRequest, { stream: true })

    assert.deepEqual(prepared.wireBody, {
      model: 'gpt-responses-test',
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hello' }],
      }],
      tools: [{
        type: 'function',
        name: 'noop',
        description: 'noop',
        parameters: { type: 'object', properties: {} },
      }],
      stream: true,
      parallel_tool_calls: true,
      top_p: 0.9,
      reasoning: { summary: 'concise' },
      text: { format: { type: 'json_object' } },
      store: false,
      include: ['reasoning.encrypted_content'],
      truncation: 'disabled',
      max_tool_calls: 3,
      service_tier: 'priority',
      metadata: { trace: 't1' },
      prompt_cache_key: 'cache-1',
      safety_identifier: 'safe-1',
      user: 'user-1',
    })
    assert.equal(options.metadata.trace, 't1')
  })

  it('replays opaque provider output items through the adapter callback without mutating state', () => {
    const state = replayState()
    const modelRequest = request({
      input: [
        createMessageInput({ role: 'user', content: 'continue' }),
        createProviderReplayInput(state),
      ],
    })
    const calls = []
    const prepared = prepare(modelRequest, {
      projectProviderReplay({ providerState, messageIndex }) {
        calls.push({ providerState, messageIndex })
        return providerState.replay.payload.items
      },
    })

    assert.equal(calls.length, 1)
    assert.equal(calls[0].messageIndex, 1)
    assert.deepEqual(prepared.wireBody.input[1], {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'replayed' }],
    })
    assert.notStrictEqual(prepared.wireBody.input[1], calls[0].providerState.replay.payload.items[0])
    assert.equal(state.replay.payload.items.length, 1)
  })

  it('rejects provider replay for another protocol or without a projector', () => {
    const wrongState = createProviderState({
      protocol: 'anthropic-messages',
      replay: { kind: 'anthropic-content-blocks', payload: { blocks: [] } },
    })
    const wrongRequest = request({
      input: [createProviderReplayInput(wrongState)],
    })
    assert.throws(
      () => prepare(wrongRequest, { projectProviderReplay: () => [] }),
      error => error instanceof LlmProtocolAdaptationError
        && error.code === 'unsupported_content'
        && error.contentType === 'provider-replay',
    )
    const validRequest = request({
      input: [createProviderReplayInput(replayState())],
    })
    assert.throws(
      () => prepare(validRequest),
      error => error instanceof LlmProtocolAdaptationError
        && error.code === 'unsupported_content'
        && error.contentType === 'provider-replay',
    )
  })

  it('validates every replayed ProviderState before resolving preparation', async () => {
    const state = replayState()
    const modelRequest = request({
      input: [
        createMessageInput({ role: 'user', content: 'continue' }),
        createProviderReplayInput(state),
      ],
    })
    const validated = []
    const prepared = await prepareOpenAIResponsesModelRequest({
      apiKey: 'responses-test-key',
      request: modelRequest,
      target: modelRequest.target,
      projectProviderReplay: ({ providerState }) => providerState.replay.payload.items,
      async validateProviderReplay(validation) {
        validated.push(validation)
      },
    })
    assert.equal(validated.length, 1)
    assert.equal(validated[0].messageIndex, 1)
    assert.equal(validated[0].providerState.protocol, PROTOCOL)
    assert.deepEqual(validated[0].requestContext, prepared.requestContext)

    await assert.rejects(
      prepareOpenAIResponsesModelRequest({
        apiKey: 'responses-test-key',
        request: modelRequest,
        target: modelRequest.target,
        projectProviderReplay: ({ providerState }) => providerState.replay.payload.items,
        validateProviderReplay() {
          throw new LlmProtocolAdaptationError('invalid replay', {
            protocol: PROTOCOL,
            code: 'openai_responses_invalid_provider_replay',
            contentType: 'provider-replay',
            messageIndex: 1,
          })
        },
      }),
      error => error instanceof LlmProtocolAdaptationError
        && error.code === 'openai_responses_invalid_provider_replay',
    )
  })

  it('rejects targets for a different protocol and unsupported entries safely', () => {
    const modelRequest = request()
    assert.throws(
      () => encodeOpenAIResponsesRequest({
        apiKey: 'key',
        request: modelRequest,
        target: { protocol: 'anthropic-messages', protocolOptions: {} },
      }),
      error => error instanceof LlmProtocolAdaptationError
        && error.code === 'unsupported_content'
        && error.contentType === 'protocol-target',
    )

    assert.throws(
      () => encodeOpenAIResponsesEntries([{ kind: 'unknown' }]),
      error => error instanceof LlmProtocolAdaptationError
        && error.code === 'unsupported_content'
        && error.contentType === 'input-entry',
    )
    assert.throws(
      () => encodeOpenAIResponsesEntries([{
        kind: 'message',
        role: 'tool',
        content: 'bad',
      }]),
      error => error instanceof LlmProtocolAdaptationError
        && error.code === 'unsupported_role'
        && error.role === 'tool',
    )
    assert.throws(
      () => encodeOpenAIResponsesEntries([{
        kind: 'message',
        role: 'user',
        content: [{ kind: 'audio' }],
      }]),
      error => error instanceof LlmProtocolAdaptationError
        && error.code === 'unsupported_content'
        && error.contentType === 'content-part',
    )
    assert.throws(
      () => encodeOpenAIResponsesEntries([{
        kind: 'local_tool_call',
        call: { id: 'call_bad', name: 'fn', arguments: {} },
      }]),
      error => error instanceof LlmProtocolAdaptationError
        && error.code === 'invalid_tool_arguments'
        && error.toolCallId === 'call_bad',
    )
  })
})
