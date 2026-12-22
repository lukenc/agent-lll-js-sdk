import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

import {
  createLocalFunctionTool,
  createModelRequestFromMessages,
} from '../../model-io/model-request.js'
import { createProviderState } from '../../model-io/provider-state.js'
import {
  ANTHROPIC_MESSAGES_PROTOCOL,
  resolveProtocolAdapter,
} from '../index.js'
import { stableJsonStringify } from '../stable-json.js'
import {
  createMainProtocolTarget,
  deriveMcpSamplingProtocolTarget,
} from '../target.js'
import { encodeAnthropicRequest } from './request.js'

const PROPERTY_SEED = 706191985
const PROPERTY_RUNS = 200
const API_KEY = 'sk-ant-property-credential-sentinel'
const ENDPOINT_URL = 'https://property-endpoint.invalid/v1/messages'
const SAFE_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789_']
const FORBIDDEN_INTERNAL_FIELDS = new Set([
  'apiKey',
  'api_key',
  'headers',
  'wireBody',
  'messages',
  'choices',
  'finish_reason',
  'stop_reason',
  'usage',
  'response',
  'provider_content',
  'content_blocks',
  'max_tokens',
  'reasoning_effort',
  'stream_options',
  'input_schema',
  'function',
])

const safeTokenArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 1, maxLength: 14 })
  .map(characters => characters.join(''))
const shortTextArbitrary = fc.string({ maxLength: 48 })
const schemaTypeArbitrary = fc.constantFrom('string', 'number', 'integer', 'boolean')
const schemaEntriesArbitrary = fc.uniqueArray(
  fc.tuple(safeTokenArbitrary, schemaTypeArbitrary),
  {
    maxLength: 5,
    selector: ([name]) => name,
  },
)
const toolArbitrary = fc.record({
  suffix: safeTokenArbitrary,
  description: shortTextArbitrary,
  schemaEntries: schemaEntriesArbitrary,
  additionalProperties: fc.boolean(),
}).map(({ suffix, description, schemaEntries, additionalProperties }) => {
  const properties = Object.fromEntries(
    schemaEntries.map(([name, type]) => [`field_${name}`, { type }]),
  )
  return {
    name: `tool_${suffix}`,
    description,
    parameters: {
      type: 'object',
      properties,
      required: Object.keys(properties),
      additionalProperties,
    },
  }
})
const toolsArbitrary = fc.uniqueArray(toolArbitrary, {
  maxLength: 3,
  selector: tool => tool.name,
})
const thinkingArbitrary = fc.option(
  fc.oneof(
    fc.constant({ type: 'adaptive' }),
    fc.constant({ type: 'adaptive', display: 'summarized' }),
    fc.constant({ type: 'between_tools' }),
    fc.constant({ type: 'disabled' }),
  ),
  { nil: undefined },
)
const protocolOptionsArbitrary = fc.record({
  versionSuffix: safeTokenArbitrary,
  beta: fc.uniqueArray(safeTokenArbitrary, { maxLength: 3 }),
  thinking: thinkingArbitrary,
}).map(({ versionSuffix, beta, thinking }) => ({
  version: `2026-10-21-${versionSuffix}`,
  ...(beta.length > 0 ? { beta: beta.map(value => `beta-${value}`) } : {}),
  ...(thinking === undefined ? {} : { thinking }),
}))
const generationArbitrary = fc.record({
  maxOutputTokens: fc.option(fc.integer({ min: 1, max: 16_384 }), { nil: undefined }),
  temperature: fc.double({ min: 0, max: 2, noNaN: true, noDefaultInfinity: true }),
  reasoningEffort: fc.option(fc.constantFrom('low', 'medium', 'high'), { nil: undefined }),
  stopSequences: fc.array(shortTextArbitrary, { maxLength: 3 }),
  toolChoice: fc.constantFrom('auto', 'required', 'none'),
}).map(generation => ({
  ...(generation.maxOutputTokens === undefined
    ? {}
    : { maxOutputTokens: generation.maxOutputTokens }),
  temperature: generation.temperature,
  ...(generation.reasoningEffort === undefined
    ? {}
    : { reasoningEffort: generation.reasoningEffort }),
  stopSequences: generation.stopSequences,
  toolChoice: generation.toolChoice,
}))
const propertyCaseArbitrary = fc.record({
  modelSuffix: safeTokenArbitrary,
  leadingSystem: fc.option(shortTextArbitrary, { nil: undefined }),
  leadingDeveloper: fc.option(shortTextArbitrary, { nil: undefined }),
  openingUser: shortTextArbitrary,
  assistantText: shortTextArbitrary,
  trailingUser: shortTextArbitrary,
  midSystem: fc.option(shortTextArbitrary, { nil: undefined }),
  tools: toolsArbitrary,
  includeReplay: fc.boolean(),
  replayText: shortTextArbitrary,
  replayOpaque: fc.array(
    fc.oneof(shortTextArbitrary, fc.integer(), fc.boolean(), fc.constant(null)),
    { maxLength: 6 },
  ),
  protocolOptions: protocolOptionsArbitrary,
  generation: generationArbitrary,
  stream: fc.boolean(),
  runtime: fc.constantFrom(
    'node',
    'browser',
    { kind: 'browser', origin: false },
    { kind: 'browser', origin: true },
  ),
  invalidKind: fc.constantFrom('assistant-image', 'unsupported-image-url'),
})

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value)) deepFreeze(child, seen)
  return Object.freeze(value)
}

