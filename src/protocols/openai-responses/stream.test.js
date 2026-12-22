import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { OpenAIResponsesApiError } from './errors.js'
import {
  OpenAIResponsesStreamAccumulator,
  createOpenAIResponsesLegacyStreamProjector,
  parseOpenAIResponsesSseFrame,
  projectOpenAIResponsesModelStreamEventsToLegacy,
} from './stream.js'

const PROTOCOL = 'openai-responses'

function frame(event, data) {
  return {
    event,
    data: JSON.stringify(data.type === undefined ? { ...data, type: event } : data),
  }
}

function feed(accumulator, event, data) {
  const parsed = parseOpenAIResponsesSseFrame(frame(event, data))
  return parsed === null ? [] : accumulator.accept(parsed)
}

function created(id = 'resp_1') {
  return ['response.created', {
    response: {
      id,
      object: 'response',
      status: 'in_progress',
      model: 'gpt-test',
      output: [],
    },
    sequence_number: 0,
  }]
}

function textOutput(text) {
  return {
    id: 'msg_1',
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
}

function toolOutput(callId = 'call_1', name = 'lookup', args = '{"id":"a"}') {
  return {
    id: 'fc_1',
    type: 'function_call',
    status: 'completed',
    call_id: callId,
    name,
    arguments: args,
  }
}

function completedFrame(response) {
  return [
    'response.completed',
    {
      response: {
        id: 'resp_1',
        object: 'response',
        status: 'completed',
        model: 'gpt-test',
        output: [],
        ...response,
      },
    },
  ]
}

describe('OpenAI Responses SSE frame parsing', () => {
  it('parses named and data-only JSON frames', () => {
    assert.deepEqual(
      parseOpenAIResponsesSseFrame(frame('response.created', { response: { id: 'r' } })),
      {
        event: 'response.created',
        data: {
          type: 'response.created',
          response: { id: 'r' },
        },
      },
    )
    assert.deepEqual(
      parseOpenAIResponsesSseFrame({
        event: null,
        data: JSON.stringify({ type: 'response.output_text.delta', delta: 'x' }),
      }),
      {
        event: null,
        data: { type: 'response.output_text.delta', delta: 'x' },
      },
    )
  })

  it('ignores named [DONE] and unknown non-JSON events while rejecting malformed known events', () => {
    assert.equal(parseOpenAIResponsesSseFrame({ event: null, data: '[DONE]' }), null)
    assert.equal(parseOpenAIResponsesSseFrame({ event: 'done', data: '[DONE]' }), null)
    assert.equal(
      parseOpenAIResponsesSseFrame({ event: 'response.future_event', data: 'not json' }),
      null,
    )

    assert.throws(
      () => parseOpenAIResponsesSseFrame({ event: 'response.output_text.delta', data: '{bad' }),
      error => error.name === 'OpenAIResponsesSseProtocolError'
        && error.code === 'malformed_event_data'
        && error.event === 'response.output_text.delta',
    )
    assert.throws(
      () => parseOpenAIResponsesSseFrame({
        event: 'response.output_text.delta',
        data: JSON.stringify({ type: 'response.completed' }),
      }),
      error => error.code === 'event_type_conflict',
    )
    assert.throws(
      () => parseOpenAIResponsesSseFrame({
        event: 'response.created',
        data: JSON.stringify({ response: {} }),
      }),
      error => error.code === 'malformed_event_data',
    )
    assert.throws(
      () => parseOpenAIResponsesSseFrame({ event: null, data: 'not json' }),
      error => error.code === 'malformed_event_data',
    )
  })
})

describe('OpenAI Responses stream accumulator', () => {
  it('emits text item lifecycle, usage, and one terminal result', () => {
    const accumulator = new OpenAIResponsesStreamAccumulator({ requestId: 'req_1' })
    const events = []
    const send = (...args) => events.push(...feed(accumulator, ...args))

    send(...created())
    send('response.in_progress', {
      response: { id: 'resp_1', object: 'response', status: 'in_progress', output: [] },
    })
    send('response.output_item.added', {
      output_index: 0,
      item: {
        id: 'msg_1',
        type: 'message',
        status: 'in_progress',
        role: 'assistant',
        content: [],
      },
    })
    send('response.content_part.added', {
      output_index: 0,
      content_index: 0,
      item_id: 'msg_1',
      part: { type: 'output_text', text: '' },
    })
    send('response.output_text.delta', {
      output_index: 0,
      content_index: 0,
      item_id: 'msg_1',
      delta: 'Hel',
    })
    send('response.output_text.delta', {
      output_index: 0,
      content_index: 0,
      item_id: 'msg_1',
      delta: 'lo',
    })
    send('response.output_text.annotation.added', {
      output_index: 0,
      content_index: 0,
      annotation: { type: 'url_citation' },
    })
    send('response.output_text.done', {
      output_index: 0,
      content_index: 0,
      item_id: 'msg_1',
      text: 'Hello',
    })
    send('response.output_item.done', {
      output_index: 0,
      item: textOutput('Hello'),
    })
    send(...completedFrame({
      output: [textOutput('Hello')],
      usage: {
        input_tokens: 5,
        input_tokens_details: { cached_tokens: 1 },
        output_tokens: 2,
        output_tokens_details: { reasoning_tokens: 0 },
      },
    }))

    assert.deepEqual(events.slice(0, 4), [
      { type: 'item.start', index: 0, item: { kind: 'message', role: 'assistant' } },
      {
        type: 'item.delta',
        index: 0,
        delta: { kind: 'text', text: 'Hel' },
      },
      {
        type: 'item.delta',
        index: 0,
        delta: { kind: 'text', text: 'lo' },
      },
      { type: 'item.done', index: 0, item: { kind: 'message', role: 'assistant', content: 'Hello' } },
    ])
    assert.deepEqual(events[4], {
      type: 'usage',
      usage: {
        input_tokens: 5,
        output_tokens: 2,
        cached_tokens: 1,
        reasoning_tokens: 0,
      },
    })
    assert.equal(events[5].type, 'result')
    assert.equal(events[5].result.text, 'Hello')
    assert.equal(events[5].result.termination.kind, 'stop')
    assert.equal(events[5].result.requestId, 'req_1')
    assert.equal(events[5].result.providerState.replay.kind, 'openai-responses-output-items')
    assert.equal(accumulator.finish().length, 0)
  })

  it('streams function call arguments and normalizes the completed local call', () => {
    const accumulator = new OpenAIResponsesStreamAccumulator()
    const events = []
    const send = (...args) => events.push(...feed(accumulator, ...args))

    send(...created())
    send('response.output_item.added', {
      output_index: 0,
      item: {
        id: 'fc_1',
        type: 'function_call',
        status: 'in_progress',
        call_id: 'call_1',
        name: 'lookup',
        arguments: '',
      },
    })
    for (const piece of ['{"', 'id', '":"a', '"}']) {
      send('response.function_call_arguments.delta', {
        output_index: 0,
        item_id: 'fc_1',
        delta: piece,
      })
    }
    send('response.function_call_arguments.done', {
      output_index: 0,
      item_id: 'fc_1',
      arguments: '{"id":"a"}',
    })
    send('response.output_item.done', {
      output_index: 0,
      item: toolOutput(),
    })
    send(...completedFrame({
      output: [toolOutput()],
      usage: { input_tokens: 3, output_tokens: 4 },
    }))

    assert.deepEqual(events[0], {
      type: 'item.start',
      index: 0,
      item: {
        kind: 'local_tool_call',
        call: { id: 'call_1', name: 'lookup', argumentsJson: '' },
      },
    })
    assert.deepEqual(
      events.filter(event => event.type === 'item.delta').map(event => event.delta.text),
      ['{"', 'id', '":"a', '"}'],
    )
    assert.equal(
      events.filter(event => event.type === 'item.delta')
        .every(event => event.itemId === 'call_1'),
      true,
    )
    const done = events.find(event => event.type === 'item.done')
    assert.deepEqual(done.item.call, {
      id: 'call_1',
      name: 'lookup',
      arguments: { id: 'a' },
      argumentsJson: '{"id":"a"}',
      executable: true,
    })
    const result = events.find(event => event.type === 'result').result
    assert.equal(result.termination.kind, 'local_tool_calls')
    assert.deepEqual(result.toolCalls, [done.item.call])
  })

  it('streams reasoning summary and reasoning text without exposing encrypted content', () => {
    const accumulator = new OpenAIResponsesStreamAccumulator()
    const events = []
    const send = (...args) => events.push(...feed(accumulator, ...args))
    const reasoningItem = {
      id: 'rs_1',
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: 'summary' }],
      content: [{ type: 'reasoning_text', text: 'summaryraw' }],
      encrypted_content: 'secret-encrypted',
    }

    send(...created())
    send('response.output_item.added', {
      output_index: 0,
      item: { id: 'rs_1', type: 'reasoning', summary: [] },
    })
    send('response.reasoning_summary_text.delta', {
      output_index: 0,
      summary_index: 0,
      delta: 'sum',
    })
    send('response.reasoning_summary_text.delta', {
      output_index: 0,
      summary_index: 0,
      delta: 'mary',
    })
    send('response.reasoning_summary_text.done', {
      output_index: 0,
      summary_index: 0,
      text: 'summary',
    })
    send('response.reasoning_text.delta', {
      output_index: 0,
      content_index: 0,
      delta: 'raw',
    })
    send('response.output_item.done', {
      output_index: 0,
      item: reasoningItem,
    })
    send(...completedFrame({ output: [reasoningItem] }))

    assert.deepEqual(events[0], {
      type: 'item.start',
      index: 0,
      item: { kind: 'reasoning' },
    })
    assert.deepEqual(
      events.filter(event => event.type === 'item.delta').map(event => event.delta),
      [
        { kind: 'reasoning', text: 'sum' },
        { kind: 'reasoning', text: 'mary' },
        { kind: 'reasoning', text: 'raw' },
      ],
    )
    const done = events.find(event => event.type === 'item.done')
    assert.deepEqual(done.item, { kind: 'reasoning', text: 'summary' })
    const result = events.find(event => event.type === 'result').result
    assert.equal(result.reasoningText, 'summary')
    assert.equal(JSON.stringify(result.items).includes('secret-encrypted'), false)
    assert.equal(JSON.stringify(result.providerMetadata).includes('secret-encrypted'), false)
    assert.equal(
      result.providerState.replay.payload.items[0].encrypted_content,
      'secret-encrypted',
    )
  })

  it('streams refusal text and maps refusal output to a refusal termination', () => {
    const accumulator = new OpenAIResponsesStreamAccumulator()
    const events = []
    const send = (...args) => events.push(...feed(accumulator, ...args))
    const refusalItem = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'refusal', refusal: 'no' }],
    }

    send(...created())
    send('response.output_item.added', {
      output_index: 0,
      item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] },
    })
    send('response.refusal.delta', {
      output_index: 0,
      content_index: 0,
      delta: 'no',
    })
    send('response.output_item.done', { output_index: 0, item: refusalItem })
    send(...completedFrame({ output: [refusalItem] }))

    assert.deepEqual(
      events.filter(event => event.type === 'item.delta').map(event => event.delta),
      [{ kind: 'text', text: 'no' }],
    )
    const result = events.find(event => event.type === 'result').result
    assert.equal(result.text, 'no')
    assert.equal(result.termination.kind, 'refusal')
  })

  for (const [eventName, status, responsePatch, expectedKind] of [
    [
      'response.incomplete',
      'incomplete',
      { incomplete_details: { reason: 'max_output_tokens' }, output: [] },
      'length',
    ],
    [
      'response.failed',
      'failed',
      { error: { code: 'server_error', message: 'upstream failed' }, output: [] },
      'failed',
    ],
    [
      'response.cancelled',
      'cancelled',
      { output: [] },
      'cancelled',
    ],
  ]) {
    it(`maps ${eventName} to terminal ${expectedKind}`, () => {
      const accumulator = new OpenAIResponsesStreamAccumulator()
      const events = []
      events.push(...feed(accumulator, ...created()))
      events.push(...feed(accumulator, eventName, {
        response: {
          id: 'resp_1',
          object: 'response',
          status,
          model: 'gpt-test',
          ...responsePatch,
        },
      }))
      const result = events.find(event => event.type === 'result').result
      assert.equal(result.termination.kind, expectedKind)
      assert.equal(result.termination.providerReason, status)
    })
  }

  it('reconstructs terminal output from completed items when the terminal response omits output', () => {
    const accumulator = new OpenAIResponsesStreamAccumulator()
    const events = []
    const send = (...args) => events.push(...feed(accumulator, ...args))

    send(...created())
    send('response.output_item.added', {
      output_index: 0,
      item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] },
    })
    send('response.output_item.done', {
      output_index: 0,
      item: textOutput('rebuilt'),
    })
    send('response.completed', {
      response: {
        id: 'resp_1',
        object: 'response',
        model: 'gpt-test',
      },
    })

    const result = events.find(event => event.type === 'result').result
    assert.equal(result.text, 'rebuilt')
    assert.equal(result.termination.kind, 'stop')
  })

  it('fills omitted item fields from accumulated deltas on output_item.done', () => {
    const accumulator = new OpenAIResponsesStreamAccumulator()
    const events = []
    const send = (...args) => events.push(...feed(accumulator, ...args))

    send(...created())
    send('response.output_item.added', {
      output_index: 0,
      item: { type: 'message', role: 'assistant', content: [] },
    })
    send('response.output_text.delta', { output_index: 0, delta: 'assembled' })
    send('response.output_item.done', {
      output_index: 0,
      item: { type: 'message', role: 'assistant' },
    })
    send('response.output_item.added', {
      output_index: 1,
      item: { type: 'function_call', call_id: 'call_2', name: 'fn', arguments: '' },
    })
    send('response.function_call_arguments.delta', { output_index: 1, delta: '{"x":1}' })
    send('response.output_item.done', {
      output_index: 1,
      item: { type: 'function_call', call_id: 'call_2', name: 'fn' },
    })
    send('response.output_item.added', {
      output_index: 2,
      item: { type: 'reasoning', summary: [] },
    })
    send('response.reasoning_text.delta', { output_index: 2, delta: 'reason' })
    send('response.output_item.done', {
      output_index: 2,
      item: { type: 'reasoning' },
    })
    send(...completedFrame({ output: [] }))

    const done = events.filter(event => event.type === 'item.done')
    assert.deepEqual(done[0].item, { kind: 'message', role: 'assistant', content: 'assembled' })
    assert.deepEqual(done[1].item.call, {
      id: 'call_2',
      name: 'fn',
      arguments: { x: 1 },
      argumentsJson: '{"x":1}',
      executable: true,
    })
    assert.deepEqual(done[2].item, { kind: 'reasoning', text: 'reason' })
  })

  it('ignores known server-tool and lifecycle-only events', () => {
    const accumulator = new OpenAIResponsesStreamAccumulator()
    const send = (...args) => feed(accumulator, ...args)
    send(...created())
    for (const [name, data] of [
      ['response.web_search_call.in_progress', { output_index: 0, item_id: 'ws_1' }],
      ['response.web_search_call.searching', { output_index: 0, item_id: 'ws_1' }],
      ['response.web_search_call.completed', { output_index: 0, item_id: 'ws_1' }],
      ['response.file_search_call.in_progress', { output_index: 1, item_id: 'fs_1' }],
      ['response.code_interpreter_call.in_progress', { output_index: 2, item_id: 'ci_1' }],
      ['response.image_generation_call.in_progress', { output_index: 3, item_id: 'ig_1' }],
      ['response.mcp_call.in_progress', { output_index: 4, item_id: 'mcp_1' }],
      ['response.audio.delta', { output_index: 5, delta: 'AAAA' }],
      ['response.future_event', { anything: true }],
    ]) {
      assert.deepEqual(send(name, data), [])
    }
    assert.deepEqual(send('response.completed', {
      response: { id: 'resp_1', status: 'completed', output: [] },
    }).map(event => event.type), ['result'])
  })

  it('throws a sanitized API error for SSE error events and keeps the failure sticky', () => {
    const accumulator = new OpenAIResponsesStreamAccumulator({
      requestId: 'req-stream-1',
      errorHeaderFields: { shouldRetry: 'false', contentType: 'text/event-stream' },
    })
    feed(accumulator, ...created())

    assert.throws(
      () => feed(accumulator, 'error', {
        code: 'rate_limit_exceeded',
        message: 'too many requests for sk-1234567890abcdefgh',
        param: null,
        sequence_number: 4,
      }),
      error => {
        assert.equal(error instanceof OpenAIResponsesApiError, true)
        assert.equal(error.protocol, PROTOCOL)
        assert.equal(error.status, 200)
        assert.equal(error.type, 'api_error')
        assert.equal(error.code, 'rate_limit_exceeded')
        assert.equal(error.requestId, 'req-stream-1')
        assert.equal(error.headers['x-should-retry'], 'false')
        assert.equal(error.message.includes('sk-1234567890abcdefgh'), false)
        return true
      },
    )
    assert.throws(() => feed(accumulator, ...created()), OpenAIResponsesApiError)
    assert.throws(() => accumulator.finish(), OpenAIResponsesApiError)
  })

  it('enforces item and response lifecycle ordering', () => {
    const withStarted = () => {
      const accumulator = new OpenAIResponsesStreamAccumulator()
      feed(accumulator, ...created())
      return accumulator
    }

    assert.throws(
      () => feed(new OpenAIResponsesStreamAccumulator(), 'response.output_text.delta', {
        output_index: 0,
        delta: 'x',
      }),
      error => error.code === 'invalid_lifecycle',
    )
    assert.throws(
      () => feed(withStarted(), ...created()),
      error => error.code === 'invalid_lifecycle',
    )
    assert.throws(
      () => feed(withStarted(), 'response.output_item.done', {
        output_index: 0,
        item: textOutput('x'),
      }),
      error => error.code === 'invalid_lifecycle',
    )

    const withMessage = () => {
      const accumulator = withStarted()
      feed(accumulator, 'response.output_item.added', {
        output_index: 0,
        item: { type: 'message', role: 'assistant', content: [] },
      })
      return accumulator
    }

    assert.throws(
      () => feed(withMessage(), 'response.output_item.added', {
        output_index: 0,
        item: { type: 'message', role: 'assistant', content: [] },
      }),
      error => error.code === 'invalid_lifecycle',
    )
    assert.throws(
      () => feed(withMessage(), 'response.output_text.delta', {
        output_index: 1,
        delta: 'x',
      }),
      error => error.code === 'invalid_lifecycle',
    )
    assert.throws(
      () => feed(withMessage(), 'response.output_text.delta', {
        output_index: 0,
        delta: 5,
      }),
      error => error.code === 'invalid_event_data',
    )
    assert.throws(
      () => feed(withMessage(), 'response.function_call_arguments.delta', {
        output_index: 0,
        delta: '{}',
      }),
      error => error.code === 'invalid_delta',
    )
    assert.throws(
      () => feed(withMessage(), 'response.output_item.done', {
        output_index: 0,
        item: { type: 'reasoning' },
      }),
      error => error.code === 'invalid_event_data',
    )
    assert.throws(
      () => feed(withMessage(), 'response.completed', {
        response: { id: 'resp_1', status: 'completed', output: [] },
      }),
      error => error.code === 'invalid_lifecycle',
    )
  })

  it('rejects malformed item starts and invalid output indexes', () => {
    const withStarted = () => {
      const accumulator = new OpenAIResponsesStreamAccumulator()
      feed(accumulator, ...created())
      return accumulator
    }
    assert.throws(
      () => feed(withStarted(), 'response.output_item.added', {
        output_index: -1,
        item: { type: 'message', role: 'assistant', content: [] },
      }),
      error => error.code === 'invalid_index',
    )
    assert.throws(
      () => feed(withStarted(), 'response.output_item.added', {
        output_index: 0,
        item: { type: 'function_call', call_id: '', name: 'x', arguments: '' },
      }),
      error => error.code === 'invalid_event_data',
    )
    assert.throws(
      () => feed(withStarted(), 'response.output_item.added', {
        output_index: 0,
        item: { type: 'message', role: 'assistant', content: 'bad' },
      }),
      error => error.code === 'invalid_event_data',
    )
  })

  it('throws LlmStreamIncompleteError on EOF before a terminal event and rejects events after completion', () => {
    const empty = new OpenAIResponsesStreamAccumulator()
    assert.throws(
      () => empty.finish(),
      error => error.name === 'LlmStreamIncompleteError'
        && error.chunkCount === 0,
    )

    const accumulator = new OpenAIResponsesStreamAccumulator()
    feed(accumulator, ...created())
    feed(accumulator, 'response.output_item.added', {
      output_index: 0,
      item: { type: 'message', role: 'assistant', content: [] },
    })
    feed(accumulator, 'response.output_text.delta', { output_index: 0, delta: 'abc' })
    assert.throws(
      () => accumulator.finish(),
      error => error.name === 'LlmStreamIncompleteError'
        && error.partialContentLength === 3,
    )

    const completed = new OpenAIResponsesStreamAccumulator()
    feed(completed, ...created())
    feed(completed, 'response.completed', {
      response: { id: 'resp_1', status: 'completed', output: [] },
    })
    assert.throws(
      () => feed(completed, 'response.in_progress', { response: { id: 'resp_1' } }),
      error => error.code === 'invalid_lifecycle',
    )
    assert.deepEqual(completed.finish(), [])
  })

  it('rejects frames with conflicting or missing event types', () => {
    assert.throws(
      () => new OpenAIResponsesStreamAccumulator().accept({
        event: 'response.created',
        data: { type: 'response.completed', response: {} },
      }),
      error => error.code === 'event_type_conflict',
    )
    assert.throws(
      () => new OpenAIResponsesStreamAccumulator().accept({ event: null, data: {} }),
      error => error.code === 'invalid_frame',
    )
    assert.throws(
      () => new OpenAIResponsesStreamAccumulator().accept({ event: 'response.created', data: {} }),
      error => error.code === 'invalid_event_data',
    )
  })

  it('accepts in_progress as the first lifecycle event', () => {
    const accumulator = new OpenAIResponsesStreamAccumulator()
    feed(accumulator, 'response.in_progress', {
      response: { id: 'resp_1', object: 'response', status: 'in_progress', output: [] },
    })
    const events = feed(accumulator, 'response.completed', {
      response: { id: 'resp_1', status: 'completed', output: [] },
    })
    assert.equal(events.at(-1).type, 'result')
  })
})

