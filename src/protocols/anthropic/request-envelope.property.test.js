import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

import {
  createLocalFunctionTool,
  createLocalToolCallInput,
  createLocalToolResultInput,
  createMessageInput,
  createModelInstruction,
  createModelRequest,
} from '../../model-io/model-request.js'
import {
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  normalizeAnthropicProtocolOptions,
} from './config.js'
import { encodeAnthropicRequest } from './request.js'

const PROPERTY_SEED = 704202617
const PROPERTY_RUNS = 250
const PROTOCOL = 'anthropic-messages'
const TOP_LEVEL_BODY_FIELDS = new Set([
  'model',
  'max_tokens',
  'messages',
  'system',
  'tools',
  'stream',
  'output_config',
  'thinking',
])
const FORBIDDEN_WIRE_FIELDS = new Set([
  'Authorization',
  'apiKey',
  'api_key',
  'choices',
  'detail',
  'function',
  'function_call',
  'generation',
  'image_url',
  'instructions',
  'protocolOptions',
  'providerState',
  'provider_state',
  'reasoning_effort',
  'stream_options',
  'target',
  'temperature',
  'tool_calls',
  'top_k',
  'top_p',
])
const IDENTIFIER_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789']
const TEXT_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ .,!?']

const identifierArbitrary = fc
  .array(fc.constantFrom(...IDENTIFIER_CHARACTERS), { minLength: 1, maxLength: 16 })
  .map(characters => characters.join(''))
const textArbitrary = fc
  .array(fc.constantFrom(...TEXT_CHARACTERS), { maxLength: 48 })
  .map(characters => characters.join(''))
const betaArbitrary = fc.option(
  fc.uniqueArray(
    identifierArbitrary.map(identifier => `beta-${identifier}`),
    { minLength: 1, maxLength: 4 },
  ),
  { nil: undefined },
)
const versionArbitrary = fc.option(
  fc.constantFrom('2026-10-21', '2027-01-15', 'custom-version'),
  { nil: undefined },
)
const outputCapArbitrary = fc.oneof(
  fc.constant({ explicit: undefined, effective: DEFAULT_ANTHROPIC_MAX_TOKENS }),
  fc.integer({ min: 1025, max: 16384 }).map(explicit => ({
    explicit,
    effective: explicit,
  })),
)
const runtimeArbitrary = fc.constantFrom(
  { runtime: 'node', hasBrowserOrigin: false },
  { runtime: { kind: 'node' }, hasBrowserOrigin: false },
  { runtime: 'browser', hasBrowserOrigin: true },
  { runtime: { kind: 'browser', origin: true }, hasBrowserOrigin: true },
  { runtime: { kind: 'browser', origin: false }, hasBrowserOrigin: false },
  { runtime: { browserRequestHasOrigin: true }, hasBrowserOrigin: true },
  { runtime: { browserRequestHasOrigin: false }, hasBrowserOrigin: false },
)

function thinkingArbitrary(maxTokens) {
  return fc.oneof(
    fc.constant(undefined),
    fc.constant({ type: 'adaptive' }),
    fc.constant({ type: 'adaptive', display: 'summarized' }),
    fc.integer({ min: 1024, max: maxTokens - 1 }).map(budget => ({
      type: 'enabled',
      budget_tokens: budget,
    })),
    fc.integer({ min: 1024, max: maxTokens - 1 }).map(budget => ({
      type: 'enabled',
      budget_tokens: budget,
      display: 'omitted',
    })),
    fc.constant({ type: 'between_tools' }),
    fc.constant({ type: 'disabled' }),
  )
}

const envelopeCaseArbitrary = outputCapArbitrary.chain(outputCap => fc.record({
  outputCap: fc.constant(outputCap),
  caseId: fc.nat({ max: 1_000_000_000 }),
  modelSuffix: identifierArbitrary,
  toolSuffix: identifierArbitrary,
  callSuffix: identifierArbitrary,
  imageSuffix: identifierArbitrary,
  userText: textArbitrary,
  assistantText: textArbitrary,
  toolResult: textArbitrary,
  toolDescription: textArbitrary,
  instructionTexts: fc.array(textArbitrary, { maxLength: 3 }),
  argumentLimit: fc.integer({ min: 0, max: 1000 }),
  resultIsError: fc.boolean(),
  temperature: fc.integer({ min: 0, max: 200 }).map(value => value / 100),
  topP: fc.integer({ min: 0, max: 100 }).map(value => value / 100),
  topK: fc.integer({ min: 1, max: 500 }),
  reasoningEffort: fc.option(
    fc.constantFrom('low', 'medium', 'high', 'custom-effort'),
    { nil: undefined },
  ),
  thinking: thinkingArbitrary(outputCap.effective),
  version: versionArbitrary,
  beta: betaArbitrary,
  stream: fc.boolean(),
  runtimeCase: runtimeArbitrary,
}))