function valueForSchemaType(type, index) {
  if (type === 'number') return index + 0.5
  if (type === 'integer') return index
  if (type === 'boolean') return index % 2 === 0
  return `value_${index}`
}

function argumentsForTool(tool) {
  return Object.fromEntries(
    Object.entries(tool.parameters.properties).map(([name, schema], index) => [
      name,
      valueForSchemaType(schema.type, index),
    ]),
  )
}

function buildCanonicalHistory(generated) {
  const messages = []
  if (generated.leadingSystem !== undefined) {
    messages.push({ role: 'system', content: generated.leadingSystem })
  }
  if (generated.leadingDeveloper !== undefined) {
    messages.push({ role: 'developer', content: generated.leadingDeveloper })
  }
  messages.push({
    role: 'user',
    content: [{ type: 'text', text: generated.openingUser }],
  })

  if (generated.tools.length > 0) {
    const calls = generated.tools.map((tool, index) => ({
      id: `call_${index}_${tool.name}`,
      type: 'function',
      function: {
        name: tool.name,
        arguments: stableJsonStringify(argumentsForTool(tool)),
      },
    }))
    messages.push({
      role: 'assistant',
      content: generated.assistantText,
      tool_calls: calls,
    })
    for (let index = 0; index < calls.length; index++) {
      messages.push({
        role: 'tool',
        tool_call_id: calls[index].id,
        name: calls[index].function.name,
        content: [{ type: 'text', text: `result_${index}` }],
        isError: index % 2 === 1,
      })
    }
  } else {
    messages.push({ role: 'assistant', content: generated.assistantText })
  }

  if (generated.midSystem !== undefined) {
    messages.push({ role: 'system', content: generated.midSystem })
  }

  if (generated.includeReplay) {
    const replayBlocks = [{ type: 'text', text: generated.replayText }]
    const providerState = createProviderState({
      protocol: ANTHROPIC_MESSAGES_PROTOCOL,
      replay: {
        text: generated.replayText,
        opaque: { values: generated.replayOpaque },
      },
    })
    messages.push({ role: 'user', content: 'request replay' })
    messages.push({
      role: 'assistant',
      content: 'compatibility text',
      provider_state: providerState,
      provider_content: {
        protocol: ANTHROPIC_MESSAGES_PROTOCOL,
        blocks: replayBlocks,
        prefix_digest: 'compatibility-only-digest',
      },
    })
  }

  messages.push({ role: 'user', content: generated.trailingUser })
  return messages
}

