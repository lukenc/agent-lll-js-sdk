import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { getExecutableLocalToolCalls } from '../../model-io/model-result.js'
import {
  LlmApiError,
  LlmStreamIncompleteError,
} from '../openai-chat-completions.js'
import {
  decodeAnthropicResponse,
  projectAnthropicModelResultToLegacy,
} from './response.js'
import {
  AnthropicNamedSseDecoder,
  AnthropicStreamAccumulator,
  createAnthropicLegacyStreamProjector,
  decodeAnthropicSseFrames,
  projectAnthropicModelStreamEventsToLegacy,
} from './stream.js'

const encoder = new TextEncoder()

async function collect(chunks) {
  const frames = []
  for await (const frame of decodeAnthropicSseFrames(chunks)) frames.push(frame)
  return frames
}

function bytes(text) {
  return encoder.encode(text)
}

function everyByte(chunk) {
  return [...chunk].map((_, index) => chunk.subarray(index, index + 1))
}

// Validates: Requirements 6.1, 6.10, 6.11, 16.2
describe('Anthropic named-SSE byte framing', () => {
  it('produces identical parsed frames when every byte is a separate chunk', async () => {
    const source = [
      ': keep-alive',
      'id: ignored-id',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你🙂好"}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join('\n')
    const encoded = bytes(source)

    const whole = await collect([encoded])
    const split = await collect(everyByte(encoded))

    assert.deepEqual(split, whole)
    assert.deepEqual(split, [
      {
        event: 'content_block_delta',
        data: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: '你🙂好' },
        },
      },
      {
        event: 'message_stop',
        data: { type: 'message_stop' },
      },
    ])
  })

  it('supports CRLF and combines multiple data fields with newline separators', async () => {
    const source = [
      'event: message_start',
      'data: {"type":"message_start",',
      'data: "message":{"content":[{"type":"text","text":"你好"}]}}',
      'retry: 1000',
      '',
      '',
    ].join('\r\n')

    assert.deepEqual(await collect(everyByte(bytes(source))), [{
      event: 'message_start',
      data: {
        type: 'message_start',
        message: { content: [{ type: 'text', text: '你好' }] },
      },
    }])
  })

  it('retains a residual line and dispatches its frame only at EOF', () => {
    const decoder = new AnthropicNamedSseDecoder()
    const source = bytes('event: ping\ndata: {"type":"ping"}')

    assert.deepEqual([...decoder.push(source.subarray(0, source.length - 2))], [])
    assert.deepEqual([...decoder.push(source.subarray(source.length - 2))], [])
    assert.deepEqual([...decoder.finish()], [{
      event: 'ping',
      data: { type: 'ping' },
    }])
  })

  it('preserves unnamed data-only events and ignores comments and non-data fields', async () => {
    const source = [
      '',
      ': comment',
      'unknown-field: ignored',
      'id: ignored',
      'event:',
      'data: {"type":"ping"}',
      '',
      '',
    ].join('\n')

    assert.deepEqual(await collect([bytes(source)]), [{
      event: null,
      data: { type: 'ping' },
    }])
  })

  it('rejects malformed JSON for a known named event without exposing payload data', async () => {
    const secret = 'sensitive-provider-payload'
    const source = `event: message_start\ndata: {"type":"message_start","secret":"${secret}"\n\n`

    await assert.rejects(
      collect([bytes(source)]),
      error => {
        assert.equal(error.name, 'AnthropicSseProtocolError')
        assert.equal(error.code, 'malformed_event_data')
        assert.equal(error.event, 'message_start')
        assert.equal(error.message.includes(secret), false)
        return true
      },
    )
  })

  it('rejects a known event whose parsed object omits its payload type', async () => {
    await assert.rejects(
      collect([bytes('event: message_delta\ndata: {"delta":{}}\n\n')]),
      error => {
        assert.equal(error.name, 'AnthropicSseProtocolError')
        assert.equal(error.code, 'malformed_event_data')
        assert.equal(error.event, 'message_delta')
        return true
      },
    )
  })

  it('rejects known named frames with missing or non-object data', async () => {
    const cases = [
      { event: 'ping', source: 'event: ping\n\n' },
      { event: 'message_stop', source: 'event: message_stop' },
      { event: 'message_delta', source: 'event: message_delta\ndata: []\n\n' },
    ]

    for (const current of cases) {
      await assert.rejects(
        collect(everyByte(bytes(current.source))),
        error => {
          assert.equal(error.name, 'AnthropicSseProtocolError', current.event)
          assert.equal(error.code, 'malformed_event_data', current.event)
          assert.equal(error.event, current.event)
          return true
        },
      )
    }
  })

  it('rejects conflicts between the SSE event name and JSON payload type safely', async () => {
    const source = 'event: ping\ndata: {"type":"message_stop","private":"do-not-copy"}\n\n'

    await assert.rejects(
      collect(everyByte(bytes(source))),
      error => {
        assert.equal(error.name, 'AnthropicSseProtocolError')
        assert.equal(error.code, 'event_type_conflict')
        assert.equal(error.event, 'ping')
        assert.equal(error.message.includes('do-not-copy'), false)
        return true
      },
    )
  })

  it('ignores malformed data for unknown named extensions', async () => {
    const source = [
      'event: vendor_future_event',
      'data: not-json',
      '',
      'event: ping',
      'data: {"type":"ping"}',
      '',
      '',
    ].join('\n')

    assert.deepEqual(await collect([bytes(source)]), [{
      event: 'ping',
      data: { type: 'ping' },
    }])
  })

  it('yields completed frames before a later malformed frame in the same chunk', async () => {
    const source = [
      'event: ping',
      'data: {"type":"ping"}',
      '',
      'event: error',
      'data: {bad-json',
      '',
      '',
    ].join('\n')
    const delivered = []
    let thrown

    try {
      for await (const frame of decodeAnthropicSseFrames([bytes(source)])) delivered.push(frame)
    } catch (error) {
      thrown = error
    }

    assert.deepEqual(delivered, [{ event: 'ping', data: { type: 'ping' } }])
    assert.equal(thrown?.name, 'AnthropicSseProtocolError')
    assert.equal(thrown?.code, 'malformed_event_data')
    assert.equal(thrown?.event, 'error')
  })
})

