import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

import { Agent } from '../../agent.js'
import { SlidingWindowMemory } from '../../memory.js'
import {
  getExecutableLocalToolCalls,
} from '../../model-io/model-result.js'
import {
  openAIChatResponseToModelTurnResult,
} from '../openai-chat-completions.js'
import { defineTool } from '../../tool.js'
import { decodeAnthropicResponse } from './response.js'

const PROPERTY_SEED_ENV = 'PROPERTY10_SEED'
const PROPERTY_RUNS = 100
const ORIGINAL_FETCH = globalThis.fetch
const TOOL_NAMES = Object.freeze(['tool_alpha', 'tool_beta', 'tool_gamma'])
const SAFE_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789_']
const LOCAL_KINDS = new Set([
  'valid_known',
  'valid_unknown',
  'malformed_local',
  'non_object_local',
])
const VALID_LOCAL_KINDS = new Set(['valid_known', 'valid_unknown'])

const safeTokenArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 1, maxLength: 14 })
  .map(characters => characters.join(''))

const jsonObjectArbitrary = fc.dictionary(
  safeTokenArbitrary.map(token => `field_${token}`),
  fc.jsonValue(),
  { maxKeys: 5 },
)

const nonObjectArbitrary = fc.oneof(
  safeTokenArbitrary.map(token => ({
    value: `secret_${token}`,
    secret: `secret_${token}`,
  })),
  fc.tuple(safeTokenArbitrary, fc.jsonValue()).map(([token, value]) => ({
    value: [`secret_${token}`, value],
    secret: `secret_${token}`,
  })),
  fc.integer().map(value => ({ value, secret: null })),
  fc.boolean().map(value => ({ value, secret: null })),
  fc.constant({ value: null, secret: null }),
)

const extraItemArbitrary = fc.record({
  kind: fc.constantFrom(
    'valid_known',
    'valid_unknown',
    'malformed_local',
    'non_object_local',
    'server_tool',
    'opaque',
  ),
  target: fc.constantFrom(...TOOL_NAMES),
  arguments: jsonObjectArbitrary,
  nonObject: nonObjectArbitrary,
  token: safeTokenArbitrary,
  order: fc.integer(),
  serverType: fc.constantFrom('server_tool_use', 'web_search_call', 'remote_mcp_call'),
})

const scenarioArbitrary = fc.record({
  availableTools: fc.subarray([...TOOL_NAMES]),
  anthropicStopReason: fc.constantFrom(
    'tool_use',
    'end_turn',
    'stop_sequence',
    'max_tokens',
    'pause_turn',
    'refusal',
    'future_stop_reason',
    null,
  ),
  validArguments: jsonObjectArbitrary,
  nonObject: nonObjectArbitrary,
  token: safeTokenArbitrary,
  unknownSuffix: safeTokenArbitrary,
  mandatoryOrder: fc.array(fc.integer(), { minLength: 6, maxLength: 6 }),
  extras: fc.array(extraItemArbitrary, { maxLength: 5 }),
  serverType: fc.constantFrom('server_tool_use', 'web_search_call', 'remote_mcp_call'),
})

function configuredPropertySeed() {
  const value = process.env[PROPERTY_SEED_ENV]
  if (value === undefined || value === '') return undefined
  const seed = Number(value)
  if (!Number.isSafeInteger(seed)) {
    throw new TypeError(`${PROPERTY_SEED_ENV} must be a safe integer`)
  }
  return seed
}

const propertySeed = configuredPropertySeed()
const propertyConfiguration = {
  numRuns: PROPERTY_RUNS,
  ...(propertySeed === undefined ? {} : { seed: propertySeed }),
}

