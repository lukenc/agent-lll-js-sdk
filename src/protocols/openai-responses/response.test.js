import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { attachModelTurn } from '../../model-io/attach-turn.js'
import { getExecutableLocalToolCalls } from '../../model-io/model-result.js'
import { createProviderState } from '../../model-io/provider-state.js'
import { LlmProtocolAdaptationError } from '../errors.js'
import {
  decodeOpenAIResponsesResponse,
  describeOpenAIResponsesProviderBindings,
  normalizeOpenAIResponsesOutputItem,
  normalizeOpenAIResponsesTermination,
  normalizeOpenAIResponsesUsage,
  openAIResponsesVisibleReasoning,
  projectOpenAIResponsesModelResultToLegacy,
  projectOpenAIResponsesProviderContent,
  projectOpenAIResponsesProviderReplay,
  projectOpenAIResponsesTurnToCanonicalMemory,
  validateOpenAIResponsesProviderReplay,
} from './response.js'

const PROTOCOL = 'openai-responses'

function rawResponse(overrides = {}) {
  return {
    id: 'resp_test_1',
    object: 'response',
    status: 'completed',
    model: 'gpt-test',
    output: [],
    usage: {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 4 },
      output_tokens: 7,
      output_tokens_details: { reasoning_tokens: 3 },
    },
    ...overrides,
  }
}

function replayState(items = [{ type: 'message', role: 'assistant', content: [] }]) {
  return createProviderState({
    protocol: PROTOCOL,
    replay: {
      kind: 'openai-responses-output-items',
      payload: { items },
    },
  })
}

