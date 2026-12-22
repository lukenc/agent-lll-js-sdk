import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

import {
  MODEL_INPUT_KINDS,
  createLocalFunctionTool,
  createModelRequestFromMessages,
} from '../../model-io/model-request.js'
import {
  createModelTurnResult,
  createNormalizedToolCall,
  getExecutableLocalToolCalls,
  toLegacyFinishReason,
} from '../../model-io/model-result.js'
import { defineTool } from '../../tool.js'
import { encodeAnthropicRequest } from './request.js'

const PROPERTY_SEED = 907704113
const PROPERTY_RUNS = 300
const PROTOCOL = 'anthropic-messages'
const SAFE_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789_']
const RESULT_KIND_PERMUTATIONS = Object.freeze([
  ['text', 'image', 'error'],
  ['text', 'error', 'image'],
  ['image', 'text', 'error'],
  ['image', 'error', 'text'],
  ['error', 'text', 'image'],
  ['error', 'image', 'text'],
])
const TERMINATION_CASES = Object.freeze([
  ['stop', 'stop'],
  ['length', 'length'],
  ['local_tool_calls', 'tool_calls'],
  ['paused', null],
  ['refusal', null],
])

const safeTokenArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 1, maxLength: 16 })
  .map(characters => characters.join(''))

const shortTextArbitrary = fc.string({ maxLength: 64 })
const jsonObjectArbitrary = fc.dictionary(
  safeTokenArbitrary.map(token => `arg_${token}`),
  fc.jsonValue(),
  { maxKeys: 5 },
)

const schemaPropertyArbitrary = fc.record({
  type: fc.constantFrom('string', 'number', 'integer', 'boolean'),
  description: shortTextArbitrary,
  nullable: fc.boolean(),
}).map(({ type, description, nullable }) => ({
  type,
  description,
  ...(nullable ? { anyOf: [{ type }, { type: 'null' }] } : {}),
}))

const inputSchemaArbitrary = fc.record({
  entries: fc.uniqueArray(
    fc.tuple(
      safeTokenArbitrary.map(token => `field_${token}`),
      schemaPropertyArbitrary,
    ),
    {
      maxLength: 5,
      selector: ([name]) => name,
    },
  ),
  requiredMask: fc.array(fc.boolean(), { maxLength: 5 }),
  additionalProperties: fc.boolean(),
  title: shortTextArbitrary,
  extension: fc.jsonValue(),
}).map(({ entries, requiredMask, additionalProperties, title, extension }) => ({
  type: 'object',
  title,
  properties: Object.fromEntries(entries),
  required: entries
    .filter((_, index) => requiredMask[index] === true)
    .map(([name]) => name),
  additionalProperties,
  'x-property-data': extension,
}))

const callSpecArbitrary = fc.record({
  suffix: safeTokenArbitrary,
  description: shortTextArbitrary,
  schema: inputSchemaArbitrary,
  arguments: jsonObjectArbitrary,
  resultText: shortTextArbitrary,
  imageText: shortTextArbitrary,
  errorText: shortTextArbitrary,
  includeResultName: fc.boolean(),
})

const scenarioArbitrary = fc.record({
  callSpecs: fc.tuple(callSpecArbitrary, callSpecArbitrary, callSpecArbitrary),
  invalidIndex: fc.integer({ min: 0, max: 2 }),
  invalidToken: safeTokenArbitrary,
  resultPermutation: fc.integer({ min: 0, max: RESULT_KIND_PERMUTATIONS.length - 1 }),
  openingText: shortTextArbitrary,
  assistantText: shortTextArbitrary,
  followingUserText: shortTextArbitrary,
  serverType: fc.constantFrom('server_tool', 'web_search', 'remote_mcp'),
}).map(generated => {
  const resultKinds = RESULT_KIND_PERMUTATIONS[generated.resultPermutation]
  const calls = generated.callSpecs.map((spec, index) => ({
    ...spec,
    id: `call_${index}_${spec.suffix}`,
    name: `tool_${index}_${spec.suffix}`,
    resultKind: resultKinds[index],
    argumentsJson: index === generated.invalidIndex
      ? `{"unterminated":"${generated.invalidToken}`
      : JSON.stringify(spec.arguments),
  }))
  return { ...generated, calls }
})

function canonicalResultContent(call) {
  if (call.resultKind === 'image') {
    return [
      { type: 'text', text: call.imageText },
      {
        type: 'image_url',
        image_url: { url: `https://example.test/results/${call.id}.png` },
      },
    ]
  }
  return call.resultKind === 'error' ? call.errorText : call.resultText
}