function frame(event, fields = {}) {
  return {
    event,
    data: { type: event, ...fields },
  }
}

function messageStart(overrides = {}) {
  return frame('message_start', {
    message: {
      id: 'msg_stream_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-stream-test',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 3,
        output_tokens: 0,
      },
      ...overrides,
    },
  })
}

function acceptAll(accumulator, frames) {
  return frames.flatMap(current => accumulator.accept(current))
}

function resultFrom(events) {
  const results = events.filter(event => event.type === 'result')
  assert.equal(results.length, 1)
  return results[0].result
}

// Validates: Requirements 6.2, 6.3, 6.7, 6.8, 6.9, 6.12, 6.13, 16.2
describe('Anthropic stream accumulator complete lifecycle', () => {
  it('emits text lifecycle events and one terminal result equivalent to non-stream normalization', () => {
    const accumulator = new AnthropicStreamAccumulator({ requestId: 'req_stream_1' })
    const frames = [
      messageStart(),
      frame('content_block_start', {
        index: 0,
        content_block: { type: 'text', text: '', citations: [] },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: 'Hello ' },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: 'world' },
      }),
      frame('content_block_stop', { index: 0 }),
      frame('message_delta', {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 3 },
      }),
      frame('message_stop'),
    ]

    const events = acceptAll(accumulator, frames)
    assert.deepEqual(events.slice(0, -1), [
      {
        type: 'item.start',
        index: 0,
        item: { kind: 'message', role: 'assistant' },
      },
      {
        type: 'item.delta',
        index: 0,
        delta: { kind: 'text', text: 'Hello ' },
      },
      {
        type: 'item.delta',
        index: 0,
        delta: { kind: 'text', text: 'world' },
      },
      {
        type: 'item.done',
        index: 0,
        item: { kind: 'message', role: 'assistant', content: 'Hello world' },
      },
      {
        type: 'usage',
        usage: {
          input_tokens: 15,
          output_tokens: 3,
          cached_tokens: 3,
          reasoning_tokens: null,
        },
      },
    ])

    const raw = {
      ...messageStart().data.message,
      content: [{ type: 'text', text: 'Hello world', citations: [] }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 3,
        output_tokens: 3,
      },
    }
    assert.deepEqual(
      resultFrom(events),
      decodeAnthropicResponse(raw, { requestId: 'req_stream_1' }),
    )
    assert.deepEqual(accumulator.finish(), [])
    assert.equal(events.filter(event => event.type === 'item.done').length, 1)
    assert.equal(events.filter(event => event.type === 'result').length, 1)
  })

  it('accumulates valid and invalid incremental tool JSON and emits one done per call', () => {
    const accumulator = new AnthropicStreamAccumulator()
    const events = acceptAll(accumulator, [
      messageStart(),
      frame('content_block_start', {
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'call-valid',
          name: 'lookup',
          input: {},
          extension: { kept: true },
        },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"query":' },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '"sdk"}' },
      }),
      frame('content_block_stop', { index: 0 }),
      frame('content_block_start', {
        index: 1,
        content_block: {
          type: 'tool_use',
          id: 'call-invalid',
          name: 'lookup',
          input: {},
        },
      }),
      frame('content_block_delta', {
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '[1,2]' },
      }),
      frame('content_block_stop', { index: 1 }),
      frame('message_delta', {
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 9 },
      }),
      frame('message_stop'),
    ])

    const argumentDeltas = events.filter(event =>
      event.type === 'item.delta' && event.delta.kind === 'tool_arguments'
    )
    assert.deepEqual(argumentDeltas.map(event => event.delta.text), [
      '{"query":',
      '"sdk"}',
      '[1,2]',
    ])

    const done = events.filter(event => event.type === 'item.done')
    assert.equal(done.length, 2)
    assert.deepEqual(done.map(event => event.item.call), [
      {
        id: 'call-valid',
        name: 'lookup',
        arguments: { query: 'sdk' },
        argumentsJson: '{"query":"sdk"}',
        executable: true,
      },
      {
        id: 'call-invalid',
        name: 'lookup',
        arguments: {},
        argumentsJson: '{}',
        executable: false,
        errorCode: 'invalid_arguments',
      },
    ])

    const result = resultFrom(events)
    assert.deepEqual(result.toolCalls, done.map(event => event.item.call))
    assert.deepEqual(getExecutableLocalToolCalls(result), [done[0].item.call])
    assert.deepEqual(result.providerState.replay.payload.blocks, [
      {
        type: 'tool_use',
        id: 'call-valid',
        name: 'lookup',
        input: { query: 'sdk' },
        extension: { kept: true },
      },
      {
        type: 'tool_use',
        id: 'call-invalid',
        name: 'lookup',
        input: [1, 2],
      },
    ])
  })

  it('uses the tool_use start input when the provider emits only an empty JSON delta', () => {
    const accumulator = new AnthropicStreamAccumulator()
    const events = acceptAll(accumulator, [
      messageStart(),
      frame('content_block_start', {
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'call-empty-object',
          name: 'read_build_log',
          input: {},
        },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '' },
      }),
      frame('content_block_stop', { index: 0 }),
      frame('message_delta', {
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 1 },
      }),
      frame('message_stop'),
    ])

    const done = events.find(event => event.type === 'item.done')
    assert.deepEqual(done.item.call, {
      id: 'call-empty-object',
      name: 'read_build_log',
      arguments: {},
      argumentsJson: '{}',
      executable: true,
    })
    assert.deepEqual(resultFrom(events).providerState.replay.payload.blocks, [{
      type: 'tool_use',
      id: 'call-empty-object',
      name: 'read_build_log',
      input: {},
    }])
  })
})