describe('OpenAI Responses response normalization', () => {
  it('decodes mixed output items, preserves raw items, and keeps only executable local calls', () => {
    const raw = rawResponse({
      output: [
        {
          type: 'reasoning',
          id: 'rs_1',
          summary: [{ type: 'summary_text', text: 'visible thought' }],
          encrypted_content: 'encrypted-secret',
        },
        {
          type: 'message',
          id: 'msg_1',
          role: 'assistant',
          content: [
            { type: 'output_text', text: 'Hello ' },
            { type: 'refusal', refusal: 'no' },
            { type: 'output_text', text: 'world' },
          ],
        },
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'lookup',
          arguments: '{"z":1,"a":2}',
        },
        {
          type: 'function_call',
          id: 'fc_2',
          call_id: 'call_2',
          name: 'lookup',
          arguments: '{bad',
        },
        {
          type: 'function_call',
          id: 'fc_3',
          name: 'missing_call_id',
          arguments: '{}',
        },
        { type: 'web_search_call', id: 'ws_1', status: 'completed' },
      ],
    })
    const original = structuredClone(raw)

    const result = decodeOpenAIResponsesResponse(raw, { requestId: 'req_test_1' })

    assert.deepEqual(result.items, [
      { kind: 'reasoning', text: 'visible thought' },
      { kind: 'message', role: 'assistant', content: 'Hello noworld' },
      {
        kind: 'local_tool_call',
        call: {
          id: 'call_1',
          name: 'lookup',
          arguments: { a: 2, z: 1 },
          argumentsJson: '{"a":2,"z":1}',
          executable: true,
        },
      },
      {
        kind: 'local_tool_call',
        call: {
          id: 'call_2',
          name: 'lookup',
          arguments: {},
          argumentsJson: '{}',
          executable: false,
          errorCode: 'invalid_arguments',
        },
      },
      { kind: 'opaque', protocol: PROTOCOL, reference: 'output:4' },
      { kind: 'opaque', protocol: PROTOCOL, reference: 'output:5' },
    ])
    assert.equal(result.text, 'Hello noworld')
    assert.equal(result.reasoningText, 'visible thought')
    assert.equal(result.termination.kind, 'local_tool_calls')
    assert.equal(result.termination.providerReason, 'completed')
    assert.deepEqual(getExecutableLocalToolCalls(result), [result.items[2].call])
    assert.equal(result.model, 'gpt-test')
    assert.equal(result.responseId, 'resp_test_1')
    assert.equal(result.requestId, 'req_test_1')
    assert.deepEqual(result.usage, {
      input_tokens: 10,
      output_tokens: 7,
      cached_tokens: 4,
      reasoning_tokens: 3,
    })
    assert.deepEqual(result.providerMetadata, {
      protocol: PROTOCOL,
      response_id: 'resp_test_1',
      request_id: 'req_test_1',
      status: 'completed',
      usage: original.usage,
    })
    assert.deepEqual(result.providerState, {
      protocol: PROTOCOL,
      mode: 'full-history',
      replay: {
        kind: 'openai-responses-output-items',
        payload: { items: original.output },
      },
    })
    assert.equal(JSON.stringify(result.items).includes('encrypted-secret'), false)
    assert.equal(JSON.stringify(result.providerMetadata).includes('encrypted-secret'), false)
    assert.equal(JSON.stringify(result.reasoningText).includes('encrypted-secret'), false)
    assert.equal(Object.hasOwn(result, 'choices'), false)
    assert.deepEqual(raw, original)
  })

  it('normalizes text-only and refusal-only completed responses', () => {
    const text = decodeOpenAIResponsesResponse(rawResponse({
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
    }))
    assert.equal(text.text, 'ok')
    assert.equal(text.termination.kind, 'stop')

    const refusal = decodeOpenAIResponsesResponse(rawResponse({
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'cannot' }] }],
    }))
    assert.equal(refusal.text, 'cannot')
    assert.equal(refusal.termination.kind, 'refusal')
  })

  it('maps incomplete, failed, cancelled, queued, and unknown statuses', () => {
    assert.deepEqual(
      normalizeOpenAIResponsesTermination('incomplete', {
        incompleteDetails: { reason: 'max_output_tokens' },
      }),
      {
        kind: 'length',
        providerReason: 'incomplete',
        details: { reason: 'max_output_tokens' },
      },
    )
    assert.deepEqual(
      normalizeOpenAIResponsesTermination('incomplete', {
        incompleteDetails: { reason: 'content_filter' },
      }),
      {
        kind: 'refusal',
        providerReason: 'incomplete',
        details: { reason: 'content_filter' },
      },
    )
    assert.deepEqual(
      normalizeOpenAIResponsesTermination('incomplete', {
        incompleteDetails: { reason: 'other_reason' },
      }),
      {
        kind: 'incomplete',
        providerReason: 'incomplete',
        details: { reason: 'other_reason' },
      },
    )
    assert.deepEqual(
      normalizeOpenAIResponsesTermination('failed', {
        error: { code: 'server_error', message: 'failed' },
      }),
      {
        kind: 'failed',
        providerReason: 'failed',
        details: { code: 'server_error', message: 'failed' },
      },
    )
    assert.deepEqual(normalizeOpenAIResponsesTermination('cancelled'), {
      kind: 'cancelled',
      providerReason: 'cancelled',
    })
    assert.deepEqual(normalizeOpenAIResponsesTermination('queued'), {
      kind: 'incomplete',
      providerReason: 'queued',
    })
    assert.deepEqual(normalizeOpenAIResponsesTermination('in_progress'), {
      kind: 'incomplete',
      providerReason: 'in_progress',
    })
    assert.deepEqual(normalizeOpenAIResponsesTermination('future_status'), {
      kind: 'unknown',
      providerReason: 'future_status',
    })
    assert.deepEqual(normalizeOpenAIResponsesTermination(undefined), { kind: 'unknown' })
  })

  it('normalizes usage without inventing zeroes or double-counting cached tokens', () => {
    assert.deepEqual(normalizeOpenAIResponsesUsage(null), {
      input_tokens: null,
      output_tokens: null,
      cached_tokens: null,
      reasoning_tokens: null,
    })
    assert.deepEqual(normalizeOpenAIResponsesUsage({}), {
      input_tokens: null,
      output_tokens: null,
      cached_tokens: null,
      reasoning_tokens: null,
    })
    assert.deepEqual(normalizeOpenAIResponsesUsage({
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens: 20,
      output_tokens_details: { reasoning_tokens: 5 },
    }), {
      input_tokens: 100,
      output_tokens: 20,
      cached_tokens: 40,
      reasoning_tokens: 5,
    })
    assert.throws(() => normalizeOpenAIResponsesUsage([]), /must be a plain object/)
  })

  it('decodes malformed output item shapes conservatively', () => {
    assert.deepEqual(
      normalizeOpenAIResponsesOutputItem(null, 3).item,
      { kind: 'opaque', protocol: PROTOCOL, reference: 'output:3' },
    )
    assert.deepEqual(
      normalizeOpenAIResponsesOutputItem({ type: 'message', content: 'not-array' }, 0).item,
      { kind: 'message', role: 'assistant', content: '' },
    )
    assert.deepEqual(
      normalizeOpenAIResponsesOutputItem({
        type: 'function_call',
        call_id: 'c',
        name: 'n',
        arguments: { not: 'string' },
      }, 0).item.call,
      {
        id: 'c',
        name: 'n',
        arguments: {},
        argumentsJson: '{}',
        executable: false,
        errorCode: 'invalid_arguments',
      },
    )
  })
})

