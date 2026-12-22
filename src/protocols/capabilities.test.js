import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { createModelRequest } from '../model-io/model-request.js'
import { createProviderState } from '../model-io/provider-state.js'
import {
  ANTHROPIC_MESSAGES_CAPABILITIES,
  OPENAI_CHAT_COMPLETIONS_CAPABILITIES,
  OPENAI_RESPONSES_CAPABILITIES,
  defineAdapterCapabilities,
  describeModelRequestRequirements,
  preflightAdapterCapabilities,
} from './capabilities.js'

// Validates: Requirements 20.14, 20.15, 20.16, 20.17
describe('adapter capability declarations', () => {
  it('freezes the complete current OpenAI Chat, Anthropic, and Responses capability surfaces', () => {
    const common = {
      historyModes: ['full-history'],
      continuationIds: false,
      tools: { localFunction: true, server: false },
      inputModalities: ['text', 'image'],
      toolResultModalities: ['text', 'image'],
      stream: {
        itemLifecycle: true,
        textDelta: true,
        reasoningDelta: true,
        localToolArgumentsDelta: true,
      },
    }

    assert.deepEqual(OPENAI_CHAT_COMPLETIONS_CAPABILITIES, {
      ...common,
      providerState: { opaqueReplay: 'none', retentionHook: false },
    })
    assert.deepEqual(ANTHROPIC_MESSAGES_CAPABILITIES, {
      ...common,
      providerState: { opaqueReplay: 'turn-bound', retentionHook: true },
    })
    assert.deepEqual(OPENAI_RESPONSES_CAPABILITIES, {
      ...common,
      providerState: { opaqueReplay: 'turn-bound', retentionHook: true },
    })

    assertDeeplyFrozen(OPENAI_CHAT_COMPLETIONS_CAPABILITIES)
    assertDeeplyFrozen(ANTHROPIC_MESSAGES_CAPABILITIES)
    assertDeeplyFrozen(OPENAI_RESPONSES_CAPABILITIES)
    assert.throws(
      () => ANTHROPIC_MESSAGES_CAPABILITIES.tools.server = true,
      TypeError
    )
  })

  it('defensively copies declarations and rejects incomplete capability shapes', () => {
    const declaration = {
      historyModes: ['full-history'],
      continuationIds: false,
      tools: { localFunction: true, server: false },
      inputModalities: ['text'],
      toolResultModalities: ['text'],
      providerState: { opaqueReplay: 'none', retentionHook: false },
      stream: {
        itemLifecycle: true,
        textDelta: true,
        reasoningDelta: false,
        localToolArgumentsDelta: false,
      },
    }
    const capabilities = defineAdapterCapabilities(declaration)

    declaration.historyModes[0] = 'provider-managed'
    declaration.tools.server = true
    declaration.inputModalities.push('audio')

    assert.deepEqual(capabilities.historyModes, ['full-history'])
    assert.deepEqual(capabilities.tools, { localFunction: true, server: false })
    assert.deepEqual(capabilities.inputModalities, ['text'])
    assert.throws(
      () => defineAdapterCapabilities({ ...declaration, continuationIds: undefined }),
      /continuationIds must be a boolean/
    )
    assert.throws(
      () => defineAdapterCapabilities({ ...declaration, provider: 'anthropic' }),
      /unsupported field "provider"/
    )
  })
})

