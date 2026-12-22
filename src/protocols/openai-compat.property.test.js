import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

import { GOLDEN_API_KEY, GOLDEN_HEADERS } from '../__fixtures__/openai-chat-golden.js'
import { toWireMessages } from '../content/projection.js'
import { fillReasoningEcho } from '../reasoning.js'
import {
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  resolveProtocolAdapter,
} from './index.js'

const PROPERTY_SEED = 504141621
const PROPERTY_RUNS = 200

const SAFE_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789_']
const BODY_FIELDS = Object.freeze([
  'model',
  'messages',
  'tools',
  'tool_choice',
  'temperature',
  'max_tokens',
  'reasoning_effort',
  'stream_options',
])

const safeTokenArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 1, maxLength: 16 })
  .map(characters => characters.join(''))

const shortTextArbitrary = fc.string({ maxLength: 48 })

const jsonObjectArbitrary = fc.dictionary(
  safeTokenArbitrary,
  fc.oneof(
    shortTextArbitrary,
    fc.integer({ min: -1000, max: 1000 }),
    fc.boolean(),
    fc.constant(null),
  ),
  { maxKeys: 4 },
)

const imagePartArbitrary = fc.record({
  token: safeTokenArbitrary,
  source: fc.constantFrom('https', 'data'),
  detail: fc.option(fc.constantFrom('low', 'high', 'auto'), { nil: undefined }),
}).map(({ token, source, detail }) => ({
  type: 'image_url',
  image_url: {
    url: source === 'data'
      ? `data:image/png;base64,${token}`
      : `https://example.test/${token}.png`,
    ...(detail === undefined ? {} : { detail }),
  },
}))

const multimodalContentArbitrary = fc.record({
  text: shortTextArbitrary,
  image: imagePartArbitrary,
  imageFirst: fc.boolean(),
}).map(({ text, image, imageFirst }) => {
  const textPart = { type: 'text', text }
  return imageFirst ? [image, textPart] : [textPart, image]
})

const userContentArbitrary = fc.oneof(
  { weight: 3, arbitrary: shortTextArbitrary },
  { weight: 1, arbitrary: multimodalContentArbitrary },
)

const toolResultContentArbitrary = fc.oneof(
  { weight: 3, arbitrary: shortTextArbitrary },
  { weight: 1, arbitrary: multimodalContentArbitrary },
)

const toolCallArbitrary = fc.record({
  nameSuffix: safeTokenArbitrary,
  description: shortTextArbitrary,
  arguments: jsonObjectArbitrary,
  result: toolResultContentArbitrary,
  includeResultName: fc.boolean(),
})

const toolRoundArbitrary = fc.record({
  calls: fc.array(toolCallArbitrary, { minLength: 1, maxLength: 3 }),
  assistantText: fc.option(shortTextArbitrary, { nil: null }),
  reasoningMode: fc.constantFrom(
    'none',
    'reasoning_content',
    'reasoning',
    'both',
  ),
  reasoningText: shortTextArbitrary,
})

const streamOptionsArbitrary = fc.constantFrom(
  undefined,
  'empty',
  'usage-true',
  'usage-false',
  'usage-null',
  'reasoning-only',
  'reasoning-then-usage',
  'usage-then-reasoning',
)

const requestCaseArbitrary = fc.record({
  modelSuffix: safeTokenArbitrary,
  leadingSystem: fc.option(shortTextArbitrary, { nil: undefined }),
  openingUser: userContentArbitrary,
  rounds: fc.array(toolRoundArbitrary, { maxLength: 2 }),
  closingUser: fc.option(userContentArbitrary, { nil: undefined }),
  toolChoice: fc.option(fc.constantFrom('auto', 'required', 'none'), { nil: undefined }),
  temperature: fc.option(
    fc.double({ min: 0, max: 2, noNaN: true, noDefaultInfinity: true }),
    { nil: undefined },
  ),
  maxTokens: fc.option(fc.integer({ min: 1, max: 8192 }), { nil: undefined }),
  reasoningEffort: fc.option(fc.constantFrom('low', 'medium', 'high'), { nil: undefined }),
  streamOptionsMode: streamOptionsArbitrary,
  stream: fc.boolean(),
  fieldOrder: fc.uniqueArray(fc.constantFrom(...BODY_FIELDS), {
    minLength: BODY_FIELDS.length,
    maxLength: BODY_FIELDS.length,
  }),
}).map(buildRequestCase)

function reasoningFields(mode, text) {
  if (mode === 'reasoning_content') return { reasoning_content: text }
  if (mode === 'reasoning') return { reasoning: text }
  if (mode === 'both') return { reasoning_content: text, reasoning: text }
  return {}
}

function streamOptions(mode) {
  switch (mode) {
    case 'empty': return {}
    case 'usage-true': return { include_usage: true }
    case 'usage-false': return { include_usage: false }
    case 'usage-null': return { include_usage: null }
    case 'reasoning-only': return { include_reasoning: true }
    case 'reasoning-then-usage': return { include_reasoning: true, include_usage: false }
    case 'usage-then-reasoning': return { include_usage: false, include_reasoning: true }
    default: return undefined
  }
}

