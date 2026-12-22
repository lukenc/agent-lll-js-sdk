import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { Agent } from './agent.js'
import { isRetryableError } from './llm-client.js'
import { SlidingWindowMemory } from './memory.js'
import { PlanAndExecuteStrategy } from './plan-and-execute.js'
import { OPENAI_RESPONSES_PROTOCOL } from './protocols/index.js'
import {
  OpenAIResponsesApiError,
  parseOpenAIResponsesHttpErrorResponse,
} from './protocols/openai-responses/errors.js'
import { reasoningText } from './reasoning.js'
import { defineTool } from './tool.js'

const ORIGINAL_FETCH = globalThis.fetch
const URL = 'https://responses.example.test/v1/responses'
const API_KEY = 'responses-test-key'

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

function jsonResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function messageItem(text) {
  return {
    id: 'msg_1',
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', annotations: [], text }],
  }
}

function functionCallItem({
  id = 'fc_1',
  callId = 'call_1',
  name,
  args,
} = {}) {
  return {
    id,
    type: 'function_call',
    status: 'completed',
    call_id: callId,
    name,
    arguments: args,
  }
}

function responsesJson({
  id = 'resp_1',
  output = [],
  status = 'completed',
  model = 'gpt-test',
  usage = { input_tokens: 10, output_tokens: 2 },
} = {}, options = {}) {
  return jsonResponse({
    id,
    object: 'response',
    status,
    model,
    output,
    usage,
  }, {
    ...options,
    headers: {
      'x-oneapi-request-id': `req-${id}`,
      ...(options.headers ?? {}),
    },
  })
}

function namedSse(records, { headers = {} } = {}) {
  const source = records.map(({ event, data }) => [
    `event: ${event}`,
    `data: ${JSON.stringify({ type: event, ...data })}`,
    '',
  ].join('\n')).join('\n') + '\n'
  return new Response(source, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'x-request-id': 'req-stream',
      ...headers,
    },
  })
}

function streamCompleted(output, usage) {
  return {
    event: 'response.completed',
    data: {
      response: {
        id: 'resp_stream',
        object: 'response',
        status: 'completed',
        model: 'gpt-test',
        output,
        usage,
      },
    },
  }
}

function installFetch(responses) {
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
    const entry = responses[index++]
    if (entry === undefined) {
      throw new Error(`mock response queue exhausted at request ${index}`)
    }
    return typeof entry === 'function' ? entry(request, index - 1) : entry
  }
  return requests
}

function lookupTool(calls = []) {
  return defineTool({
    name: 'lookup',
    description: 'Look up a record',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
    execute: async args => {
      calls.push(args)
      return `result:${args.id}`
    },
  })
}

function agentOptions(extra = {}) {
  return {
    provider: 'openai',
    protocol: OPENAI_RESPONSES_PROTOCOL,
    url: URL,
    apiKey: API_KEY,
    model: 'gpt-test',
    systemPrompt: 'system rules',
    memory: new SlidingWindowMemory(50),
    ...extra,
  }
}