// Validates: Requirements 6.4, 6.5, 6.6, 6.10, 6.11, 16.2
describe('Anthropic stream thinking and opaque events', () => {
  it('keeps thinking signatures and redacted blocks opaque while exposing visible reasoning only', () => {
    const accumulator = new AnthropicStreamAccumulator()
    const events = acceptAll(accumulator, [
      messageStart(),
      frame('content_block_start', {
        index: 0,
        content_block: {
          type: 'thinking',
          thinking: '',
          signature: '',
          future_field: { kept: true },
        },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'thinking_delta', thinking: '' },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'visible thought' },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'signature_delta', signature: 'opaque-' },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'signature_delta', signature: 'signature' },
      }),
      frame('content_block_stop', { index: 0 }),
      frame('content_block_start', {
        index: 1,
        content_block: {
          type: 'redacted_thinking',
          data: 'opaque-redacted-data',
          future_redacted_field: 1,
        },
      }),
      frame('content_block_stop', { index: 1 }),
      frame('message_delta', {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 7 },
      }),
      frame('message_stop'),
    ])

    assert.deepEqual(
      events.filter(event => event.type === 'item.delta'),
      [{
        type: 'item.delta',
        index: 0,
        delta: { kind: 'reasoning', text: 'visible thought' },
      }],
    )
    assert.deepEqual(
      events.filter(event => event.type === 'item.done').map(event => event.item),
      [
        { kind: 'reasoning', text: 'visible thought' },
        {
          kind: 'opaque',
          protocol: 'anthropic-messages',
          reference: 'content:1',
        },
      ],
    )

    const result = resultFrom(events)
    assert.equal(result.reasoningText, undefined)
    assert.deepEqual(result.providerState.replay.payload.blocks, [
      {
        type: 'thinking',
        thinking: 'visible thought',
        signature: 'opaque-signature',
        future_field: { kept: true },
      },
      {
        type: 'redacted_thinking',
        data: 'opaque-redacted-data',
        future_redacted_field: 1,
      },
    ])
    assert.equal(JSON.stringify(events.filter(event => event.type === 'item.delta')).includes('signature'), false)
    assert.equal(JSON.stringify(events.filter(event => event.type === 'item.delta')).includes('redacted'), false)
  })

  it('preserves an empty thinking block and its signature without a visible delta', () => {
    const accumulator = new AnthropicStreamAccumulator()
    const events = acceptAll(accumulator, [
      messageStart(),
      frame('content_block_start', {
        index: 0,
        content_block: {
          type: 'thinking',
          thinking: '',
          future_field: 'kept',
        },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'thinking_delta', thinking: '' },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'signature_delta', signature: 'empty-' },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'signature_delta', signature: 'signature' },
      }),
      frame('content_block_stop', { index: 0 }),
      frame('message_delta', {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      }),
      frame('message_stop'),
    ])

    assert.deepEqual(events.filter(event => event.type === 'item.delta'), [])
    assert.deepEqual(events.filter(event => event.type === 'item.done'), [{
      type: 'item.done',
      index: 0,
      item: { kind: 'reasoning', text: '' },
    }])
    const result = resultFrom(events)
    assert.equal(result.reasoningText, undefined)
    assert.deepEqual(result.providerState.replay.payload.blocks, [{
      type: 'thinking',
      thinking: '',
      signature: 'empty-signature',
      future_field: 'kept',
    }])

    const publicEvents = projectAnthropicModelStreamEventsToLegacy(events)
    assert.equal(
      JSON.stringify(publicEvents.slice(0, -1)).includes('empty-signature'),
      false,
    )
    assert.equal(publicEvents.at(-1).type, 'done')
    assert.equal(
      publicEvents.at(-1).response.choices[0].message
        .provider_state.replay.payload.blocks[0].signature,
      'empty-signature',
    )
    assert.equal(
      publicEvents.at(-1).response.choices[0].message
        .provider_content.blocks[0].signature,
      'empty-signature',
    )
  })

  it('ignores ping and unknown SSE events before and during a valid message', () => {
    const accumulator = new AnthropicStreamAccumulator()
    const events = acceptAll(accumulator, [
      frame('ping'),
      frame('vendor_future_event', { private_extension: true }),
      messageStart(),
      frame('ping'),
      frame('vendor_future_event', { private_extension: true }),
      frame('message_delta', {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 0 },
      }),
      frame('message_stop'),
    ])

    assert.deepEqual(events.map(event => event.type), ['usage', 'result'])
    assert.equal(resultFrom(events).text, '')
  })
})