describe('OpenAI Responses ProviderState and compatibility views', () => {
  it('projects exact replay items and only visible reasoning text', () => {
    const state = replayState([
      {
        type: 'reasoning',
        id: 'rs_1',
        summary: [{ type: 'summary_text', text: 'summary text' }],
        encrypted_content: 'secret-encrypted',
      },
      {
        type: 'reasoning',
        id: 'rs_2',
        content: [{ type: 'reasoning_text', text: 'content text' }],
        encrypted_content: 'secret-encrypted-2',
      },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] },
      { type: 'web_search_call', id: 'ws_1' },
    ])

    const replay = projectOpenAIResponsesProviderReplay({ providerState: state })
    assert.deepEqual(replay, state.replay.payload.items)
    assert.notStrictEqual(replay, state.replay.payload.items)
    replay.push({ type: 'message' })
    assert.equal(state.replay.payload.items.length, 4)

    assert.equal(openAIResponsesVisibleReasoning(state), 'summary textcontent text')
    assert.equal(
      openAIResponsesVisibleReasoning(replayState([
        { type: 'reasoning', encrypted_content: 'secret-only' },
      ])),
      '',
    )
    assert.equal(
      openAIResponsesVisibleReasoning(replayState([
        { type: 'message', role: 'assistant', content: [] },
      ])),
      undefined,
    )

    assert.deepEqual(projectOpenAIResponsesProviderContent(state), {
      protocol: PROTOCOL,
      items: state.replay.payload.items,
    })
  })

  it('derives canonical memory provider_content and rejects contradictory content', () => {
    const state = replayState()
    const projected = projectOpenAIResponsesTurnToCanonicalMemory({
      entry: { role: 'assistant', content: 'hi' },
      providerState: state,
    })
    assert.deepEqual(projected.provider_content, {
      protocol: PROTOCOL,
      items: state.replay.payload.items,
    })

    const matching = projectOpenAIResponsesTurnToCanonicalMemory({
      entry: {
        role: 'assistant',
        content: 'hi',
        provider_content: structuredClone(projected.provider_content),
      },
      providerState: state,
    })
    assert.deepEqual(matching.provider_content, projected.provider_content)

    assert.throws(
      () => projectOpenAIResponsesTurnToCanonicalMemory({
        entry: {
          role: 'assistant',
          content: 'hi',
          provider_content: { protocol: PROTOCOL, items: [] },
        },
        providerState: state,
      }),
      /provider_content must match provider_state/,
    )

    assert.equal(projectOpenAIResponsesTurnToCanonicalMemory({
      entry: { role: 'assistant', content: 'hi' },
      providerState: null,
    }).provider_content, undefined)

    assert.throws(
      () => projectOpenAIResponsesTurnToCanonicalMemory({
        entry: { role: 'assistant', content: 'hi' },
        providerState: { protocol: PROTOCOL, mode: 'full-history', replay: { kind: 'bad' } },
      }),
      /replay kind is invalid/,
    )
  })

  it('describes atomic turn bindings without requiring prefix integrity', () => {
    const state = replayState()
    const entries = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: null, provider_state: state },
      { role: 'tool', content: 'r1' },
      { role: 'tool', content: 'r2' },
      { role: 'user', content: 'next' },
    ]
    assert.deepEqual(
      describeOpenAIResponsesProviderBindings({ entries, providerState: state, messageIndex: 1 }),
      [{ start: 1, end: 4, atomic: true, requiresPrefix: false }],
    )
    assert.deepEqual(
      describeOpenAIResponsesProviderBindings({
        entries,
        providerState: replayState([]),
        messageIndex: 1,
      }),
      [],
    )
    assert.throws(
      () => describeOpenAIResponsesProviderBindings({
        entries,
        providerState: state,
        messageIndex: 9,
      }),
      /message index is invalid/,
    )
    assert.throws(
      () => describeOpenAIResponsesProviderBindings({
        entries: 'bad',
        providerState: state,
        messageIndex: 0,
      }),
      /entries must be an array/,
    )
  })

  it('validates replay state with a fixed safe diagnostic and no payload leak', () => {
    assert.equal(
      validateOpenAIResponsesProviderReplay({ providerState: replayState() }),
      undefined,
    )
    for (const malformed of [
      { protocol: PROTOCOL, mode: 'full-history', replay: { kind: 'wrong', payload: { items: [] } } },
      { protocol: PROTOCOL, mode: 'full-history', replay: { kind: 'openai-responses-output-items', payload: { items: 'bad' } } },
      { protocol: PROTOCOL, mode: 'full-history', replay: { kind: 'openai-responses-output-items', payload: { items: [{ type: '' }] } } },
    ]) {
      assert.throws(
        () => validateOpenAIResponsesProviderReplay({
          providerState: malformed,
          messageIndex: 2,
        }),
        error => {
          assert.equal(error instanceof LlmProtocolAdaptationError, true)
          assert.equal(error.protocol, PROTOCOL)
          assert.equal(error.code, 'openai_responses_invalid_provider_replay')
          assert.equal(error.contentType, 'provider-replay')
          assert.equal(error.messageIndex, 2)
          assert.equal(JSON.stringify(error).includes('bad'), false)
          return true
        },
      )
    }
  })
})

