import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { afterEach, describe, it } from 'node:test'

import { PlanAndExecuteStrategy, StepStatus } from './plan-and-execute.js'
import { defineTool } from './tool.js'

const ORIGINAL_FETCH = globalThis.fetch
const ENDPOINT = 'https://plan.example/v1/messages'
const API_KEY = 'anthropic-plan-key'
const MODEL = 'claude-plan-request'
const VERSION = '2026-10-21'
const BETA = ['plan-beta-a', 'plan-beta-b']
const THINKING = { type: 'adaptive', display: 'summarized' }
const MAX_TOKENS = 2048
const EFFORT = 'high'

function jsonResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function anthropicResponse({
  id,
  content,
  stopReason = 'end_turn',
  usage = { input_tokens: 12, output_tokens: 4 },
} = {}) {
  return {
    id,
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  }
}

function installQueue(entries) {
  const requests = []
  let index = 0
  globalThis.fetch = async (url, init) => {
    requests.push({
      url: String(url),
      method: init.method,
      headers: { ...init.headers },
      body: JSON.parse(init.body),
    })
    const entry = entries[index++]
    if (entry === undefined) throw new Error(`mock fetch response queue exhausted at call ${index}`)
    return typeof entry === 'function' ? entry(requests.at(-1), index - 1) : entry
  }
  return requests
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

// Validates: Requirements 12.3, 16.6, 19.2, 19.18

describe('Plan-and-Execute Anthropic mock integration', () => {
  it('uses one target through planner, tool ReAct, failure, replan, revised step, and synthesis', async () => {
    const exactToolBlocks = [
      {
        type: 'thinking',
        thinking: 'I should call the local probe.',
        signature: 'plan-step-signature-private',
        vendor_extension: { exact: true },
      },
      { type: 'redacted_thinking', data: 'plan-step-redacted-private' },
      { type: 'text', text: 'Calling the probe.' },
      { type: 'future_block', payload: { preserve: ['order', 1] } },
      { type: 'tool_use', id: 'call-plan-probe', name: 'probe', input: { value: 'alpha' } },
    ]
    const requests = installQueue([
      jsonResponse(anthropicResponse({
        id: 'msg-plan-planner',
        content: [{
          type: 'text',
          text: JSON.stringify([
            { step: 1, description: 'call the probe and retain its result' },
            { step: 2, description: 'force a model-boundary failure' },
            { step: 3, description: 'the replanner must replace this stale step' },
          ]),
        }],
      }), { headers: { 'request-id': 'req-plan-planner' } }),
      jsonResponse(anthropicResponse({
        id: 'msg-plan-tool',
        content: exactToolBlocks,
        stopReason: 'tool_use',
        usage: { input_tokens: 20, output_tokens: 8 },
      }), { headers: { 'request-id': 'req-plan-tool' } }),
      jsonResponse(anthropicResponse({
        id: 'msg-plan-step-final',
        content: [
          { type: 'thinking', thinking: 'The tool result is sufficient.', signature: 'plan-final-signature' },
          { type: 'text', text: 'probe step completed' },
        ],
        usage: { input_tokens: 24, output_tokens: 6 },
      }), { headers: { 'request-id': 'req-plan-step-final' } }),
      jsonResponse({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'forced Plan step failure' },
      }, {
        status: 400,
        headers: {
          'request-id': 'req-plan-forced-failure',
          'x-should-retry': 'false',
        },
      }),
      jsonResponse(anthropicResponse({
        id: 'msg-plan-replan',
        content: [{
          type: 'text',
          text: JSON.stringify([{ step: 1, description: 'execute the revised recovery step' }]),
        }],
      }), { headers: { 'request-id': 'req-plan-replan' } }),
      jsonResponse(anthropicResponse({
        id: 'msg-plan-revised-step',
        content: [{ type: 'text', text: 'revised step completed' }],
      }), { headers: { 'request-id': 'req-plan-revised-step' } }),
      jsonResponse(anthropicResponse({
        id: 'msg-plan-synthesis',
        content: [{ type: 'text', text: 'anthropic plan synthesis' }],
      }), { headers: { 'request-id': 'req-plan-synthesis' } }),
    ])

    const executions = []
    const probe = defineTool({
      name: 'probe',
      description: 'Return one probe value.',
      parameters: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      },
      execute: async ({ value }) => {
        executions.push(value)
        return `probe:${value}`
      },
    })
    const strategy = new PlanAndExecuteStrategy({
      url: ENDPOINT,
      apiKey: API_KEY,
      model: MODEL,
      target: {
        protocol: 'anthropic-messages',
        protocolOptions: {
          version: VERSION,
          beta: BETA,
          thinking: THINKING,
        },
      },
      tools: [probe],
      maxReplanAttempts: 1,
      stepMaxRounds: 3,
      outputTokens: { field: 'max_tokens', value: MAX_TOKENS },
      reasoningEffort: EFFORT,
      temperature: 0.4,
    })

    const operationNames = []
    const originalCallLlm = strategy._callLlm.bind(strategy)
    strategy._callLlm = async (...args) => {
      operationNames.push(args[2])
      return originalCallLlm(...args)
    }

    const result = await strategy.execute('exercise every Plan phase through Anthropic')

    assert.equal(result.content, 'anthropic plan synthesis')
    assert.deepEqual(executions, ['alpha'])
    assert.deepEqual(operationNames, [
      'plan.planner',
      'plan.step',
      'plan.step',
      'plan.step',
      'plan.replan',
      'plan.step',
      'plan.synthesizer',
    ])
    assert.deepEqual(result.plan.map(step => step.status), [
      StepStatus.COMPLETED,
      StepStatus.FAILED,
      StepStatus.COMPLETED,
    ])
    assert.equal(result.plan[0].result, 'probe step completed')
    assert.match(result.plan[1].result, /forced Plan step failure/)
    assert.equal(result.plan[2].description, 'execute the revised recovery step')
    assert.equal(result.plan[2].result, 'revised step completed')
    assert.equal(result.toolCallHistory.length, 1)
    assert.deepEqual({
      stepIndex: result.toolCallHistory[0].stepIndex,
      id: result.toolCallHistory[0].id,
      name: result.toolCallHistory[0].name,
      arguments: result.toolCallHistory[0].arguments,
      result: result.toolCallHistory[0].result,
      ok: result.toolCallHistory[0].ok,
    }, {
      stepIndex: 0,
      id: 'call-plan-probe',
      name: 'probe',
      arguments: { value: 'alpha' },
      result: 'probe:alpha',
      ok: true,
    })

    assert.deepEqual(strategy.target, {
      protocol: 'anthropic-messages',
      protocolOptions: {
        version: VERSION,
        beta: BETA,
        thinking: THINKING,
      },
    })
    assert.equal(Object.isFrozen(strategy.target), true)
    assert.equal(Object.isFrozen(strategy.target.protocolOptions), true)
    assert.equal(Object.isFrozen(strategy.target.protocolOptions.beta), true)
    assert.equal(Object.isFrozen(strategy.target.protocolOptions.thinking), true)

    assert.equal(requests.length, 7)
    for (const request of requests) {
      assert.equal(request.url, ENDPOINT)
      assert.equal(request.method, 'POST')
      assert.deepEqual(request.headers, {
        'Content-Type': 'application/json',
        'x-api-key': API_KEY,
        'anthropic-version': VERSION,
        'anthropic-beta': BETA.join(','),
      })
      assert.equal(request.body.model, MODEL)
      assert.equal(request.body.max_tokens, MAX_TOKENS)
      assert.deepEqual(request.body.output_config, { effort: EFFORT })
      assert.deepEqual(request.body.thinking, THINKING)
      assert.equal(Object.hasOwn(request.body, 'temperature'), false)
      assert.equal(Object.hasOwn(request.body, 'reasoning_effort'), false)
      assert.equal(Object.hasOwn(request.body, 'stream_options'), false)
      assert.equal(Object.hasOwn(request.body, 'Authorization'), false)
    }
    assert.deepEqual(requests.map(request => Object.hasOwn(request.body, 'tools')), [
      false,
      true,
      true,
      true,
      false,
      true,
      false,
    ])
    assert.deepEqual(requests[1].body.tools[0], {
      name: 'probe',
      description: 'Return one probe value.',
      input_schema: probe.parameters,
    })

    const firstStep = result.plan[0]
    assert.equal(firstStep.rounds, 2)
    const storedToolTurn = firstStep.messages.find(message =>
      message.role === 'assistant' && Array.isArray(message.tool_calls))
    assert.ok(storedToolTurn)
    assert.deepEqual(storedToolTurn.provider_state.replay.payload.blocks, exactToolBlocks)
    assert.deepEqual(storedToolTurn.provider_content.blocks, exactToolBlocks)
    assert.match(
      storedToolTurn.provider_state.replay.payload.integrity.prefixDigest,
      /^[a-f0-9]{64}$/,
    )
    assert.equal(
      storedToolTurn.provider_content.prefix_digest,
      storedToolTurn.provider_state.replay.payload.integrity.prefixDigest,
    )
    assert.notStrictEqual(storedToolTurn.provider_state.replay.payload.blocks, exactToolBlocks)
    assert.notStrictEqual(storedToolTurn.provider_content.blocks, exactToolBlocks)

    const replayedToolTurn = requests[2].body.messages.find(message => message.role === 'assistant')
    assert.deepEqual(replayedToolTurn, {
      role: 'assistant',
      content: exactToolBlocks,
    })
    const replayedResult = requests[2].body.messages.find(message =>
      message.role === 'user'
      && message.content.some(block => block.type === 'tool_result'))
    assert.deepEqual(replayedResult, {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'call-plan-probe',
        content: 'probe:alpha',
      }],
    })
  })

  it('keeps Anthropic block parsing and ReAct-only facilities outside Plan control flow', async () => {
    const source = await readFile(new URL('./plan-and-execute.js', import.meta.url), 'utf8')

    for (const forbidden of [
      /\bprovider_content\b/,
      /\bprefix_digest\b/,
      /\breplay\.payload\b/,
      /\bcontent_block(?:_start|_delta|_stop)?\b/,
      /['"]thinking['"]/,
      /['"]redacted_thinking['"]/,
      /['"]tool_use['"]/,
      /['"]tool_result['"]/,
      /\.blocks\b/,
    ]) {
      assert.doesNotMatch(source, forbidden, `Plan must not parse Anthropic wire state: ${forbidden}`)
    }

    for (const reactOnly of [
      /\bSkillFilter\b/,
      /\b_withSkillListingNote\b/,
      /\b_pendingInjections\b/,
      /\b_mergePendingIntoUserMessage\b/,
      /\b_keepAliveOnce\b/,
      /\b_applySpill\b/,
      /\bspill_read\b/,
      /\bspill_search\b/,
    ]) {
      assert.doesNotMatch(source, reactOnly, `Plan must exclude ReAct-only facility: ${reactOnly}`)
    }

    assert.match(source, /\bcreateModelRequestFromMessages\b/)
    assert.match(source, /\binvokeModel\b/)
    assert.match(source, /\biterateModel\b/)
    assert.match(source, /\battachModelTurn\b/)
  })
})