function materializeSpecs(scenario) {
  const mandatory = [
    {
      kind: 'valid_known',
      target: 'tool_alpha',
      arguments: scenario.validArguments,
      token: scenario.token,
      order: scenario.mandatoryOrder[0],
    },
    {
      kind: 'valid_unknown',
      target: 'tool_beta',
      arguments: scenario.validArguments,
      token: scenario.unknownSuffix,
      order: scenario.mandatoryOrder[1],
    },
    {
      kind: 'malformed_local',
      target: 'tool_beta',
      arguments: scenario.validArguments,
      token: scenario.token,
      order: scenario.mandatoryOrder[2],
    },
    {
      kind: 'non_object_local',
      target: 'tool_gamma',
      arguments: scenario.validArguments,
      nonObject: scenario.nonObject,
      token: scenario.token,
      order: scenario.mandatoryOrder[3],
    },
    {
      kind: 'server_tool',
      target: 'tool_alpha',
      arguments: scenario.validArguments,
      token: scenario.token,
      order: scenario.mandatoryOrder[4],
      serverType: scenario.serverType,
    },
    {
      kind: 'opaque',
      target: 'tool_alpha',
      arguments: scenario.validArguments,
      token: scenario.token,
      order: scenario.mandatoryOrder[5],
    },
  ]

  return [...mandatory, ...scenario.extras]
    .map((blueprint, index) => {
      const id = `call_${index}_${blueprint.token}`
      const name = blueprint.kind === 'valid_unknown'
        ? `missing_${blueprint.token}`
        : blueprint.kind === 'server_tool'
          ? `server_${blueprint.token}`
          : blueprint.kind === 'opaque'
            ? `opaque_${blueprint.token}`
            : blueprint.target
      const argumentsObject = {
        ...blueprint.arguments,
        callId: id,
      }
      const malformedPayload = `{"secret_${blueprint.token}":`
      return {
        ...blueprint,
        id,
        name,
        argumentsObject,
        malformedPayload,
        nonObject: blueprint.nonObject ?? scenario.nonObject,
      }
    })
    .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
}

function toAnthropicBlock(spec) {
  if (spec.kind === 'server_tool') {
    return {
      type: spec.serverType,
      id: spec.id,
      name: spec.name,
      input: spec.argumentsObject,
    }
  }
  if (spec.kind === 'opaque') {
    return {
      type: 'future_output_item',
      id: spec.id,
      name: spec.name,
      payload: spec.argumentsObject,
    }
  }
  return {
    type: 'tool_use',
    id: spec.id,
    name: spec.name,
    input: spec.kind === 'malformed_local'
      ? spec.malformedPayload
      : spec.kind === 'non_object_local'
        ? spec.nonObject.value
        : spec.argumentsObject,
  }
}

function anthropicResponse(specs, stopReason) {
  return {
    id: 'msg_property_local_calls',
    type: 'message',
    role: 'assistant',
    model: 'claude-property-local-calls',
    content: specs.map(toAnthropicBlock),
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 11, output_tokens: 7 },
  }
}

function localSpecs(specs) {
  return specs.filter(spec => LOCAL_KINDS.has(spec.kind))
}

function toOpenAIToolCall(spec) {
  return {
    id: spec.id,
    type: 'function',
    function: {
      name: spec.name,
      arguments: spec.kind === 'malformed_local'
        ? spec.malformedPayload
        : spec.kind === 'non_object_local'
          ? JSON.stringify(spec.nonObject.value)
          : JSON.stringify(spec.argumentsObject),
    },
  }
}