function withInvalidContent(messages, invalidKind) {
  const invalid = structuredClone(messages)
  if (invalidKind === 'assistant-image') {
    invalid.push({
      role: 'assistant',
      content: [{
        type: 'image_url',
        image_url: { url: 'https://unsupported-role.invalid/image.png' },
      }],
    })
  } else {
    invalid.push({
      role: 'user',
      content: [{
        type: 'image_url',
        image_url: { url: 'ftp://unsupported-source.invalid/image.png' },
      }],
    })
  }
  return invalid
}

function buildMcpModelRequest({ messages, tools, options }) {
  const adapter = resolveProtocolAdapter(ANTHROPIC_MESSAGES_PROTOCOL)
  const mainTarget = createMainProtocolTarget({
    protocol: ANTHROPIC_MESSAGES_PROTOCOL,
    protocolOptions: options.protocolOptions,
  }, adapter)
  const target = deriveMcpSamplingProtocolTarget(mainTarget, {}, adapter)
  const localTools = tools.map(tool => createLocalFunctionTool(tool))

  return createModelRequestFromMessages({
    messages,
    model: options.model,
    tools: localTools,
    generation: options.generation,
    target,
    resolveAdapter: resolveProtocolAdapter,
  })
}

function encode(request, { stream, runtime }) {
  return encodeAnthropicRequest({
    apiKey: API_KEY,
    request,
    target: request.target,
    stream,
    runtime,
    projectProviderReplay({ providerState }) {
      const text = providerState.replay.text
      providerState.replay.opaque.values.push('mutated-adapter-copy')
      return [{ type: 'text', text }]
    },
  })
}

function assertNoSensitiveValue(value, label) {
  const serialized = stableJsonStringify(value)
  assert.equal(serialized.includes(API_KEY), false, `${label} contains the API key`)
  assert.equal(serialized.includes(ENDPOINT_URL), false, `${label} contains the endpoint URL`)
}

function assertProtocolNeutralRequest(request) {
  assert.deepStrictEqual(
    Object.keys(request),
    ['model', 'instructions', 'input', 'tools', 'generation', 'target'],
  )
  assert.equal(Object.hasOwn(request, 'url'), false)
  assertNoSensitiveValue(request, 'ModelRequest')

  const visit = (value, path) => {
    if (value === null || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      assert.equal(
        FORBIDDEN_INTERNAL_FIELDS.has(key),
        false,
        `${path} contains supplier field ${JSON.stringify(key)}`,
      )
      visit(child, `${path}.${key}`)
    }
  }
  visit(request, 'ModelRequest')

  for (const tool of request.tools) {
    assert.deepStrictEqual(Object.keys(tool), ['name', 'description', 'inputSchema'])
  }
  for (const entry of request.input) {
    if (entry.kind === 'provider_replay') {
      assertNoSensitiveValue(entry.state, 'ProviderState')
    }
  }
}

function assertAnthropicBodyIsCredentialFree(prepared, protocolOptions) {
  assertNoSensitiveValue(prepared.wireBody, 'Anthropic wire body')
  assertNoSensitiveValue(prepared.requestContext, 'Anthropic request context')
  assert.equal(prepared.headers['x-api-key'], API_KEY)
  assert.equal(Object.hasOwn(prepared.headers, 'Authorization'), false)

  for (const field of ['effort', 'reasoning_effort', 'stream_options']) {
    assert.equal(Object.hasOwn(prepared.wireBody, field), false, field)
  }
  if (protocolOptions.thinking === undefined) {
    assert.equal(Object.hasOwn(prepared.wireBody, 'thinking'), false)
  } else {
    assert.deepStrictEqual(prepared.wireBody.thinking, protocolOptions.thinking)
  }
  for (const tool of prepared.wireBody.tools ?? []) {
    assert.equal(Object.hasOwn(tool, 'function'), false)
    assert.equal(Object.hasOwn(tool, 'parameters'), false)
    assert.equal(Object.hasOwn(tool, 'input_schema'), true)
  }
}