// Validates: Requirements 6.12, 6.13, 16.2
describe('Anthropic cumulative stream usage', () => {
  it('overwrites cumulative fields without summing snapshots and preserves absent input fields', () => {
    const accumulator = new AnthropicStreamAccumulator()
    const events = acceptAll(accumulator, [
      messageStart({
        usage: {
          input_tokens: 11,
          cache_creation_input_tokens: 5,
          cache_read_input_tokens: 2,
          output_tokens: 0,
          output_tokens_details: { thinking_tokens: 0 },
        },
      }),
      frame('message_delta', {
        delta: { stop_reason: null },
        usage: { output_tokens: 2 },
      }),
      frame('message_delta', {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: {
          output_tokens: 5,
          output_tokens_details: { thinking_tokens: 3 },
        },
      }),
      frame('message_stop'),
    ])

    assert.deepEqual(
      events.filter(event => event.type === 'usage').map(event => event.usage),
      [
        {
          input_tokens: 18,
          output_tokens: 2,
          cached_tokens: 2,
          reasoning_tokens: 0,
        },
        {
          input_tokens: 18,
          output_tokens: 5,
          cached_tokens: 2,
          reasoning_tokens: 3,
        },
      ],
    )
    const result = resultFrom(events)
    assert.deepEqual(result.usage, {
      input_tokens: 18,
      output_tokens: 5,
      cached_tokens: 2,
      reasoning_tokens: 3,
    })
    assert.equal(result.providerMetadata.usage.output_tokens, 5)
  })
})