function openAIResponse(specs, finishReason) {
  return {
    id: `chatcmpl_property_${finishReason}`,
    model: 'openai-property-local-calls',
    choices: [{
      index: 0,
      finish_reason: finishReason,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: localSpecs(specs).map(toOpenAIToolCall),
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 6 },
  }
}

function expectedAnthropicTermination(stopReason) {
  if (stopReason === 'tool_use') return 'local_tool_calls'
  if (stopReason === 'end_turn' || stopReason === 'stop_sequence') return 'stop'
  if (stopReason === 'max_tokens') return 'length'
  if (stopReason === 'pause_turn') return 'paused'
  if (stopReason === 'refusal') return 'refusal'
  return 'unknown'
}

function assertNormalizedItems(specs, result, { invalidErrorCode }) {
  assert.equal(result.items.length, specs.length)
  const expectedLocalIds = []

  specs.forEach((spec, index) => {
    const item = result.items[index]
    if (!LOCAL_KINDS.has(spec.kind)) {
      assert.equal(item.kind, 'opaque')
      assert.equal(Object.hasOwn(item, 'call'), false)
      return
    }

    expectedLocalIds.push(spec.id)
    assert.equal(item.kind, 'local_tool_call')
    assert.equal(item.call.id, spec.id)
    assert.equal(item.call.name, spec.name)

    if (VALID_LOCAL_KINDS.has(spec.kind)) {
      const expectedArguments = jsonTransportValue(spec.argumentsObject)
      assert.equal(item.call.executable, true)
      assert.equal(Object.hasOwn(item.call, 'errorCode'), false)
      assert.deepEqual(item.call.arguments, expectedArguments)
      assert.deepEqual(JSON.parse(item.call.argumentsJson), expectedArguments)
      assert.equal(Array.isArray(item.call.arguments), false)
    } else {
      assert.equal(item.call.executable, false)
      assert.equal(item.call.errorCode, invalidErrorCode)
      assert.deepEqual(item.call.arguments, {})
      assert.equal(item.call.argumentsJson, '{}')
    }
  })

  assert.deepEqual(result.toolCalls.map(call => call.id), expectedLocalIds)
  const opaqueIds = new Set(
    specs.filter(spec => !LOCAL_KINDS.has(spec.kind)).map(spec => spec.id),
  )
  assert.equal(result.toolCalls.some(call => opaqueIds.has(call.id)), false)

  const expectedExecutable = result.termination.kind === 'local_tool_calls'
    ? result.toolCalls.filter(call => call.executable)
    : []
  assert.deepEqual(
    getExecutableLocalToolCalls(result).map(call => call.id),
    expectedExecutable.map(call => call.id),
  )
}

function makeTools(availableTools, executions) {
  return availableTools.map(name => defineTool({
    name,
    description: `Execute ${name}`,
    parameters: { type: 'object', additionalProperties: true },
    execute: async argumentsObject => {
      executions.push({ name, arguments: structuredClone(argumentsObject) })
      return `executed:${name}:${argumentsObject.callId}`
    },
  }))
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function jsonTransportValue(value) {
  return JSON.parse(JSON.stringify(value))
}

function assertSafePairedResult({ call, message, spec, availableTools }) {
  assert.equal(message.role, 'tool')
  assert.equal(message.tool_call_id, call.id)
  assert.equal(message.name, call.name)
  assert.equal(typeof message.content, 'string')

  if (!call.executable) {
    assert.match(message.content, /^Error: Tool call /)
    if (call.errorCode === 'truncated_arguments') {
      assert.match(message.content, /truncated by the model/)
    } else {
      assert.match(message.content, /invalid arguments/)
    }
    assert.equal(message.content.includes(spec.malformedPayload), false)
    if (spec.nonObject?.secret) {
      assert.equal(message.content.includes(spec.nonObject.secret), false)
    }
    return
  }

  if (!availableTools.has(call.name)) {
    assert.match(message.content, new RegExp(`^Error: Tool "${call.name}" not found\\.`))
    return
  }

  assert.equal(message.content, `executed:${call.name}:${call.arguments.callId}`)
}

async function driveAgent({
  protocol,
  rawResponse,
  normalizedResult,
  specs,
  availableToolNames,
}) {
  let fetchCount = 0
  globalThis.fetch = async () => {
    fetchCount++
    return jsonResponse(rawResponse)
  }

  const executions = []
  const availableTools = new Set(availableToolNames)
  const agent = new Agent({
    provider: protocol === 'anthropic-messages' ? 'anthropic' : 'openai',
    protocol,
    apiKey: 'property-test-key',
    model: 'property-local-call-model',
    url: 'https://property.example.test/v1/model',
    memory: new SlidingWindowMemory(50),
    context: { contextWindow: 16_384, compaction: false },
    maxRounds: 1,
    tools: makeTools(availableToolNames, executions),
  })

  await agent.chat('exercise the generated parallel output items')
  assert.equal(fetchCount, 1)

  const permittedCalls = normalizedResult.termination.kind === 'local_tool_calls'
    ? normalizedResult.toolCalls
    : []
  const expectedExecutions = permittedCalls.filter(call =>
    call.executable && availableTools.has(call.name)
  )
  assert.deepEqual(executions, expectedExecutions.map(call => ({
    name: call.name,
    arguments: call.arguments,
  })))

  const history = await agent.memory.getMessages()
  const toolMessages = history.filter(message => message.role === 'tool')
  assert.deepEqual(
    toolMessages.map(message => message.tool_call_id),
    permittedCalls.map(call => call.id),
  )

  const specsById = new Map(specs.map(spec => [spec.id, spec]))
  permittedCalls.forEach((call, index) => {
    assertSafePairedResult({
      call,
      message: toolMessages[index],
      spec: specsById.get(call.id),
      availableTools,
    })
  })

  const opaqueIds = new Set(
    specs.filter(spec => !LOCAL_KINDS.has(spec.kind)).map(spec => spec.id),
  )
  assert.equal(toolMessages.some(message => opaqueIds.has(message.tool_call_id)), false)

  if (protocol === 'anthropic-messages') {
    const assistant = history.find(message =>
      message.role === 'assistant' && message.provider_state?.protocol === protocol
    )
    assert.ok(assistant)
    assert.deepEqual(
      (assistant.tool_calls ?? []).map(call => call.id),
      normalizedResult.toolCalls.map(call => call.id),
    )
    assert.equal(
      (assistant.tool_calls ?? []).some(call => opaqueIds.has(call.id)),
      false,
    )
    assert.deepEqual(
      assistant.provider_state.replay.payload.blocks,
      jsonTransportValue(rawResponse.content),
    )
  }
}

// Feature: anthropic-messages-protocol, Property 10: Only valid normalized local calls are executable
// **Validates: Requirements 4.4, 4.5, 4.11, 4.12, 5.8, 5.9, 5.10, 5.11, 19.13, 19.14, 19.22**
test(`Property 10: only valid normalized local calls are executable (seed=${propertySeed ?? 'random'}, numRuns=${PROPERTY_RUNS})`, async t => {
  t.after(() => {
    globalThis.fetch = ORIGINAL_FETCH
  })

  await fc.assert(
    fc.asyncProperty(scenarioArbitrary, async scenario => {
      const specs = materializeSpecs(scenario)
      const anthropicRaw = anthropicResponse(specs, scenario.anthropicStopReason)
      const anthropicResult = decodeAnthropicResponse(anthropicRaw)

      assert.equal(
        anthropicResult.termination.kind,
        expectedAnthropicTermination(scenario.anthropicStopReason),
      )
      assertNormalizedItems(specs, anthropicResult, {
        invalidErrorCode: 'invalid_arguments',
      })
      await driveAgent({
        protocol: 'anthropic-messages',
        rawResponse: anthropicRaw,
        normalizedResult: anthropicResult,
        specs,
        availableToolNames: scenario.availableTools,
      })

      for (const finishReason of ['tool_calls', 'length']) {
        const openAIRaw = openAIResponse(specs, finishReason)
        const openAIResult = openAIChatResponseToModelTurnResult(openAIRaw)
        assert.equal(openAIResult.termination.kind, 'local_tool_calls')
        assertNormalizedItems(localSpecs(specs), openAIResult, {
          invalidErrorCode: finishReason === 'length'
            ? 'truncated_arguments'
            : 'invalid_arguments',
        })
        await driveAgent({
          protocol: 'openai-chat-completions',
          rawResponse: openAIRaw,
          normalizedResult: openAIResult,
          specs: localSpecs(specs),
          availableToolNames: scenario.availableTools,
        })
      }
    }),
    propertyConfiguration,
  )
})
