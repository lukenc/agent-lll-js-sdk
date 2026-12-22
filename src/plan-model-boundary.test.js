import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { afterEach, describe, it } from 'node:test'

import { Agent } from './agent.js'
import { createModelTurnResult } from './model-io/model-result.js'
import { createProviderState } from './model-io/provider-state.js'
import { PlanAndExecuteStrategy, PlanStep } from './plan-and-execute.js'
import { defineTool } from './tool.js'

const ORIGINAL_FETCH = globalThis.fetch
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions'

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

function completion({ content = '', reasoning, toolCalls, finishReason, usage } = {}) {
  const message = { role: 'assistant', content }
  if (reasoning !== undefined) message.reasoning_content = reasoning
  if (toolCalls !== undefined) message.tool_calls = toolCalls
  return {
    model: 'gpt-plan-result',
    choices: [{
      index: 0,
      message,
      finish_reason: finishReason ?? (toolCalls ? 'tool_calls' : 'stop'),
    }],
    usage: usage ?? { prompt_tokens: 10, completion_tokens: 2 },
  }
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

// Validates: Requirements 1.12, 12.3

describe('Plan-and-Execute ProtocolTarget propagation', () => {
  it('defensively normalizes a direct target and receives the Agent main target', () => {
    const protocolOptions = { nested: { mode: 'plan' } }
    const direct = new PlanAndExecuteStrategy({
      url: OPENAI_URL,
      apiKey: 'sk-test',
      model: 'gpt-plan',
      protocol: 'openai-chat-completions',
      protocolOptions,
    })
    protocolOptions.nested.mode = 'mutated'

    assert.deepEqual(direct.target, {
      protocol: 'openai-chat-completions',
      protocolOptions: { nested: { mode: 'plan' } },
    })
    assert.equal(Object.isFrozen(direct.target), true)
    assert.equal(Object.isFrozen(direct.target.protocolOptions.nested), true)
    assert.equal('url' in direct.target, false)
    assert.equal('apiKey' in direct.target, false)
    assert.equal('model' in direct.target, false)

    const agent = new Agent({
      provider: 'openai',
      apiKey: 'sk-test',
      model: 'gpt-plan',
      protocolOptions: { inherited: true },
      planAndExecuteOpts: {
        protocol: 'anthropic-messages',
        protocolOptions: { mustNotOverride: true },
      },
    })
    const delegated = agent._getPlanAndExecuteStrategy()
    assert.deepEqual(delegated.target, agent.mainTarget)
    assert.equal(delegated.target.protocol, 'openai-chat-completions')
    assert.deepEqual(delegated.target.protocolOptions, { inherited: true })

    assert.throws(
      () => new PlanAndExecuteStrategy({
        url: OPENAI_URL,
        apiKey: 'sk-test',
        model: 'gpt-plan',
        protocol: 'openai-responses-preview',
      }),
      /Expected one of: openai-chat-completions, anthropic-messages, openai-responses/,
    )
  })
})

// Validates: Requirements 19.2, 21.11, 21.16

describe('Plan-and-Execute protocol-neutral model boundary', () => {
  it('keeps exact OpenAI Plan field order while using normalized tool turns', async () => {
    const lookup = defineTool({
      name: 'lookup',
      description: 'Look up a value',
      parameters: {
        type: 'object',
        properties: { q: { type: 'string' } },
        required: ['q'],
      },
      execute: async ({ q }) => `value:${q}`,
    })
    const call = {
      id: 'call-plan',
      type: 'function',
      function: { name: 'lookup', arguments: '{"q":"plan"}' },
    }
    const responses = [
      completion({ content: '[{"step":1,"description":"lookup once"}]' }),
      completion({ content: null, reasoning: 'tool-think', toolCalls: [call] }),
      completion({ content: 'step-done', reasoning: 'final-think' }),
    ]
    const rawBodies = []
    globalThis.fetch = async (_url, init) => {
      rawBodies.push(init.body)
      const response = responses.shift()
      if (!response) throw new Error('response fixture exhausted')
      return jsonResponse(response)
    }

    const strategy = new PlanAndExecuteStrategy({
      url: OPENAI_URL,
      apiKey: 'sk-test',
      model: 'gpt-plan',
      temperature: 0.2,
      tools: [lookup],
      reasoningEffort: 'max',
      outputTokens: { field: 'max_completion_tokens', value: 64 },
    })
    const result = await strategy.execute('do the lookup')

    assert.equal(result.content, 'step-done')
    assert.equal(rawBodies.length, 3)

    const planner = JSON.parse(rawBodies[0])
    assert.equal(rawBodies[0], JSON.stringify({
      model: 'gpt-plan',
      messages: planner.messages,
      temperature: 0.2,
      max_completion_tokens: 64,
      reasoning_effort: 'max',
      stream: false,
    }))

    const firstStep = JSON.parse(rawBodies[1])
    assert.equal(rawBodies[1], JSON.stringify({
      model: 'gpt-plan',
      messages: firstStep.messages,
      temperature: 0.2,
      tools: firstStep.tools,
      max_completion_tokens: 64,
      reasoning_effort: 'max',
      stream: false,
    }))

    const secondStep = JSON.parse(rawBodies[2])
    assert.equal(rawBodies[2], JSON.stringify({
      model: 'gpt-plan',
      messages: secondStep.messages,
      temperature: 0.2,
      tools: secondStep.tools,
      max_completion_tokens: 64,
      reasoning_effort: 'max',
      stream: false,
    }))
    assert.deepEqual(
      secondStep.messages.find(message => message.role === 'assistant'),
      {
        role: 'assistant',
        content: null,
        tool_calls: [call],
        reasoning_content: 'tool-think',
      },
    )
    assert.deepEqual(result.plan[0].usage, {
      input_tokens: 20,
      output_tokens: 4,
      cached_tokens: 0,
      reasoning_tokens: 0,
    })
    assert.equal(result.toolCallHistory[0].result, 'value:plan')
  })

  it('uses the generic attach helper to keep opaque ProviderState in step trace memory', async () => {
    const state = createProviderState({
      protocol: 'openai-chat-completions',
      replay: { opaque: { value: 1 } },
    })
    const strategy = new PlanAndExecuteStrategy({
      url: OPENAI_URL,
      apiKey: 'sk-test',
      model: 'gpt-plan',
    })
    strategy._callLlm = async () => createModelTurnResult({
      items: [{ kind: 'message', role: 'assistant', content: 'done' }],
      text: 'done',
      termination: { kind: 'stop' },
      usage: { input_tokens: 3, output_tokens: 1 },
      model: 'gpt-plan-result',
      providerState: state,
    })

    const step = new PlanStep(0, 'attach state')
    const content = await strategy._reactLoop('run', null, 1, undefined, [], step)
    state.replay.opaque.value = 9

    assert.equal(content, 'done')
    assert.deepEqual(step.messages.at(-1), {
      role: 'assistant',
      content: 'done',
      provider_state: {
        protocol: 'openai-chat-completions',
        mode: 'full-history',
        replay: { opaque: { value: 1 } },
      },
    })
    assert.deepEqual(step.usage, {
      input_tokens: 3,
      output_tokens: 1,
      cached_tokens: 0,
      reasoning_tokens: 0,
    })
  })

  it('contains no legacy response or low-level facade parsing in Plan control flow', async () => {
    const source = await readFile(new URL('./plan-and-execute.js', import.meta.url), 'utf8')
    for (const forbidden of [
      /\bsyncChat\b/,
      /\bstreamChat\b/,
      /\.choices\b/,
      /\bparseToolCalls\b/,
      /\bformatToolsForOpenAI\b/,
    ]) {
      assert.doesNotMatch(source, forbidden)
    }
    assert.match(source, /\binvokeModel\b/)
    assert.match(source, /\biterateModel\b/)
    assert.match(source, /\battachModelTurn\b/)
  })
})