// Validates: Requirements 5.16, 6.14, 10.9, 16.2, 21.3, 21.4
describe('Anthropic semantic stream legacy projection', () => {
  it('projects visible deltas, accumulated tools, usage, and one equivalent terminal response', () => {
    const accumulator = new AnthropicStreamAccumulator({ requestId: 'req_projection' })
    const semanticEvents = acceptAll(accumulator, [
      messageStart(),
      frame('content_block_start', {
        index: 0,
        content_block: { type: 'thinking', thinking: '' },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'visible reasoning' },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'signature_delta', signature: 'opaque-signature' },
      }),
      frame('content_block_stop', { index: 0 }),
      frame('content_block_start', {
        index: 1,
        content_block: { type: 'redacted_thinking', data: 'opaque-redacted-data' },
      }),
      frame('content_block_stop', { index: 1 }),
      frame('content_block_start', {
        index: 2,
        content_block: { type: 'future_block', private_extension: 'opaque-extension' },
      }),
      frame('content_block_delta', {
        index: 2,
        delta: { type: 'future_delta', private_extension: 'opaque-delta' },
      }),
      frame('content_block_stop', { index: 2 }),
      frame('content_block_start', {
        index: 3,
        content_block: { type: 'text', text: '' },
      }),
      frame('content_block_delta', {
        index: 3,
        delta: { type: 'text_delta', text: 'Answer' },
      }),
      frame('content_block_stop', { index: 3 }),
      frame('content_block_start', {
        index: 4,
        content_block: {
          type: 'tool_use',
          id: 'call-streamed',
          name: 'lookup',
          input: {},
        },
      }),
      frame('content_block_delta', {
        index: 4,
        delta: { type: 'input_json_delta', partial_json: '{"query":' },
      }),
      frame('content_block_delta', {
        index: 4,
        delta: { type: 'input_json_delta', partial_json: '"sdk"}' },
      }),
      frame('content_block_stop', { index: 4 }),
      frame('content_block_start', {
        index: 5,
        content_block: {
          type: 'tool_use',
          id: 'call-completed',
          name: 'page',
          input: { number: 2 },
        },
      }),
      frame('content_block_stop', { index: 5 }),
      frame('message_delta', {
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 8 },
      }),
      frame('message_stop'),
    ])

    assert.deepEqual(
      semanticEvents.filter(event => event.type === 'item.start').map(event => event.index),
      [0, 1, 2, 3, 4, 5],
    )
    assert.deepEqual(
      semanticEvents.filter(event => event.type === 'item.done').map(event => event.index),
      [0, 1, 2, 3, 4, 5],
    )
    assert.equal(semanticEvents.filter(event => event.type === 'result').length, 1)

    const publicEvents = projectAnthropicModelStreamEventsToLegacy(semanticEvents)
    assert.deepEqual(publicEvents.slice(0, -1), [
      { type: 'reasoning', content: 'visible reasoning' },
      { type: 'delta', content: 'Answer' },
      {
        type: 'tool_call',
        index: 4,
        toolCall: {
          id: 'call-streamed',
          type: 'function',
          name: 'lookup',
          arguments: '{"query":',
        },
      },
      {
        type: 'tool_call',
        index: 4,
        toolCall: {
          id: 'call-streamed',
          type: 'function',
          name: 'lookup',
          arguments: '{"query":"sdk"}',
        },
      },
      {
        type: 'tool_call',
        index: 5,
        toolCall: {
          id: 'call-completed',
          type: 'function',
          name: 'page',
          arguments: '{"number":2}',
        },
      },
      {
        type: 'usage',
        usage: {
          input_tokens: 15,
          output_tokens: 8,
          cached_tokens: 3,
          reasoning_tokens: null,
        },
      },
    ])

    const terminal = resultFrom(semanticEvents)
    assert.deepEqual(terminal.providerState.replay.payload.blocks.slice(0, 3), [
      {
        type: 'thinking',
        thinking: 'visible reasoning',
        signature: 'opaque-signature',
      },
      { type: 'redacted_thinking', data: 'opaque-redacted-data' },
      {
        type: 'future_block',
        private_extension: 'opaque-extension',
      },
    ])
    assert.deepEqual(publicEvents.at(-1), {
      type: 'done',
      response: projectAnthropicModelResultToLegacy(terminal),
    })
    assert.equal(publicEvents.filter(event => event.type === 'done').length, 1)

    const incrementalJson = JSON.stringify(publicEvents.slice(0, -1))
    for (const opaqueValue of [
      'opaque-signature',
      'opaque-redacted-data',
      'opaque-extension',
      'opaque-delta',
    ]) {
      assert.equal(incrementalJson.includes(opaqueValue), false)
    }
    assert.equal(publicEvents.some(event => event.type === 'item.start'), false)
    assert.equal(publicEvents.some(event => event.type === 'item.done'), false)
  })

  it('preserves delivered public deltas and emits no done when a later provider error occurs', () => {
    const accumulator = new AnthropicStreamAccumulator({ requestId: 'req_projection_error' })
    const projector = createAnthropicLegacyStreamProjector()
    const delivered = []
    const frames = [
      messageStart(),
      frame('content_block_start', {
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: 'already delivered' },
      }),
    ]

    for (const current of frames) {
      for (const event of accumulator.accept(current)) {
        delivered.push(...projector.project(event))
      }
    }
    assert.deepEqual(delivered, [{ type: 'delta', content: 'already delivered' }])

    assert.throws(
      () => accumulator.accept(frame('error', {
        error: { type: 'overloaded_error', message: 'later failure' },
      })),
      error => error instanceof LlmApiError && error.type === 'overloaded_error',
    )

    assert.deepEqual(delivered, [{ type: 'delta', content: 'already delivered' }])
    assert.equal(delivered.some(event => event.type === 'done'), false)
    assert.throws(
      () => projector.finish(),
      /model stream ended without its required result event/,
    )
    assert.equal(delivered.some(event => event.type === 'done'), false)
  })
})