function buildRequestCase(generated) {
  const messages = []
  const tools = []

  if (generated.leadingSystem !== undefined) {
    messages.push({ role: 'system', content: generated.leadingSystem })
  }
  messages.push({ role: 'user', content: generated.openingUser })

  generated.rounds.forEach((round, roundIndex) => {
    const calls = round.calls.map((call, callIndex) => {
      const name = `tool_${roundIndex}_${callIndex}_${call.nameSuffix}`
      const id = `call_${roundIndex}_${callIndex}_${call.nameSuffix}`
      tools.push({
        type: 'function',
        function: {
          name,
          description: call.description,
          parameters: {
            type: 'object',
            properties: {
              value: { type: 'string' },
            },
            additionalProperties: true,
          },
        },
      })
      return {
        call,
        id,
        name,
        wire: {
          id,
          type: 'function',
          function: {
            name,
            arguments: JSON.stringify(call.arguments),
          },
        },
      }
    })

    messages.push({
      role: 'assistant',
      content: round.assistantText,
      ...reasoningFields(round.reasoningMode, round.reasoningText),
      tool_calls: calls.map(call => call.wire),
    })

    for (const { call, id, name } of calls) {
      messages.push({
        role: 'tool',
        tool_call_id: id,
        ...(call.includeResultName ? { name } : {}),
        content: call.result,
      })
    }
  })

  if (generated.closingUser !== undefined) {
    messages.push({ role: 'user', content: generated.closingUser })
  }

  const values = {
    model: `gpt-property-${generated.modelSuffix}`,
    messages,
    ...(tools.length === 0 ? {} : { tools }),
    ...(generated.toolChoice === undefined ? {} : { tool_choice: generated.toolChoice }),
    ...(generated.temperature === undefined ? {} : { temperature: generated.temperature }),
    ...(generated.maxTokens === undefined ? {} : { max_tokens: generated.maxTokens }),
    ...(generated.reasoningEffort === undefined
      ? {}
      : { reasoning_effort: generated.reasoningEffort }),
    ...(streamOptions(generated.streamOptionsMode) === undefined
      ? {}
      : { stream_options: streamOptions(generated.streamOptionsMode) }),
  }

  const body = {}
  for (const field of generated.fieldOrder) {
    if (Object.hasOwn(values, field)) body[field] = values[field]
  }
  return { body, stream: generated.stream }
}

/**
 * Frozen copy of the pre-adapter OpenAI envelope algorithm. The body spread,
 * projection order, and conditional stream-option insertion intentionally
 * mirror the golden-compatible path rather than calling adapter code.
 */
function encodeWithLegacyFixture({ apiKey, body, stream }) {
  const projectedMessages = fillReasoningEcho(toWireMessages(body.messages))
  const source = projectedMessages === body.messages
    ? body
    : { ...body, messages: projectedMessages }

  let wireBody
  if (stream) {
    const options = { ...(source.stream_options || {}) }
    if (options.include_usage == null) options.include_usage = true
    wireBody = { ...source, stream: true, stream_options: options }
  } else {
    wireBody = { ...source, stream: false }
  }

  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    wireBody,
    requestContext: null,
  }
}

function encodeWithSelectedProtocol(protocol, body, stream) {
  return resolveProtocolAdapter(protocol).prepareRequest({
    apiKey: GOLDEN_API_KEY,
    body,
    stream,
  })
}

function assertProviderStateFree(body) {
  assert.equal(Object.hasOwn(body, 'provider_state'), false)
  assert.equal(Object.hasOwn(body, 'provider_content'), false)
  for (const message of body.messages) {
    assert.equal(Object.hasOwn(message, 'provider_state'), false)
    assert.equal(Object.hasOwn(message, 'provider_content'), false)
  }
}

// Feature: anthropic-messages-protocol, Property 5: OpenAI default encoding is legacy-equivalent
// **Validates: Requirements 2.18, 3.7, 14.1, 14.6, 14.8, 21.5, 21.6**
test(`Property 5: OpenAI default encoding is legacy-equivalent (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(requestCaseArbitrary, ({ body, stream }) => {
      const snapshot = structuredClone(body)
      assertProviderStateFree(body)

      const defaultEncoding = encodeWithSelectedProtocol(undefined, body, stream)
      const explicitEncoding = encodeWithSelectedProtocol(
        OPENAI_CHAT_COMPLETIONS_PROTOCOL,
        body,
        stream,
      )
      const legacyEncoding = encodeWithLegacyFixture({
        apiKey: GOLDEN_API_KEY,
        body,
        stream,
      })

      const defaultBytes = JSON.stringify(defaultEncoding.wireBody)
      const explicitBytes = JSON.stringify(explicitEncoding.wireBody)
      const legacyBytes = JSON.stringify(legacyEncoding.wireBody)

      assert.equal(defaultBytes, explicitBytes)
      assert.equal(defaultBytes, legacyBytes)
      assert.equal(JSON.stringify(defaultEncoding.headers), JSON.stringify(GOLDEN_HEADERS))
      assert.equal(JSON.stringify(explicitEncoding.headers), JSON.stringify(GOLDEN_HEADERS))
      assert.equal(JSON.stringify(legacyEncoding.headers), JSON.stringify(GOLDEN_HEADERS))
      assert.equal(defaultEncoding.method, legacyEncoding.method)
      assert.equal(explicitEncoding.method, legacyEncoding.method)
      assert.equal(defaultEncoding.requestContext, null)
      assert.equal(explicitEncoding.requestContext, null)

      const outbound = JSON.parse(defaultBytes)
      assert.equal(outbound.stream, stream)
      assert.equal(
        Object.hasOwn(outbound, 'max_tokens'),
        Object.hasOwn(body, 'max_tokens'),
      )
      if (stream) {
        assert.equal(Object.hasOwn(outbound, 'stream_options'), true)
        assert.equal(
          outbound.stream_options.include_usage,
          body.stream_options?.include_usage ?? true,
        )
      } else {
        assert.equal(
          Object.hasOwn(outbound, 'stream_options'),
          Object.hasOwn(body, 'stream_options'),
        )
      }

      assert.deepEqual(body, snapshot, 'encoding must not mutate the canonical body')
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