// Validates: Requirements 20.18, 20.19
describe('generic capability preflight', () => {
  it('derives local-tool, modality, replay, and stream requirements from request semantics', () => {
    const state = createProviderState({
      protocol: 'anthropic-messages',
      replay: { blocks: [{ type: 'opaque' }] },
    })
    const request = createModelRequest({
      model: 'model-a',
      instructions: [{
        scope: 'conversation',
        role: 'system',
        content: 'rules',
      }],
      input: [
        {
          kind: 'message',
          role: 'user',
          content: [
            { kind: 'text', text: 'inspect' },
            { kind: 'image', url: 'https://example.test/input.png' },
          ],
        },
        {
          kind: 'local_tool_call',
          call: {
            id: 'call-1',
            name: 'inspect',
            arguments: { path: 'input.png' },
          },
        },
        {
          kind: 'local_tool_result',
          result: {
            callId: 'call-1',
            content: [
              { kind: 'text', text: 'done' },
              { kind: 'image', url: 'data:image/png;base64,AA==' },
            ],
          },
        },
        { kind: 'provider_replay', state },
      ],
      tools: [{
        name: 'inspect',
        description: 'Inspect an input',
        inputSchema: { type: 'object' },
      }],
    })

    const required = preflightAdapterCapabilities(
      ANTHROPIC_MESSAGES_CAPABILITIES,
      request,
      {
        stream: {
          itemLifecycle: true,
          textDelta: true,
          reasoningDelta: true,
          localToolArgumentsDelta: true,
        },
      }
    )

    assert.deepEqual(required, {
      historyMode: 'full-history',
      continuationIds: false,
      tools: { localFunction: true, server: false },
      inputModalities: ['text', 'image'],
      toolResultModalities: ['text', 'image'],
      providerState: { opaqueReplay: 'turn-bound' },
      stream: {
        itemLifecycle: true,
        textDelta: true,
        reasoningDelta: true,
        localToolArgumentsDelta: true,
      },
    })
    assertDeeplyFrozen(required)

    assert.throws(
      () => preflightAdapterCapabilities(
        OPENAI_CHAT_COMPLETIONS_CAPABILITIES,
        request
      ),
      error => error?.code === 'unsupported_adapter_capability' &&
        error?.capability === 'opaque replay'
    )
  })

  it('rejects unsupported history, continuation, server-tool, modality, and stream semantics', () => {
    const minimalRequest = {
      model: 'model-a',
      instructions: [],
      input: [{ kind: 'message', role: 'user', content: 'hello' }],
      tools: [],
      generation: {},
    }

    assertCapabilityFailure(
      () => preflightAdapterCapabilities(
        OPENAI_CHAT_COMPLETIONS_CAPABILITIES,
        minimalRequest,
        { historyMode: 'provider-managed' }
      ),
      'history mode'
    )
    assertCapabilityFailure(
      () => preflightAdapterCapabilities(
        OPENAI_CHAT_COMPLETIONS_CAPABILITIES,
        minimalRequest,
        { continuationIds: true }
      ),
      'continuation IDs'
    )
    assertCapabilityFailure(
      () => preflightAdapterCapabilities(
        ANTHROPIC_MESSAGES_CAPABILITIES,
        minimalRequest,
        { serverTools: true }
      ),
      'server tools'
    )
    assertCapabilityFailure(
      () => preflightAdapterCapabilities(
        ANTHROPIC_MESSAGES_CAPABILITIES,
        {
          ...minimalRequest,
          input: [{
            kind: 'message',
            role: 'user',
            content: [{ kind: 'audio', data: 'opaque' }],
          }],
        }
      ),
      'input modality'
    )

    const textOnlyNoReasoningStream = defineAdapterCapabilities({
      historyModes: ['full-history'],
      continuationIds: false,
      tools: { localFunction: true, server: false },
      inputModalities: ['text'],
      toolResultModalities: ['text'],
      providerState: { opaqueReplay: 'none', retentionHook: false },
      stream: {
        itemLifecycle: true,
        textDelta: true,
        reasoningDelta: false,
        localToolArgumentsDelta: false,
      },
    })
    assertCapabilityFailure(
      () => preflightAdapterCapabilities(
        textOnlyNoReasoningStream,
        minimalRequest,
        { stream: { reasoningDelta: true } }
      ),
      'stream.reasoningDelta'
    )
  })
})

// Validates: Requirements 20.20, 21.23
describe('capability decision inputs', () => {
  it('does not vary with provider, model, URL, target, or response metadata', () => {
    const semantics = {
      instructions: [],
      input: [{ kind: 'message', role: 'user', content: 'hello' }],
      tools: [],
      generation: {},
    }
    const first = {
      ...semantics,
      model: 'claude-example',
      provider: 'anthropic',
      url: 'https://first.invalid/v1/messages?secret=one',
      target: { protocol: 'anthropic-messages' },
      response: { theoreticalFeatures: ['server-tools', 'audio'] },
    }
    const second = {
      ...semantics,
      model: 'gpt-example',
      provider: 'custom-openai',
      url: 'https://second.invalid/v1/chat/completions',
      target: { protocol: 'openai-chat-completions' },
      response: { theoreticalFeatures: [] },
    }

    const firstRequired = preflightAdapterCapabilities(
      ANTHROPIC_MESSAGES_CAPABILITIES,
      first,
      { stream: true }
    )
    const secondRequired = preflightAdapterCapabilities(
      ANTHROPIC_MESSAGES_CAPABILITIES,
      second,
      { stream: true }
    )

    assert.deepEqual(firstRequired, secondRequired)
    assert.deepEqual(describeModelRequestRequirements(first), {
      historyMode: 'full-history',
      continuationIds: false,
      tools: { localFunction: false, server: false },
      inputModalities: ['text'],
      toolResultModalities: [],
      providerState: { opaqueReplay: 'none' },
      stream: {
        itemLifecycle: false,
        textDelta: false,
        reasoningDelta: false,
        localToolArgumentsDelta: false,
      },
    })
  })
})

function assertCapabilityFailure(run, capability) {
  assert.throws(
    run,
    error => error?.code === 'unsupported_adapter_capability' &&
      error?.capability === capability
  )
}

function assertDeeplyFrozen(value) {
  if (value === null || typeof value !== 'object') return
  assert.equal(Object.isFrozen(value), true)
  for (const child of Object.values(value)) assertDeeplyFrozen(child)
}