// Validates: Requirements 6.2, 6.8, 6.13, 16.2
describe('Anthropic stream lifecycle validation', () => {
  it('rejects invalid event order, indices, block deltas, and post-terminal frames', () => {
    const cases = [
      {
        name: 'message delta before message start',
        setup: [],
        invalid: frame('message_delta', {
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 0 },
        }),
      },
      {
        name: 'message stop before message start',
        setup: [],
        invalid: frame('message_stop'),
      },
      {
        name: 'block start before message start',
        setup: [],
        invalid: frame('content_block_start', {
          index: 0,
          content_block: { type: 'text', text: '' },
        }),
      },
      {
        name: 'duplicate message start',
        setup: [messageStart()],
        invalid: messageStart(),
      },
      {
        name: 'block delta without a block start',
        setup: [messageStart()],
        invalid: frame('content_block_delta', {
          index: 0,
          delta: { type: 'text_delta', text: 'orphan' },
        }),
      },
      {
        name: 'block stop without a block start',
        setup: [messageStart()],
        invalid: frame('content_block_stop', { index: 0 }),
      },
      {
        name: 'message stop without a message delta',
        setup: [messageStart()],
        invalid: frame('message_stop'),
      },
      {
        name: 'skipped block index',
        setup: [messageStart()],
        invalid: frame('content_block_start', {
          index: 1,
          content_block: { type: 'text', text: '' },
        }),
      },
      {
        name: 'second block while first remains open',
        setup: [
          messageStart(),
          frame('content_block_start', {
            index: 0,
            content_block: { type: 'text', text: '' },
          }),
        ],
        invalid: frame('content_block_start', {
          index: 1,
          content_block: { type: 'text', text: '' },
        }),
      },
      {
        name: 'delta for a different index',
        setup: [
          messageStart(),
          frame('content_block_start', {
            index: 0,
            content_block: { type: 'text', text: '' },
          }),
        ],
        invalid: frame('content_block_delta', {
          index: 1,
          delta: { type: 'text_delta', text: 'x' },
        }),
      },
      {
        name: 'thinking delta for a text block',
        setup: [
          messageStart(),
          frame('content_block_start', {
            index: 0,
            content_block: { type: 'text', text: '' },
          }),
        ],
        invalid: frame('content_block_delta', {
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'x' },
        }),
      },
      {
        name: 'block stop for a different index',
        setup: [
          messageStart(),
          frame('content_block_start', {
            index: 0,
            content_block: { type: 'text', text: '' },
          }),
        ],
        invalid: frame('content_block_stop', { index: 1 }),
      },
      {
        name: 'duplicate block stop',
        setup: [
          messageStart(),
          frame('content_block_start', {
            index: 0,
            content_block: { type: 'text', text: '' },
          }),
          frame('content_block_stop', { index: 0 }),
        ],
        invalid: frame('content_block_stop', { index: 0 }),
      },
      {
        name: 'reused completed block index',
        setup: [
          messageStart(),
          frame('content_block_start', {
            index: 0,
            content_block: { type: 'text', text: '' },
          }),
          frame('content_block_stop', { index: 0 }),
        ],
        invalid: frame('content_block_start', {
          index: 0,
          content_block: { type: 'text', text: '' },
        }),
      },
      {
        name: 'thinking delta after signature delta',
        setup: [
          messageStart(),
          frame('content_block_start', {
            index: 0,
            content_block: { type: 'thinking', thinking: '' },
          }),
          frame('content_block_delta', {
            index: 0,
            delta: { type: 'signature_delta', signature: 'signature' },
          }),
        ],
        invalid: frame('content_block_delta', {
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'late thought' },
        }),
      },
      {
        name: 'message delta while a block remains open',
        setup: [
          messageStart(),
          frame('content_block_start', {
            index: 0,
            content_block: { type: 'text', text: '' },
          }),
        ],
        invalid: frame('message_delta', {
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 1 },
        }),
      },
      {
        name: 'message stop while a block remains open',
        setup: [
          messageStart(),
          frame('content_block_start', {
            index: 0,
            content_block: { type: 'text', text: '' },
          }),
        ],
        invalid: frame('message_stop'),
      },
      {
        name: 'content block after message delta',
        setup: [
          messageStart(),
          frame('message_delta', {
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 1 },
          }),
        ],
        invalid: frame('content_block_start', {
          index: 0,
          content_block: { type: 'text', text: '' },
        }),
      },
    ]

    for (const current of cases) {
      const accumulator = new AnthropicStreamAccumulator()
      acceptAll(accumulator, current.setup)
      assert.throws(
        () => accumulator.accept(current.invalid),
        error => {
          assert.equal(error.name, 'AnthropicStreamProtocolError', current.name)
          assert.match(error.code, /^invalid_/, current.name)
          return true
        },
        current.name,
      )
    }

    const conflict = new AnthropicStreamAccumulator()
    assert.throws(
      () => conflict.accept({ event: 'ping', data: { type: 'message_stop' } }),
      error => error.name === 'AnthropicStreamProtocolError'
        && error.code === 'event_type_conflict'
        && error.event === 'ping',
    )

    const completed = new AnthropicStreamAccumulator()
    acceptAll(completed, [
      messageStart(),
      frame('message_delta', {
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 0 },
      }),
      frame('message_stop'),
    ])
    assert.throws(
      () => completed.accept(frame('ping')),
      error => error.name === 'AnthropicStreamProtocolError'
        && error.code === 'invalid_lifecycle',
    )
  })
})