describe('OpenAI Responses legacy stream projection', () => {
  it('projects semantic events through the common stateful projector', () => {
    const accumulator = new OpenAIResponsesStreamAccumulator()
    const events = []
    const send = (...args) => events.push(...feed(accumulator, ...args))
    send(...created())
    send('response.output_item.added', {
      output_index: 0,
      item: { type: 'message', role: 'assistant', content: [] },
    })
    send('response.output_text.delta', { output_index: 0, delta: 'Hi' })
    send('response.output_item.done', {
      output_index: 0,
      item: textOutput('Hi'),
    })
    send(...completedFrame({ output: [textOutput('Hi')] }))

    const projector = createOpenAIResponsesLegacyStreamProjector()
    const projected = events.flatMap(event => projector.project(event))
    projector.finish()

    assert.deepEqual(projected.slice(0, 1), [{ type: 'delta', content: 'Hi' }])
    const done = projected.at(-1)
    assert.equal(done.type, 'done')
    assert.equal(done.response.choices[0].finish_reason, 'stop')
    assert.equal(done.response.choices[0].message.content, 'Hi')

    assert.deepEqual(projectOpenAIResponsesModelStreamEventsToLegacy(events), projected)
    assert.throws(
      () => projectOpenAIResponsesModelStreamEventsToLegacy(events.slice(0, 2)),
      /model stream ended without its required result event/,
    )
  })
})
