import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'

import { Agent } from './agent.js'
import { SlidingWindowMemory } from './memory.js'
import { PlanAndExecuteStrategy, StepStatus } from './plan-and-execute.js'
import { defineTool } from './tool.js'

const ORIGINAL_FETCH = globalThis.fetch

function jsonResponse(payload, status = 200) {
  return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function completion(content, { model = 'normalized-model', usage } = {}) {
  return {
    // Supplier-shaped decoys must stay below the adapter boundary. Runtime
    // stages should consume only the normalized result derived from choices.
    content: [{ type: 'text', text: 'wrong-anthropic-decoy' }],
    output: [{ type: 'message', content: 'wrong-responses-decoy' }],
    model,
    choices: [{
      index: 0,
      message: { role: 'assistant', content },
      finish_reason: 'stop',
    }],
    usage: usage ?? { prompt_tokens: 10, completion_tokens: 2 },
  }
}

function installResponses(responses) {
  const requests = []
  let index = 0
  globalThis.fetch = async (url, init) => {
    requests.push({
      url: String(url),
      headers: { ...init.headers },
      body: JSON.parse(init.body),
    })
    const response = responses[index++]
    if (!response) throw new Error(`response fixture exhausted at call ${index}`)
    return response
  }
  return requests
}

function assertCredentialFreeModelRequest(request, target) {
  assert.equal(typeof request.model, 'string')
  assert.ok(Array.isArray(request.instructions))
  assert.ok(Array.isArray(request.input))
  assert.ok(Array.isArray(request.tools))
  assert.equal(typeof request.generation, 'object')
  assert.deepEqual(request.target, target)
  for (const field of ['url', 'apiKey', 'messages', 'choices', 'content', 'output']) {
    assert.equal(Object.hasOwn(request, field), false, `ModelRequest leaked ${field}`)
  }
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

// Validates: Requirements 12.3, 16.6, 19.2

describe('Plan-and-Execute complete protocol-neutral call chain', () => {
  test('planner, step, replan, and synthesizer share one target and consume normalized text only', async () => {
    const requests = installResponses([
      jsonResponse(completion(JSON.stringify([
        { step: 1, description: 'first step fails at the model boundary' },
        { step: 2, description: 'original remaining step' },
      ]), { model: 'planner-result' })),
      jsonResponse('forced non-retryable step failure', 400),
      jsonResponse(completion(JSON.stringify([
        { step: 1, description: 'execute the revised step' },
      ]), { model: 'replan-result' })),
      jsonResponse(completion('normalized-step-result', { model: 'step-result' })),
      jsonResponse(completion('normalized-synthesis', { model: 'synthesis-result' })),
    ])

    const tool = defineTool({
      name: 'probe',
      description: 'A local function schema used by Plan step requests.',
      parameters: { type: 'object', properties: {} },
      execute: async () => 'unused',
    })
    const strategy = new PlanAndExecuteStrategy({
      url: 'https://plan.example/v1/chat/completions',
      apiKey: 'plan-key',
      model: 'plan-model',
      protocol: 'openai-chat-completions',
      protocolOptions: { lane: 'plan-test' },
      tools: [tool],
      maxReplanAttempts: 1,
      stepMaxRounds: 1,
    })

    const operationNames = []
    const originalCallLlm = strategy._callLlm.bind(strategy)
    strategy._callLlm = async (...args) => {
      operationNames.push(args[2])
      return originalCallLlm(...args)
    }

    const result = await strategy.execute('run every Plan stage')

    assert.deepEqual(operationNames, [
      'plan.planner',
      'plan.step',
      'plan.replan',
      'plan.step',
      'plan.synthesizer',
    ])
    assert.equal(result.content, 'normalized-synthesis')
    assert.deepEqual(result.plan.map(step => step.status), [
      StepStatus.FAILED,
      StepStatus.COMPLETED,
    ])
    assert.equal(result.plan[1].result, 'normalized-step-result')
    assert.equal(JSON.stringify(result).includes('wrong-anthropic-decoy'), false)
    assert.equal(JSON.stringify(result).includes('wrong-responses-decoy'), false)

    assert.equal(requests.length, 5)
    assert.ok(requests.every(request => request.url === 'https://plan.example/v1/chat/completions'))
    assert.ok(requests.every(request => request.body.model === 'plan-model'))
    assert.ok(requests.every(request => Array.isArray(request.body.messages)))
    assert.ok(requests.every(request => request.body.stream === false))
    assert.equal(Object.hasOwn(requests[0].body, 'tools'), false, 'planner must not receive step tools')
    assert.equal(requests[1].body.tools[0].function.name, 'probe')
    assert.equal(Object.hasOwn(requests[2].body, 'tools'), false, 'replanner must not receive step tools')
    assert.equal(requests[3].body.tools[0].function.name, 'probe')
    assert.equal(Object.hasOwn(requests[4].body, 'tools'), false, 'synthesizer must not receive step tools')
  })
})

// Validates: Requirements 12.5, 16.7, 19.4

describe('Subagent alias to child runtime call chain', () => {
  test('an explicit alias target constructs the child ModelRequest and normalized child memory', async () => {
    const requests = installResponses([
      jsonResponse(completion('normalized-child-report', {
        model: 'child-result-model',
        usage: { prompt_tokens: 17, completion_tokens: 4 },
      })),
    ])

    let childOptions
    let childAgent
    const parent = new Agent({
      provider: 'openai',
      apiKey: 'parent-key',
      model: 'parent-model',
      memory: new SlidingWindowMemory(20),
      subagents: {
        modelAliases: {
          childLane: {
            model: 'child-model',
            apiKey: 'child-key',
            url: 'https://child.example/v1/chat/completions',
            protocol: 'openai-chat-completions',
            protocolOptions: { lane: 'child-test' },
          },
        },
        createAgent(options) {
          childOptions = options
          childAgent = new Agent(options)
          return childAgent
        },
        retry: { maxAttempts: 1, attemptTimeoutMs: null },
      },
    })

    const spawn = parent.getTools().find(tool => tool.name === 'agent')
    const rendered = await spawn.execute({
      description: 'verify the child model boundary',
      prompt: 'Return a report.',
      model: 'childLane',
      run_in_background: false,
    }, { ...parent._toolContextExtra })

    assert.match(rendered, /^\[agent:general-purpose-1 succeeded\]/)
    assert.match(rendered, /normalized-child-report/)
    assert.equal(childOptions.protocol, 'openai-chat-completions')
    assert.deepEqual(childOptions.protocolOptions, { lane: 'child-test' })
    assert.deepEqual(childAgent.mainTarget, {
      protocol: 'openai-chat-completions',
      protocolOptions: { lane: 'child-test' },
    })

    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://child.example/v1/chat/completions')
    assert.equal(requests[0].headers.Authorization, 'Bearer child-key')
    assert.equal(requests[0].body.model, 'child-model')
    assert.equal(requests[0].body.stream, false)

    const childHistory = await childAgent.memory.getMessages()
    assert.deepEqual(childHistory.at(-1), {
      role: 'assistant',
      content: 'normalized-child-report',
    })
    assert.equal(JSON.stringify(childHistory).includes('wrong-anthropic-decoy'), false)
    assert.equal(JSON.stringify(childHistory).includes('wrong-responses-decoy'), false)

    const request = childAgent._createMainModelRequest(childHistory, childAgent.tools)
    assertCredentialFreeModelRequest(request, childAgent.mainTarget)
    assert.ok(request.input.some(entry =>
      entry.kind === 'message' && entry.role === 'assistant' && entry.content === 'normalized-child-report'))
  })
})