function expectedWireResultContent(call) {
  if (call.resultKind !== 'image') return canonicalResultContent(call)
  return [
    { type: 'text', text: call.imageText },
    {
      type: 'image',
      source: {
        type: 'url',
        url: `https://example.test/results/${call.id}.png`,
      },
    },
  ]
}

function createToolDefinitions(calls) {
  return calls.map(call => defineTool({
    name: call.name,
    description: `Description: ${call.description}`,
    parameters: call.schema,
    execute: async () => 'not executed by this codec property',
  }))
}

function createCanonicalMessages(scenario) {
  return [
    { role: 'user', content: scenario.openingText },
    {
      role: 'assistant',
      content: scenario.assistantText,
      tool_calls: scenario.calls.map(call => ({
        id: call.id,
        type: 'function',
        function: {
          name: call.name,
          arguments: call.argumentsJson,
        },
      })),
    },
    ...scenario.calls.map(call => ({
      role: 'tool',
      tool_call_id: call.id,
      ...(call.includeResultName ? { name: call.name } : {}),
      content: canonicalResultContent(call),
      ...(call.resultKind === 'error' ? { isError: true } : {}),
    })),
    { role: 'user', content: scenario.followingUserText },
  ]
}

function parsedJsonSemantics(value) {
  return JSON.parse(JSON.stringify(value))
}

function assertSourceToolDefinitions(toolDefinitions, snapshots) {
  toolDefinitions.forEach((tool, index) => {
    assert.equal(tool.name, snapshots[index].name)
    assert.equal(tool.description, snapshots[index].description)
    assert.deepStrictEqual(parsedJsonSemantics(tool.parameters), snapshots[index].parameters)
    assert.strictEqual(tool.execute, snapshots[index].execute)
  })
}