function captureThrown(operation) {
  try {
    operation()
  } catch (error) {
    return error
  }
  assert.fail('expected operation to throw')
}

function errorSnapshot(error) {
  return {
    name: error.name,
    message: error.message,
    code: error.code,
    role: error.role,
    contentType: error.contentType,
    messageIndex: error.messageIndex,
    toolCallId: error.toolCallId,
  }
}

// Feature: anthropic-messages-protocol, Property 7: Internal request construction and encoding are deterministic, credential-free, and input-immutable
// **Validates: Requirements 2.14, 2.16, 2.17, 19.5, 19.6, 19.7, 19.8**
test(`Property 7: internal request construction and encoding are deterministic, credential-free, and input-immutable (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(propertyCaseArbitrary, generated => {
      const canonicalHistory = buildCanonicalHistory(generated)
      const invalidHistory = withInvalidContent(canonicalHistory, generated.invalidKind)
      const tools = structuredClone(generated.tools)
      const requestOptions = {
        model: `claude-property-${generated.modelSuffix}`,
        generation: structuredClone(generated.generation),
        protocolOptions: structuredClone(generated.protocolOptions),
      }
      const transportOptions = {
        apiKey: API_KEY,
        url: ENDPOINT_URL,
        stream: generated.stream,
        runtime: structuredClone(generated.runtime),
      }
      const callerInputs = {
        canonicalHistory,
        invalidHistory,
        tools,
        requestOptions,
        transportOptions,
      }
      const callerSnapshot = structuredClone(callerInputs)
      deepFreeze(callerInputs)

      const firstRequest = buildMcpModelRequest({
        messages: canonicalHistory,
        tools,
        options: requestOptions,
      })
      const repeatedRequest = buildMcpModelRequest({
        messages: canonicalHistory,
        tools,
        options: requestOptions,
      })
      assert.deepStrictEqual(repeatedRequest, firstRequest)
      assert.equal(JSON.stringify(repeatedRequest), JSON.stringify(firstRequest))
      assert.equal(stableJsonStringify(repeatedRequest), stableJsonStringify(firstRequest))
      assertProtocolNeutralRequest(firstRequest)
      assertProtocolNeutralRequest(repeatedRequest)

      const requestSnapshot = structuredClone(firstRequest)
      deepFreeze(firstRequest)
      const firstEncoding = encode(firstRequest, transportOptions)
      const repeatedEncoding = encode(firstRequest, transportOptions)
      const equivalentEncoding = encode(repeatedRequest, transportOptions)
      assert.deepStrictEqual(repeatedEncoding, firstEncoding)
      assert.deepStrictEqual(equivalentEncoding, firstEncoding)
      assert.equal(
        JSON.stringify(repeatedEncoding.wireBody),
        JSON.stringify(firstEncoding.wireBody),
      )
      assert.equal(
        stableJsonStringify(equivalentEncoding),
        stableJsonStringify(firstEncoding),
      )
      assertAnthropicBodyIsCredentialFree(firstEncoding, requestOptions.protocolOptions)
      assert.deepStrictEqual(firstRequest, requestSnapshot)

      const invalidRequest = buildMcpModelRequest({
        messages: invalidHistory,
        tools,
        options: requestOptions,
      })
      const invalidRequestSnapshot = structuredClone(invalidRequest)
      assertProtocolNeutralRequest(invalidRequest)
      deepFreeze(invalidRequest)
      const firstError = captureThrown(() => encode(invalidRequest, transportOptions))
      const repeatedError = captureThrown(() => encode(invalidRequest, transportOptions))
      assert.deepStrictEqual(errorSnapshot(repeatedError), errorSnapshot(firstError))
      assert.deepStrictEqual(invalidRequest, invalidRequestSnapshot)

      assert.deepStrictEqual(callerInputs, callerSnapshot)
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