describe('OpenAI Responses legacy compatibility projection', () => {
  it('projects normalized results with provider state and safe metadata', () => {
    const raw = rawResponse({
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] },
      ],
    })
    const result = decodeOpenAIResponsesResponse(raw, { requestId: 'req_legacy' })
    const legacy = projectOpenAIResponsesModelResultToLegacy(result)

    assert.equal(legacy.choices.length, 1)
    assert.equal(legacy.choices[0].finish_reason, 'stop')
    assert.equal(legacy.choices[0].message.role, 'assistant')
    assert.equal(legacy.choices[0].message.content, 'answer')
    assert.deepEqual(legacy.choices[0].message.provider_state, result.providerState)
    assert.deepEqual(legacy.choices[0].message.provider_content, {
      protocol: PROTOCOL,
      items: raw.output,
    })
    assert.equal(legacy.model, 'gpt-test')
    assert.deepEqual(legacy.usage, result.usage)
    assert.deepEqual(legacy.provider_metadata, {
      protocol: PROTOCOL,
      response_id: 'resp_test_1',
      request_id: 'req_legacy',
      status: 'completed',
      usage: raw.usage,
    })

    const viaAttach = attachModelTurn(result, {
      projections: {
        toCanonicalMemoryEntry: projectOpenAIResponsesTurnToCanonicalMemory,
      },
    })
    assert.deepEqual(viaAttach, legacy.choices[0].message)
  })
})