function sortedKeys(value) {
  return Object.keys(value).sort()
}

function assertExactKeys(value, keys, label) {
  assert.deepEqual(sortedKeys(value), [...keys].sort(), label)
}

function assertAnthropicBlock(block) {
  assert.equal(block !== null && typeof block === 'object' && !Array.isArray(block), true)
  switch (block.type) {
    case 'text':
      assertExactKeys(block, ['type', 'text'], 'text block fields')
      assert.equal(typeof block.text, 'string')
      break
    case 'image':
      assertExactKeys(block, ['type', 'source'], 'image block fields')
      assert.equal(Object.hasOwn(block, 'detail'), false)
      if (block.source.type === 'url') {
        assertExactKeys(block.source, ['type', 'url'], 'URL image source fields')
      } else {
        assert.equal(block.source.type, 'base64')
        assertExactKeys(block.source, ['type', 'media_type', 'data'], 'base64 image source fields')
      }
      break
    case 'tool_use':
      assertExactKeys(block, ['type', 'id', 'name', 'input'], 'tool_use block fields')
      assert.equal(block.input !== null && typeof block.input === 'object' && !Array.isArray(block.input), true)
      break
    case 'tool_result': {
      const allowed = block.is_error === true
        ? ['type', 'tool_use_id', 'content', 'is_error']
        : ['type', 'tool_use_id', 'content']
      assertExactKeys(block, allowed, 'tool_result block fields')
      if (Array.isArray(block.content)) {
        for (const nestedBlock of block.content) assertAnthropicBlock(nestedBlock)
      } else {
        assert.equal(typeof block.content, 'string')
      }
      break
    }
    default:
      assert.fail(`unexpected Anthropic block type ${JSON.stringify(block.type)}`)
  }
}

function assertNoForbiddenWireFields(value, path = 'wireBody') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbiddenWireFields(item, `${path}[${index}]`))
    return
  }
  if (value === null || typeof value !== 'object') return

  for (const [key, child] of Object.entries(value)) {
    assert.equal(FORBIDDEN_WIRE_FIELDS.has(key), false, `${path}.${key} must be omitted`)
    assertNoForbiddenWireFields(child, `${path}.${key}`)
  }
}

function collectKeyPaths(value, selectedKey, path = 'wireBody', paths = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectKeyPaths(item, selectedKey, `${path}[${index}]`, paths))
    return paths
  }
  if (value === null || typeof value !== 'object') return paths

  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`
    if (key === selectedKey) paths.push(childPath)
    collectKeyPaths(child, selectedKey, childPath, paths)
  }
  return paths
}

function buildPropertyInput(generated) {
  const apiKey = `__credential_${generated.caseId}__`
  const internalMarker = `__internal_state_${generated.caseId}__`
  const protocolOptions = normalizeAnthropicProtocolOptions({
    maxTokens: generated.outputCap.effective,
    protocolOptions: {
      ...(generated.version === undefined ? {} : { version: generated.version }),
      ...(generated.beta === undefined ? {} : { beta: generated.beta }),
      ...(generated.thinking === undefined ? {} : { thinking: generated.thinking }),
      // These accepted opaque options prove that adapter-internal and
      // OpenAI-only state is not spread into the Anthropic envelope.
      diagnosticProbe: internalMarker,
      temperature: generated.temperature,
      top_p: generated.topP,
      top_k: generated.topK,
      stream_options: { include_usage: true },
      reasoning_effort: `openai-only-${generated.caseId}`,
    },
  })
  const toolName = `tool_${generated.toolSuffix}`
  const callId = `call_${generated.callSuffix}`
  const instructions = generated.instructionTexts.map((content, index) => createModelInstruction({
    role: index % 2 === 0 ? 'system' : 'developer',
    content,
  }))
  const request = createModelRequest({
    model: `claude-property-${generated.modelSuffix}`,
    instructions,
    input: [
      createMessageInput({
        role: 'user',
        content: [
          { kind: 'text', text: generated.userText },
          {
            kind: 'image',
            url: `https://images.example.test/${generated.imageSuffix}.png`,
          },
        ],
      }),
      createMessageInput({ role: 'assistant', content: generated.assistantText }),
      createLocalToolCallInput({
        id: callId,
        name: toolName,
        arguments: {
          query: generated.userText,
          limit: generated.argumentLimit,
        },
      }),
      createLocalToolResultInput({
        callId,
        name: toolName,
        content: generated.toolResult,
        isError: generated.resultIsError,
      }),
    ],
    tools: [createLocalFunctionTool({
      name: toolName,
      description: generated.toolDescription,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'integer' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    })],
    generation: {
      ...(generated.outputCap.explicit === undefined
        ? {}
        : { maxOutputTokens: generated.outputCap.explicit }),
      temperature: generated.temperature,
      stopSequences: ['STOP'],
      toolChoice: 'required',
      ...(generated.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: generated.reasoningEffort }),
    },
    target: {
      protocol: PROTOCOL,
      protocolOptions,
    },
  })
  return { apiKey, internalMarker, protocolOptions, request }
}

