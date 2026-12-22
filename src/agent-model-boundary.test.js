import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { Agent } from './agent.js'
import { SlidingWindowMemory } from './memory.js'
import { defineTool } from './tool.js'

const ORIGINAL_FETCH = globalThis.fetch

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function installResponses(payloads, requests = []) {
  let index = 0
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    const payload = payloads[index++]
    if (payload === undefined) throw new Error('response fixture exhausted')
    return jsonResponse(payload)
  }
  return requests
}

function sseResponse(lines) {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n`))
      controller.close()
    },
  }), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function installStreamResponses(rounds, requests = []) {
  let index = 0
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    const lines = rounds[index++]
    if (lines === undefined) throw new Error('stream response fixture exhausted')
    return sseResponse(lines)
  }
  return requests
}

function data(payload) {
  return `data: ${JSON.stringify(payload)}`
}

const DONE = 'data: [DONE]'

function toolCall(argumentsJson = '{"q":"x"}') {
  return {
    id: 'call-1',
    type: 'function',
    function: { name: 'lookup', arguments: argumentsJson },
  }
}

function makeAgent(extra = {}) {
  return new Agent({
    provider: 'openai',
    apiKey: 'sk-test',
    model: 'gpt-test',
    memory: new SlidingWindowMemory(20),
    maxRounds: 3,
    ...extra,
  })
}

// Validates: Requirements 1.3, 12.1, 19.1, 19.22

describe('Agent protocol-neutral non-stream ReAct boundary', () => {
  it('constructs defensive main/simple ProtocolTargets independently from endpoints', () => {
    const mainOptions = { nested: { mode: 'main' } }
    const simpleOptions = { nested: { mode: 'simple' } }
    const agent = makeAgent({
      protocolOptions: mainOptions,
      simpleProtocolOptions: simpleOptions,
    })

    mainOptions.nested.mode = 'mutated-main'
    simpleOptions.nested.mode = 'mutated-simple'
    assert.deepEqual(agent.mainTarget, {
      protocol: 'openai-chat-completions',
      protocolOptions: { nested: { mode: 'main' } },
    })
    assert.deepEqual(agent.simpleTarget, {
      protocol: 'openai-chat-completions',
      protocolOptions: { nested: { mode: 'simple' } },
    })
    assert.equal(Object.isFrozen(agent.mainTarget), true)
    assert.equal(Object.isFrozen(agent.mainTarget.protocolOptions.nested), true)
    assert.equal(Object.isFrozen(agent.simpleTarget), true)
    assert.equal('url' in agent.mainTarget, false)
    assert.equal('apiKey' in agent.mainTarget, false)
    assert.equal('model' in agent.mainTarget, false)
  })

  it('does not execute normalized local calls when termination is not local_tool_calls', async () => {
    let executions = 0
    const requests = installResponses([{
      model: 'gpt-test-result',
      choices: [{
        finish_reason: 'stop',
        message: { content: 'provider stopped', tool_calls: [toolCall()] },
      }],
      usage: { prompt_tokens: 8, completion_tokens: 2 },
    }])
    const agent = makeAgent({
      tools: [defineTool({
        name: 'lookup',
        description: 'lookup',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
        execute: async () => { executions++; return 'must not run' },
      })],
    })

    assert.equal(await agent.chat('go'), 'provider stopped')
    assert.equal(executions, 0)
    assert.equal(requests.length, 1)
    const assistant = (await agent.memory.getMessages()).at(-1)
    assert.equal(assistant.content, 'provider stopped')
    assert.deepEqual(assistant.tool_calls, [toolCall()])
  })

  it('pairs invalid normalized local calls without letting them reach Tool_Def execution', async () => {
    let executions = 0
    let beforeCalls = 0
    const after = []
    const toolEvents = []
    const requests = installResponses([
      {
        model: 'gpt-test-result',
        choices: [{
          finish_reason: 'tool_calls',
          message: { content: null, tool_calls: [toolCall('{bad json')] },
        }],
        usage: { prompt_tokens: 8, completion_tokens: 2 },
      },
      {
        model: 'gpt-test-result',
        choices: [{ finish_reason: 'stop', message: { content: 'recovered' } }],
        usage: { prompt_tokens: 12, completion_tokens: 2 },
      },
    ])
    const agent = makeAgent({
      tools: [defineTool({
        name: 'lookup',
        description: 'lookup',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
        execute: async () => { executions++; return 'must not run' },
      })],
      hooks: {
        beforeToolCall: async () => { beforeCalls++; return true },
        afterToolCall: (name, args, result) => after.push({ name, args, result }),
      },
    })
    agent.on('tool.call', event => toolEvents.push(event))

    assert.equal(await agent.chat('go'), 'recovered')
    assert.equal(executions, 0)
    assert.equal(beforeCalls, 0)
    assert.equal(after.length, 1)
    assert.equal(after[0].name, 'lookup')
    assert.deepEqual(after[0].args, {})
    assert.match(after[0].result, /invalid arguments/)
    assert.equal(toolEvents.length, 1)
    assert.equal(toolEvents[0].ok, false)
    assert.equal(toolEvents[0].errorKind, 'invalid_arguments')

    assert.equal(requests.length, 2)
    const secondAssistant = requests[1].messages.find(message => message.role === 'assistant')
    const secondTool = requests[1].messages.find(message => message.role === 'tool')
    assert.equal(secondAssistant.tool_calls[0].function.arguments, '{bad json')
    assert.equal(secondTool.tool_call_id, 'call-1')
    assert.match(secondTool.content, /invalid arguments/)

    const history = await agent.memory.getMessages()
    const callIndex = history.findIndex(message => message.role === 'assistant' && message.tool_calls)
    assert.equal(history[callIndex + 1].role, 'tool')
    assert.equal(history[callIndex + 1].tool_call_id, 'call-1')
    assert.equal(Object.hasOwn(history.at(-1), 'provider_state'), false)
  })
})

// Validates: Requirements 5.16, 12.2, 19.1, 19.11, 19.12, 21.15

describe('Agent protocol-neutral stream ReAct boundary', () => {
  it('preserves public delta/reasoning/tool ordering and attaches the terminal normalized turn once', async () => {
    const requests = []
    let executions = 0
    const lookup = defineTool({
      name: 'lookup',
      description: 'lookup',
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
      execute: async ({ q }) => {
        executions++
        assert.equal(requests.length, 1, 'tool execution must wait for the terminal model result')
        return `value:${q}`
      },
    })
    installStreamResponses([
      [
        data({ model: 'gpt-stream', choices: [{ delta: { reasoning_content: 'think ', content: 'preface ' }, finish_reason: null }] }),
        data({ model: 'gpt-stream', choices: [{ delta: { tool_calls: [toolCall('{"q":"stream"}')] }, finish_reason: null }] }),
        data({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 4 } }),
        data({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        DONE,
      ],
      [
        data({ model: 'gpt-stream', choices: [{ delta: { reasoning_content: 'finish-think ' }, finish_reason: null }] }),
        data({ model: 'gpt-stream', choices: [{ delta: { content: 'final' }, finish_reason: null }] }),
        data({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 5 } }),
        data({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        DONE,
      ],
    ], requests)

    const agent = makeAgent({ tools: [lookup] })
    const events = []
    for await (const event of agent.stream('go')) events.push(event)

    assert.deepEqual(events, [
      { type: 'reasoning', content: 'think ' },
      { type: 'delta', content: 'preface ' },
      {
        type: 'tool_call',
        index: 0,
        toolCall: {
          id: 'call-1',
          type: 'function',
          name: 'lookup',
          arguments: '{"q":"stream"}',
        },
      },
      { type: 'tool_start', name: 'lookup', arguments: { q: 'stream' } },
      { type: 'tool_end', name: 'lookup', result: 'value:stream' },
      { type: 'reasoning', content: 'finish-think ' },
      { type: 'delta', content: 'final' },
      { type: 'done', content: 'final', stopReason: 'completed' },
    ])
    assert.equal(events.filter(event => event.type === 'done').length, 1)
    assert.equal(executions, 1)
    assert.equal(requests.length, 2)
    assert.equal(requests[0].stream, true)
    assert.equal(requests[1].stream, true)

    assert.deepEqual(await agent.memory.getMessages(), [
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: 'preface ',
        tool_calls: [toolCall('{"q":"stream"}')],
        reasoning_content: 'think ',
      },
      { role: 'tool', tool_call_id: 'call-1', name: 'lookup', content: 'value:stream' },
      { role: 'assistant', content: 'final', reasoning_content: 'finish-think ' },
    ])
    assert.equal(agent.getTokenAnchor().totalTokens, 35)
  })

  it('uses normalized termination rather than streamed tool-like output to decide execution', async () => {
    let executions = 0
    installStreamResponses([[
      data({ choices: [{ delta: { tool_calls: [toolCall('{"q":"ignored"}')] }, finish_reason: null }] }),
      data({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
      DONE,
    ]])
    const agent = makeAgent({
      tools: [defineTool({
        name: 'lookup',
        description: 'lookup',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
        execute: async () => { executions++; return 'must not run' },
      })],
    })

    const events = []
    for await (const event of agent.stream('go')) events.push(event)

    assert.equal(executions, 0)
    assert.equal(events.filter(event => event.type === 'tool_start').length, 0)
    assert.equal(events.filter(event => event.type === 'tool_end').length, 0)
    assert.equal(events.filter(event => event.type === 'done').length, 1)
    assert.equal(events.at(-1).content, '')
    const assistant = (await agent.memory.getMessages()).at(-1)
    assert.deepEqual(assistant.tool_calls, [toolCall('{"q":"ignored"}')])
  })

  it('pairs invalid normalized stream calls without invoking the host tool', async () => {
    let executions = 0
    let beforeCalls = 0
    const toolEvents = []
    const requests = installStreamResponses([
      [
        data({ choices: [{ delta: { tool_calls: [toolCall('{bad json')] }, finish_reason: null }] }),
        data({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        DONE,
      ],
      [
        data({ choices: [{ delta: { content: 'recovered' }, finish_reason: null }] }),
        data({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        DONE,
      ],
    ])
    const agent = makeAgent({
      tools: [defineTool({
        name: 'lookup',
        description: 'lookup',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
        execute: async () => { executions++; return 'must not run' },
      })],
      hooks: { beforeToolCall: async () => { beforeCalls++; return true } },
    })
    agent.on('tool.call', event => toolEvents.push(event))

    const events = []
    for await (const event of agent.stream('go')) events.push(event)

    assert.equal(executions, 0)
    assert.equal(beforeCalls, 0)
    assert.deepEqual(events.find(event => event.type === 'tool_start'), {
      type: 'tool_start', name: 'lookup', arguments: {},
    })
    const toolEnd = events.find(event => event.type === 'tool_end')
    assert.match(toolEnd.result, /invalid arguments/)
    assert.equal(events.filter(event => event.type === 'done').length, 1)
    assert.equal(toolEvents.length, 1)
    assert.equal(toolEvents[0].ok, false)
    assert.equal(toolEvents[0].errorKind, 'invalid_arguments')

    assert.equal(requests.length, 2)
    const pairedAssistant = requests[1].messages.find(message => message.role === 'assistant')
    const pairedTool = requests[1].messages.find(message => message.role === 'tool')
    assert.equal(pairedAssistant.tool_calls[0].function.arguments, '{bad json')
    assert.equal(pairedTool.tool_call_id, 'call-1')
    assert.match(pairedTool.content, /invalid arguments/)
  })

  it('preserves delivered deltas and emits no done or assistant turn when the stream aborts', async () => {
    const controller = new AbortController()
    const encoder = new TextEncoder()
    globalThis.fetch = async (_url, init) => new Response(new ReadableStream({
      start(streamController) {
        streamController.enqueue(encoder.encode(`${data({
          choices: [{ delta: { content: 'partial' }, finish_reason: null }],
        })}\n\n`))
        init.signal.addEventListener('abort', () => {
          const error = new Error('The operation was aborted')
          error.name = 'AbortError'
          streamController.error(error)
        }, { once: true })
      },
    }), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })

    const agent = makeAgent()
    const iterator = agent.stream('go', { signal: controller.signal })
    const first = await iterator.next()
    assert.deepEqual(first, { value: { type: 'delta', content: 'partial' }, done: false })

    controller.abort()
    await assert.rejects(
      iterator.next(),
      error => error?.name === 'AbortError',
    )
    const history = await agent.memory.getMessages()
    assert.deepEqual(history, [
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'go' },
    ])
  })
})