describe('Agent OpenAI Responses integration', () => {
  it('runs a synchronous tool loop, replays raw output items, and emits normalized telemetry', async () => {
    const call = functionCallItem({ name: 'lookup', args: '{"id":"a"}' })
    const requests = installFetch([
      responsesJson({
        id: 'resp_1',
        output: [call],
        usage: { input_tokens: 20, output_tokens: 5 },
      }),
      responsesJson({
        id: 'resp_2',
        output: [messageItem('done')],
        usage: {
          input_tokens: 30,
          input_tokens_details: { cached_tokens: 7 },
          output_tokens: 3,
          output_tokens_details: { reasoning_tokens: 1 },
        },
      }),
    ])
    const toolCalls = []
    const telemetry = []
    const agent = new Agent(agentOptions({
      tools: [lookupTool(toolCalls)],
      reasoningEffort: 'high',
      protocolOptions: {
        store: false,
        include: ['reasoning.encrypted_content'],
        reasoningSummary: 'detailed',
      },
    }))
    agent.on('llm.call', event => telemetry.push(event))

    const reply = await agent.chat('find a')

    assert.equal(reply, 'done')
    assert.deepEqual(toolCalls, [{ id: 'a' }])
    assert.equal(agent.lastStopReason, 'completed')
    assert.equal(agent.mainTarget.protocol, OPENAI_RESPONSES_PROTOCOL)
    assert.equal(requests.length, 2)

    for (const request of requests) {
      assert.equal(request.url, URL)
      assert.equal(request.method, 'POST')
      assert.deepEqual(request.headers, {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${API_KEY}`,
      })
      assert.equal(request.body.model, 'gpt-test')
      assert.equal(request.body.instructions, 'system rules')
      assert.equal(request.body.store, false)
      assert.deepEqual(request.body.include, ['reasoning.encrypted_content'])
      assert.deepEqual(request.body.reasoning, { effort: 'high', summary: 'detailed' })
      assert.equal(Object.hasOwn(request.body, 'max_output_tokens'), false)
      assert.equal(Object.hasOwn(request.body, 'messages'), false)
    }

    assert.deepEqual(requests[0].body.input, [{
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'find a' }],
    }])
    assert.deepEqual(requests[0].body.tools, [{
      type: 'function',
      name: 'lookup',
      description: 'Look up a record',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    }])

    assert.deepEqual(requests[1].body.input, [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'find a' }],
      },
      call,
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: 'result:a',
      },
    ])

    const history = await agent.memory.getMessages()
    assert.deepEqual(history.map(message => message.role), [
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
    ])
    assert.equal(history[2].content, null)
    assert.deepEqual(history[2].tool_calls, [{
      id: 'call_1',
      type: 'function',
      function: { name: 'lookup', arguments: '{"id":"a"}' },
    }])
    assert.equal(history[2].provider_state.protocol, OPENAI_RESPONSES_PROTOCOL)
    assert.deepEqual(history[2].provider_content.items, [call])
    assert.equal(history[4].content, 'done')
    assert.deepEqual(history[4].provider_state.replay.payload.items, [messageItem('done')])

    assert.equal(telemetry.length, 2)
    assert.equal(telemetry[0]['gen_ai.system'], 'openai')
    assert.deepEqual(telemetry[0]['gen_ai.response.finish_reasons'], ['local_tool_calls'])
    assert.equal(telemetry[0]['gen_ai.response.request_id'], 'req-resp_1')
    assert.equal(telemetry[0]['gen_ai.usage.input_tokens'], 20)
    assert.equal(telemetry[0]['gen_ai.usage.output_tokens'], 5)
    assert.equal(telemetry[1]['gen_ai.system'], 'openai')
    assert.deepEqual(telemetry[1]['gen_ai.response.finish_reasons'], ['stop'])
    assert.equal(telemetry[1]['gen_ai.response.request_id'], 'req-resp_2')
    assert.equal(telemetry[1]['gen_ai.usage.cached_tokens'], 7)
    assert.equal(telemetry[1]['gen_ai.usage.reasoning_tokens'], 1)
  })

  it('replays reasoning items verbatim while exposing only visible reasoning text', async () => {
    const reasoning = {
      id: 'rs_1',
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: 'visible thought' }],
      encrypted_content: 'encrypted-reasoning-secret',
    }
    const call = functionCallItem({ name: 'lookup', args: '{"id":"b"}' })
    const requests = installFetch([
      responsesJson({ id: 'resp_reason', output: [reasoning, call] }),
      responsesJson({ id: 'resp_final', output: [messageItem('answer')] }),
    ])
    const toolCalls = []
    const telemetry = []
    const agent = new Agent(agentOptions({
      tools: [lookupTool(toolCalls)],
      protocolOptions: { store: false, include: ['reasoning.encrypted_content'] },
    }))
    agent.on('llm.call', event => telemetry.push(event))

    assert.equal(await agent.chat('find b'), 'answer')
    assert.deepEqual(requests[1].body.input, [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'find b' }],
      },
      reasoning,
      call,
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: 'result:b',
      },
    ])

    const history = await agent.memory.getMessages()
    const assistant = history.find(message => message.role === 'assistant' && message.tool_calls)
    assert.equal(reasoningText(assistant), 'visible thought')
    assert.equal(JSON.stringify(assistant.provider_content).includes('encrypted-reasoning-secret'), true)
    assert.equal(JSON.stringify(telemetry).includes('encrypted-reasoning-secret'), false)
  })

  it('streams tool arguments, text deltas, and terminal results from named SSE events', async () => {
    const call = functionCallItem({ name: 'lookup', args: '{"id":"s"}' })
    const requests = installFetch([
      namedSse([
        {
          event: 'response.created',
          data: { response: { id: 'resp_s1', object: 'response', status: 'in_progress', output: [] } },
        },
        {
          event: 'response.output_item.added',
          data: {
            output_index: 0,
            item: {
              id: 'fc_1',
              type: 'function_call',
              status: 'in_progress',
              call_id: 'call_1',
              name: 'lookup',
              arguments: '',
            },
          },
        },
        {
          event: 'response.function_call_arguments.delta',
          data: { output_index: 0, item_id: 'fc_1', delta: '{"id":' },
        },
        {
          event: 'response.function_call_arguments.delta',
          data: { output_index: 0, item_id: 'fc_1', delta: '"s"}' },
        },
        {
          event: 'response.output_item.done',
          data: { output_index: 0, item: call },
        },
        streamCompleted([call], { input_tokens: 11, output_tokens: 4 }),
      ]),
      namedSse([
        {
          event: 'response.created',
          data: { response: { id: 'resp_s2', object: 'response', status: 'in_progress', output: [] } },
        },
        {
          event: 'response.output_item.added',
          data: {
            output_index: 0,
            item: { id: 'msg_1', type: 'message', status: 'in_progress', role: 'assistant', content: [] },
          },
        },
        {
          event: 'response.output_text.delta',
          data: { output_index: 0, content_index: 0, item_id: 'msg_1', delta: 'fin' },
        },
        {
          event: 'response.output_text.delta',
          data: { output_index: 0, content_index: 0, item_id: 'msg_1', delta: 'al' },
        },
        {
          event: 'response.output_item.done',
          data: { output_index: 0, item: messageItem('final') },
        },
        streamCompleted([messageItem('final')], { input_tokens: 15, output_tokens: 2 }),
      ]),
    ])
    const toolCalls = []
    const telemetry = []
    const agent = new Agent(agentOptions({
      tools: [lookupTool(toolCalls)],
      protocolOptions: { store: false },
    }))
    agent.on('llm.call', event => telemetry.push(event))

    const events = []
    for await (const event of agent.stream('find s')) events.push(event)

    assert.deepEqual(toolCalls, [{ id: 's' }])
    const toolStarts = events.filter(event => event.type === 'tool_start')
    const toolEnds = events.filter(event => event.type === 'tool_end')
    assert.deepEqual(toolStarts.map(event => event.name), ['lookup'])
    assert.deepEqual(toolStarts.map(event => event.arguments), [{ id: 's' }])
    assert.deepEqual(toolEnds.map(event => event.name), ['lookup'])
    assert.deepEqual(
      events.filter(event => event.type === 'delta').map(event => event.content),
      ['fin', 'al'],
    )
    assert.deepEqual(events.at(-1), {
      type: 'done',
      content: 'final',
      stopReason: 'completed',
    })
    assert.equal(requests.length, 2)
    assert.equal(requests[0].body.stream, true)
    assert.equal(requests[1].body.stream, true)
    assert.deepEqual(requests[1].body.input[1], call)
    assert.deepEqual(requests[1].body.input[2], {
      type: 'function_call_output',
      call_id: 'call_1',
      output: 'result:s',
    })
    assert.equal(telemetry.length, 2)
    assert.equal(telemetry[0]['gen_ai.response.request_id'], 'req-stream')
    assert.deepEqual(telemetry[0]['gen_ai.response.finish_reasons'], ['local_tool_calls'])
    assert.deepEqual(telemetry[1]['gen_ai.response.finish_reasons'], ['stop'])
  })

  it('surfaces sanitized HTTP errors and honors provider retry directives', async () => {
    const requests = installFetch([
      jsonResponse({
        error: {
          message: 'invalid value for key sk-proj-1234567890abcdef',
          type: 'invalid_request_error',
          code: 'invalid_value',
          param: 'input[0].content[0]',
        },
      }, {
        status: 400,
        headers: { 'x-oneapi-request-id': 'req-error-1' },
      }),
    ])
    const agent = new Agent(agentOptions())
    await assert.rejects(agent.chat('bad'), error => {
      assert.equal(error instanceof OpenAIResponsesApiError, true)
      assert.equal(error.protocol, OPENAI_RESPONSES_PROTOCOL)
      assert.equal(error.status, 400)
      assert.equal(error.type, 'invalid_request_error')
      assert.equal(error.code, 'invalid_value')
      assert.equal(error.param, 'input[0].content[0]')
      assert.equal(error.requestId, 'req-error-1')
      assert.equal(error.message.includes('sk-proj-1234567890abcdef'), false)
      return true
    })
    assert.equal(requests.length, 1)

    const directive = async (status, header) => parseOpenAIResponsesHttpErrorResponse(
      new Response('{}', { status, headers: header === undefined ? {} : { 'x-should-retry': header } }),
    )
    assert.equal(isRetryableError(await directive(400, 'true')), true)
    assert.equal(isRetryableError(await directive(500, 'false')), false)
    assert.equal(isRetryableError(await directive(500, undefined)), true)
    assert.equal(isRetryableError(await directive(400, undefined)), false)

    const retryRequests = installFetch([
      jsonResponse({ error: { message: 'retry me', type: 'server_error' } }, {
        status: 500,
        headers: { 'x-should-retry': 'true' },
      }),
      responsesJson({ id: 'resp_retry', output: [messageItem('recovered')] }),
    ])
    const retryAgent = new Agent(agentOptions())
    assert.equal(await retryAgent.chat('try'), 'recovered')
    assert.equal(retryRequests.length, 2)
  })

  it('derives sidecar targets with Responses transport options and runs intent recognition', async () => {
    const requests = installFetch([
      request => {
        assert.equal(request.body.temperature, 0.3)
        return responsesJson({
          id: 'resp_intent',
          output: [messageItem(JSON.stringify({
            clarity: 'CLEAR',
            complexity: 'SIMPLE',
            recommendedStrategy: 'react',
            reasoning: 'straightforward',
            filteredToolNames: ['lookup'],
          }))],
        })
      },
      responsesJson({ id: 'resp_main', output: [messageItem('main answer')] }),
    ])
    const agent = new Agent(agentOptions({
      tools: [lookupTool()],
      enableIntentRecognition: true,
      protocolOptions: {
        store: false,
        include: ['reasoning.encrypted_content'],
        truncation: 'auto',
        serviceTier: 'default',
        reasoningSummary: 'auto',
      },
    }))

    assert.equal(await agent.chat('hello'), 'main answer')
    assert.equal(requests.length, 2)

    const [sidecar, main] = requests
    assert.equal(sidecar.url, URL)
    assert.equal(sidecar.body.model, 'gpt-test')
    assert.equal(sidecar.body.store, false)
    assert.equal(sidecar.body.truncation, 'auto')
    assert.equal(sidecar.body.service_tier, 'default')
    assert.equal(Object.hasOwn(sidecar.body, 'include'), false)
    assert.equal(Object.hasOwn(sidecar.body, 'reasoning'), false)
    assert.equal(Object.hasOwn(sidecar.body, 'tools'), false)
    assert.match(sidecar.body.instructions, /intent analyzer/i)
    assert.deepEqual(sidecar.body.input, [{
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'hello' }],
    }])

    assert.equal(main.body.store, false)
    assert.deepEqual(main.body.include, ['reasoning.encrypted_content'])
    assert.equal(main.body.truncation, 'auto')
    assert.equal(main.body.service_tier, 'default')
    assert.deepEqual(main.body.reasoning, { summary: 'auto' })
    assert.equal(main.body.tools.length, 1)
    assert.equal(agent.simpleTarget.protocol, OPENAI_RESPONSES_PROTOCOL)
    assert.deepEqual(agent.simpleTarget.protocolOptions, {
      store: false,
      truncation: 'auto',
      serviceTier: 'default',
    })
  })

  it('normalizes Responses convenience aliases on the main and sidecar targets', () => {
    const agent = new Agent(agentOptions({
      openaiResponsesStore: false,
      openaiResponsesInclude: ['reasoning.encrypted_content'],
      openaiResponsesReasoningSummary: 'auto',
    }))
    assert.deepEqual(agent.mainTarget, {
      protocol: OPENAI_RESPONSES_PROTOCOL,
      protocolOptions: {
        store: false,
        include: ['reasoning.encrypted_content'],
        reasoningSummary: 'auto',
      },
    })
    assert.deepEqual(agent.simpleTarget, {
      protocol: OPENAI_RESPONSES_PROTOCOL,
      protocolOptions: { store: false },
    })
    assert.throws(
      () => new Agent(agentOptions({
        openaiResponsesStore: false,
        protocolOptions: { store: true },
      })),
      /protocolOptions\.store conflicts with openaiResponsesStore/,
    )
    assert.throws(
      () => new Agent(agentOptions({
        protocol: 'openai-chat-completions',
        openaiResponsesStore: false,
      })),
      /convenience options contains unsupported fields/,
    )
  })

  it('supports Responses in Plan-and-Execute planner, step, and synthesizer calls', async () => {
    const requests = installFetch([
      responsesJson({
        id: 'resp_plan',
        output: [messageItem(JSON.stringify([
          { step: 1, description: 'first step' },
          { step: 2, description: 'second step' },
        ]))],
      }),
      responsesJson({ id: 'resp_step_1', output: [messageItem('first result')] }),
      responsesJson({ id: 'resp_step_2', output: [messageItem('second result')] }),
      responsesJson({ id: 'resp_synth', output: [messageItem('final synthesis')] }),
    ])
    const strategy = new PlanAndExecuteStrategy({
      url: URL,
      apiKey: API_KEY,
      model: 'gpt-plan',
      target: {
        protocol: OPENAI_RESPONSES_PROTOCOL,
        protocolOptions: { store: false },
      },
      temperature: 0.2,
    })

    const result = await strategy.execute('plan with responses')

    assert.equal(result.content, 'final synthesis')
    assert.equal(requests.length, 4)
    for (const request of requests) {
      assert.equal(request.url, URL)
      assert.deepEqual(request.headers, {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${API_KEY}`,
      })
      assert.equal(request.body.model, 'gpt-plan')
      assert.equal(request.body.store, false)
      assert.equal(request.body.temperature, 0.2)
      assert.equal(Object.hasOwn(request.body, 'messages'), false)
    }
    assert.deepEqual(requests.map(request => typeof request.body.instructions), [
      'string',
      'string',
      'string',
      'string',
    ])
  })
})