// Feature: anthropic-messages-protocol, Property 4: Anthropic request envelope contains only valid protocol fields
// **Validates: Requirements 2.1–2.17**
test(`Property 4: Anthropic request envelope contains only valid protocol fields (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(envelopeCaseArbitrary, generated => {
      const { apiKey, internalMarker, protocolOptions, request } = buildPropertyInput(generated)
      const prepared = encodeAnthropicRequest({
        apiKey,
        request,
        target: request.target,
        stream: generated.stream,
        runtime: generated.runtimeCase.runtime,
      })

      assertExactKeys(
        prepared,
        ['method', 'headers', 'wireBody', 'requestContext'],
        'prepared request fields',
      )
      assert.equal(prepared.method, 'POST')

      const expectedHeaders = {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': protocolOptions.version,
        ...(protocolOptions.beta === undefined
          ? {}
          : { 'anthropic-beta': protocolOptions.beta.join(',') }),
        ...(generated.runtimeCase.hasBrowserOrigin
          ? { 'anthropic-dangerous-direct-browser-access': 'true' }
          : {}),
      }
      assert.deepEqual(prepared.headers, expectedHeaders)
      assert.equal(Object.hasOwn(prepared.headers, 'Authorization'), false)

      const body = prepared.wireBody
      for (const key of Object.keys(body)) {
        assert.equal(TOP_LEVEL_BODY_FIELDS.has(key), true, `unexpected body field ${key}`)
      }
      assert.equal(body.model, request.model)
      assert.equal(Number.isSafeInteger(body.max_tokens), true)
      assert.equal(body.max_tokens > 0, true)
      assert.equal(body.max_tokens, generated.outputCap.effective)
      assert.equal(Array.isArray(body.messages), true)
      assert.equal(Array.isArray(body.tools), true)
      assert.equal(body.tools.length, request.tools.length)
      for (const tool of body.tools) {
        assertExactKeys(tool, ['name', 'description', 'input_schema'], 'Anthropic tool fields')
      }
      for (const message of body.messages) {
        assertExactKeys(message, ['role', 'content'], 'Anthropic message fields')
        assert.equal(['user', 'assistant'].includes(message.role), true)
        assert.equal(Array.isArray(message.content), true)
        for (const block of message.content) assertAnthropicBlock(block)
      }
      if (body.system !== undefined) {
        assert.equal(generated.instructionTexts.length > 0, true)
        for (const block of body.system) assertAnthropicBlock(block)
      } else {
        assert.equal(generated.instructionTexts.length, 0)
      }

      if (generated.stream) assert.equal(body.stream, true)
      else assert.equal(Object.hasOwn(body, 'stream'), false)

      if (generated.reasoningEffort === undefined) {
        assert.equal(Object.hasOwn(body, 'output_config'), false)
        assert.deepEqual(collectKeyPaths(body, 'effort'), [])
      } else {
        assert.deepEqual(body.output_config, { effort: generated.reasoningEffort })
        assert.deepEqual(collectKeyPaths(body, 'effort'), ['wireBody.output_config.effort'])
      }

      if (protocolOptions.thinking === undefined) {
        assert.equal(Object.hasOwn(body, 'thinking'), false)
      } else {
        assert.deepEqual(body.thinking, protocolOptions.thinking)
      }

      assertNoForbiddenWireFields(body)
      assert.equal(JSON.stringify(body).includes(apiKey), false)
      assert.equal(JSON.stringify(body).includes(internalMarker), false)
      assert.deepEqual(prepared.requestContext, {
        protocol: PROTOCOL,
        model: request.model,
      })
      assert.equal(Object.isFrozen(prepared.requestContext), true)
      assert.equal(JSON.stringify(prepared.requestContext).includes(apiKey), false)
      assert.equal(JSON.stringify(prepared).includes(internalMarker), false)
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