// Validates: Requirements 6.15, 16.2
describe('Anthropic stream incomplete EOF handling', () => {
  it('throws LlmStreamIncompleteError at every frame boundary before message_stop', () => {
    const visibleText = 'partial'
    const completeFrames = [
      frame('ping'),
      frame('vendor_future_event', { private_extension: true }),
      messageStart(),
      frame('content_block_start', {
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: visibleText },
      }),
      frame('content_block_stop', { index: 0 }),
      frame('content_block_start', {
        index: 1,
        content_block: { type: 'thinking', thinking: '' },
      }),
      frame('content_block_delta', {
        index: 1,
        delta: { type: 'thinking_delta', thinking: '' },
      }),
      frame('content_block_delta', {
        index: 1,
        delta: { type: 'signature_delta', signature: 'opaque-signature' },
      }),
      frame('content_block_stop', { index: 1 }),
      frame('content_block_start', {
        index: 2,
        content_block: {
          type: 'tool_use',
          id: 'call-truncated',
          name: 'lookup',
          input: {},
        },
      }),
      frame('content_block_delta', {
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{"query":"sdk"}' },
      }),
      frame('content_block_stop', { index: 2 }),
      frame('message_delta', {
        delta: { stop_reason: null },
        usage: { output_tokens: 2 },
      }),
      frame('message_delta', {
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 5 },
      }),
      frame('message_stop'),
    ]
    const textDeltaIndex = completeFrames.findIndex(current =>
      current.data.type === 'content_block_delta'
      && current.data.delta?.type === 'text_delta'
    )

    for (let cut = 0; cut < completeFrames.length; cut++) {
      const prefix = completeFrames.slice(0, cut)
      const accumulator = new AnthropicStreamAccumulator()
      const delivered = acceptAll(accumulator, prefix)
      assert.equal(delivered.some(event => event.type === 'result'), false, `cut ${cut}`)
      assert.throws(
        () => accumulator.finish(),
        error => {
          assert.ok(error instanceof LlmStreamIncompleteError, `cut ${cut}`)
          assert.equal(error.chunkCount, cut, `cut ${cut}`)
          assert.equal(
            error.partialContentLength,
            cut > textDeltaIndex ? visibleText.length : 0,
            `cut ${cut}`,
          )
          return true
        },
      )
    }

    const completed = new AnthropicStreamAccumulator()
    const completeEvents = acceptAll(completed, completeFrames)
    assert.equal(completeEvents.filter(event => event.type === 'result').length, 1)
    assert.deepEqual(completed.finish(), [])
  })
})

// Validates: Requirements 6.16
describe('Anthropic stream error events', () => {
  it('throws a sanitized provider error after delivered deltas and never creates a result', () => {
    const accumulator = new AnthropicStreamAccumulator({ requestId: 'req_stream_error' })
    const delivered = acceptAll(accumulator, [
      messageStart(),
      frame('content_block_start', {
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      frame('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: 'already delivered' },
      }),
    ])
    const secret = 'provider-secret-signature-and-redacted-data'
    let thrown

    try {
      accumulator.accept(frame('error', {
        error: {
          type: 'overloaded_error',
          message: `temporary failure ${secret}`,
          signature: secret,
          data: secret,
        },
      }))
    } catch (error) {
      thrown = error
    }

    assert.ok(thrown instanceof LlmApiError)
    assert.equal(thrown.status, 200)
    assert.equal(thrown.type, 'overloaded_error')
    assert.equal(thrown.protocol, 'anthropic-messages')
    assert.equal(thrown.requestId, 'req_stream_error')
    assert.equal(thrown.message.includes(secret), false)
    assert.equal(thrown.body.includes(secret), false)
    assert.equal(delivered.some(event => event.type === 'result'), false)
    assert.throws(() => accumulator.finish(), error => error === thrown)
  })
})