// Feature: anthropic-messages-protocol, Property 9: Tool definitions, calls, and results preserve structure, pairing, and order
// **Validates: Requirements 4.1–4.11, 5.8–5.11**
test(`Property 9: tool definitions, calls, and results preserve structure, pairing, and order (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(scenarioArbitrary, scenario => {
      const toolDefinitions = createToolDefinitions(scenario.calls)
      const toolSnapshots = toolDefinitions.map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: parsedJsonSemantics(tool.parameters),
        execute: tool.execute,
      }))
      const localTools = toolDefinitions.map(createLocalFunctionTool)
      const localToolsSnapshot = structuredClone(localTools)
      const messages = createCanonicalMessages(scenario)
      const messagesSnapshot = structuredClone(messages)

      toolDefinitions.forEach((tool, index) => {
        assert.deepStrictEqual(
          localTools[index].inputSchema,
          parsedJsonSemantics(tool.parameters),
        )
        assert.notStrictEqual(localTools[index].inputSchema, tool.parameters)
      })

      const request = createModelRequestFromMessages({
        model: 'claude-property-tools',
        messages,
        tools: localTools,
        generation: { maxOutputTokens: 2048 },
        target: {
          protocol: PROTOCOL,
          protocolOptions: { version: '2026-10-21' },
        },
      })
      const requestSnapshot = structuredClone(request)
      const callEntries = request.input.filter(
        entry => entry.kind === MODEL_INPUT_KINDS.LOCAL_TOOL_CALL,
      )

      assert.equal(callEntries.length, scenario.calls.length)
      callEntries.forEach((entry, index) => {
        const expected = scenario.calls[index]
        assert.equal(entry.call.id, expected.id)
        assert.equal(entry.call.name, expected.name)
        assert.deepStrictEqual(JSON.parse(entry.call.argumentsJson), entry.call.arguments)
        if (index === scenario.invalidIndex) {
          assert.deepStrictEqual(entry.call.arguments, {})
          assert.equal(entry.call.argumentsJson, '{}')
          assert.equal(entry.call.executable, false)
          assert.equal(entry.call.errorCode, 'invalid_arguments')
        } else {
          assert.deepStrictEqual(
            entry.call.arguments,
            parsedJsonSemantics(expected.arguments),
          )
          assert.equal(entry.call.executable, true)
          assert.equal(Object.hasOwn(entry.call, 'errorCode'), false)
        }
      })

      const prepared = encodeAnthropicRequest({
        apiKey: 'property-test-key',
        request,
        target: request.target,
        runtime: 'node',
      })

      assert.equal(prepared.wireBody.tools.length, toolDefinitions.length)
      prepared.wireBody.tools.forEach((wireTool, index) => {
        assert.equal(wireTool.name, toolDefinitions[index].name)
        assert.equal(wireTool.description, toolDefinitions[index].description)
        assert.deepStrictEqual(
          wireTool.input_schema,
          parsedJsonSemantics(toolDefinitions[index].parameters),
        )
        assert.notStrictEqual(wireTool.input_schema, request.tools[index].inputSchema)
      })

      const assistantIndex = prepared.wireBody.messages.findIndex(message =>
        message.role === 'assistant'
        && message.content.some(block => block.type === 'tool_use')
      )
      assert.notEqual(assistantIndex, -1)
      const assistantTurn = prepared.wireBody.messages[assistantIndex]
      const toolUseBlocks = assistantTurn.content.filter(block => block.type === 'tool_use')
      assert.equal(toolUseBlocks.length, scenario.calls.length)
      toolUseBlocks.forEach((block, index) => {
        const expectedCall = scenario.calls[index]
        assert.equal(block.id, expectedCall.id)
        assert.equal(block.name, expectedCall.name)
        assert.deepStrictEqual(block.input, callEntries[index].call.arguments)
        assert.equal(Object.hasOwn(block, 'server_tool'), false)
        assert.notEqual(block.type, 'opaque')
      })

      const resultTurn = prepared.wireBody.messages[assistantIndex + 1]
      assert.equal(resultTurn.role, 'user')
      const resultBlocks = resultTurn.content.slice(0, scenario.calls.length)
      assert.equal(resultBlocks.every(block => block.type === 'tool_result'), true)
      assert.equal(
        resultTurn.content.slice(scenario.calls.length).some(block => block.type === 'tool_result'),
        false,
      )
      resultBlocks.forEach((block, index) => {
        const expectedCall = scenario.calls[index]
        assert.equal(block.tool_use_id, expectedCall.id)
        assert.deepStrictEqual(block.content, expectedWireResultContent(expectedCall))
        assert.equal(block.is_error === true, expectedCall.resultKind === 'error')
      })
      assert.deepStrictEqual(
        resultTurn.content[scenario.calls.length],
        { type: 'text', text: scenario.followingUserText },
      )

      const allWireBlocks = prepared.wireBody.messages.flatMap(message => message.content)
      assert.equal(
        allWireBlocks.some(block => ['opaque', 'server_tool', 'server_tool_use'].includes(block.type)),
        false,
      )

      const normalizedItems = callEntries.map(entry => ({
        kind: 'local_tool_call',
        call: entry.call,
      }))
      normalizedItems.push({
        kind: 'opaque',
        protocol: PROTOCOL,
        reference: 'provider-state:opaque-item',
        call: callEntries.find(entry => entry.call.executable).call,
      })

      for (const [terminationKind, legacyFinishReason] of TERMINATION_CASES) {
        const result = createModelTurnResult({
          items: normalizedItems,
          termination: { kind: terminationKind },
          model: 'claude-property-tools',
        })
        const executableCalls = getExecutableLocalToolCalls(result)
        const expectedExecutableCalls = terminationKind === 'local_tool_calls'
          ? callEntries.filter(entry => entry.call.executable).map(entry => entry.call)
          : []

        assert.deepStrictEqual(executableCalls, expectedExecutableCalls)
        assert.equal(toLegacyFinishReason(result.termination), legacyFinishReason)
        assert.equal(Object.hasOwn(result.items.at(-1), 'call'), false)
      }

      assert.throws(
        () => createNormalizedToolCall({
          id: `server_${scenario.calls[0].id}`,
          name: scenario.calls[0].name,
          type: scenario.serverType,
          arguments: scenario.calls[0].arguments,
        }),
        /cannot represent a non-local tool type/,
      )
      assert.throws(
        () => createModelTurnResult({
          items: [{ kind: 'server_tool_call', call: callEntries[0].call }],
          termination: { kind: 'local_tool_calls' },
          model: 'claude-property-tools',
        }),
        /kind must be one of/,
      )

      assertSourceToolDefinitions(toolDefinitions, toolSnapshots)
      assert.deepStrictEqual(localTools, localToolsSnapshot)
      assert.deepStrictEqual(messages, messagesSnapshot)
      assert.deepStrictEqual(request, requestSnapshot)

      prepared.wireBody.tools[0].input_schema.__wireMutation = true
      toolUseBlocks[0].input.__wireMutation = true
      assert.equal(Object.hasOwn(toolDefinitions[0].parameters, '__wireMutation'), false)
      assert.equal(Object.hasOwn(request.tools[0].inputSchema, '__wireMutation'), false)
      assert.equal(
        callEntries.some(entry => Object.hasOwn(entry.call.arguments, '__wireMutation')),
        false,
      )
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
