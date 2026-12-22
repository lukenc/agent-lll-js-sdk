import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import test from 'node:test'
import fc from 'fast-check'

import { UnsupportedContentError } from '../../content/errors.js'
import { SUPPORTED_IMAGE_TYPES } from '../../content/image-meta.js'
import {
  MODEL_INPUT_KINDS,
  createModelRequestFromMessages,
} from '../../model-io/model-request.js'
import { encodeAnthropicRequest } from './request.js'

const PROPERTY_SEED = 711741104
const PROPERTY_RUNS = 300
const PROTOCOL = 'anthropic-messages'
const SAFE_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789']
const CONTENT_ORDER = Object.freeze(['text-a', 'data-image', 'text-b', 'url-image'])

const safeTokenArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 1, maxLength: 18 })
  .map(characters => characters.join(''))

const shortTextArbitrary = fc.string({ maxLength: 80 })
const detailArbitrary = fc.constantFrom('low', 'high', 'auto')

const dataImageArbitrary = fc.record({
  mediaType: fc.constantFrom(...SUPPORTED_IMAGE_TYPES),
  bytes: fc.uint8Array({ minLength: 1, maxLength: 48 }),
  detail: detailArbitrary,
}).map(({ mediaType, bytes, detail }) => {
  const data = Buffer.from(bytes).toString('base64')
  return {
    sourceKind: 'base64',
    url: `data:${mediaType};base64,${data}`,
    detail,
    expectedSource: { type: 'base64', media_type: mediaType, data },
  }
})

const urlImageArbitrary = fc.record({
  scheme: fc.constantFrom('http', 'https'),
  host: safeTokenArbitrary,
  path: safeTokenArbitrary,
  query: safeTokenArbitrary,
  detail: detailArbitrary,
}).map(({ scheme, host, path, query, detail }) => {
  const url = `${scheme}://${host}.example.test/assets/${path}.img?token=${query}`
  return {
    sourceKind: 'url',
    url,
    detail,
    expectedSource: { type: 'url', url },
  }
})

const mixedContentArbitrary = fc.record({
  textA: shortTextArbitrary,
  textB: shortTextArbitrary,
  dataImage: dataImageArbitrary,
  urlImage: urlImageArbitrary,
  order: fc.shuffledSubarray(CONTENT_ORDER, {
    minLength: CONTENT_ORDER.length,
    maxLength: CONTENT_ORDER.length,
  }),
}).map(({ textA, textB, dataImage, urlImage, order }) => {
  const parts = {
    'text-a': { kind: 'text', text: textA },
    'text-b': { kind: 'text', text: textB },
    'data-image': { kind: 'image', image: dataImage },
    'url-image': { kind: 'image', image: urlImage },
  }
  return order.map(kind => parts[kind])
})

const toolResultArbitrary = fc.record({
  suffix: safeTokenArbitrary,
  content: mixedContentArbitrary,
  includeName: fc.boolean(),
})

const scenarioArbitrary = fc.record({
  userContent: mixedContentArbitrary,
  toolResults: fc.uniqueArray(toolResultArbitrary, {
    minLength: 1,
    maxLength: 3,
    selector: result => result.suffix,
  }),
  assistantText: shortTextArbitrary,
  followingUserText: shortTextArbitrary,
  textOnlySystem: shortTextArbitrary,
  textOnlyUser: shortTextArbitrary,
  textOnlyAssistant: shortTextArbitrary,
  textOnlyResult: shortTextArbitrary,
  textOnlyFollowup: shortTextArbitrary,
})

function canonicalContent(parts) {
  return parts.map(part => part.kind === 'text'
    ? { type: 'text', text: part.text }
    : {
        type: 'image_url',
        image_url: {
          url: part.image.url,
          detail: part.image.detail,
        },
      })
}

function expectedWireContent(parts) {
  return parts.map(part => part.kind === 'text'
    ? { type: 'text', text: part.text }
    : { type: 'image', source: part.image.expectedSource })
}

function imageSpecs(parts) {
  return parts.filter(part => part.kind === 'image').map(part => part.image)
}

function hasOwnFieldDeep(value, field) {
  if (value === null || typeof value !== 'object') return false
  if (Object.hasOwn(value, field)) return true
  return Object.values(value).some(child => hasOwnFieldDeep(child, field))
}

function createRequest(messages) {
  return createModelRequestFromMessages({
    model: 'claude-property-images',
    messages,
    tools: [],
    generation: { maxOutputTokens: 2048 },
    target: {
      protocol: PROTOCOL,
      protocolOptions: { version: '2026-10-21' },
    },
  })
}

function prepare(request) {
  return encodeAnthropicRequest({
    apiKey: 'property-test-key',
    request,
    target: request.target,
    runtime: 'node',
  })
}

function createImageMessages(scenario) {
  const tools = scenario.toolResults.map((result, index) => ({
    ...result,
    id: `call_${index}_${result.suffix}`,
    name: `image_tool_${index}_${result.suffix}`,
  }))
  const messages = [
    { role: 'user', content: canonicalContent(scenario.userContent) },
    {
      role: 'assistant',
      content: scenario.assistantText,
      tool_calls: tools.map((tool, index) => ({
        id: tool.id,
        type: 'function',
        function: {
          name: tool.name,
          arguments: JSON.stringify({ index, suffix: tool.suffix }),
        },
      })),
    },
    ...tools.map(tool => ({
      role: 'tool',
      tool_call_id: tool.id,
      ...(tool.includeName ? { name: tool.name } : {}),
      content: canonicalContent(tool.content),
    })),
    { role: 'user', content: scenario.followingUserText },
  ]
  return { messages, tools }
}

function assertTextOnlyShape(scenario) {
  const tool = scenario.toolResults[0]
  const callId = `text_call_${tool.suffix}`
  const messages = [
    { role: 'system', content: scenario.textOnlySystem },
    { role: 'user', content: scenario.textOnlyUser },
    {
      role: 'assistant',
      content: scenario.textOnlyAssistant,
      tool_calls: [{
        id: callId,
        type: 'function',
        function: {
          name: `text_tool_${tool.suffix}`,
          arguments: '{}',
        },
      }],
    },
    {
      role: 'tool',
      tool_call_id: callId,
      content: scenario.textOnlyResult,
    },
    { role: 'user', content: scenario.textOnlyFollowup },
  ]
  const messagesSnapshot = structuredClone(messages)
  const request = createRequest(messages)
  const requestSnapshot = structuredClone(request)

  assert.equal(request.instructions.every(entry => typeof entry.content === 'string'), true)
  for (const entry of request.input) {
    if (entry.kind === MODEL_INPUT_KINDS.MESSAGE) {
      assert.equal(typeof entry.content, 'string')
    }
    if (entry.kind === MODEL_INPUT_KINDS.LOCAL_TOOL_RESULT) {
      assert.equal(typeof entry.result.content, 'string')
    }
  }

  const prepared = prepare(request)
  const toolResult = prepared.wireBody.messages
    .flatMap(message => message.content)
    .find(block => block.type === 'tool_result')
  assert.equal(toolResult.tool_use_id, callId)
  assert.equal(toolResult.content, scenario.textOnlyResult)
  assert.equal(hasOwnFieldDeep(prepared.wireBody, 'image'), false)
  assert.deepStrictEqual(messages, messagesSnapshot)
  assert.deepStrictEqual(request, requestSnapshot)
}

function assertUnsupportedImageRole(role, image, text) {
  const imageContent = canonicalContent([{ kind: 'image', image }])
  const messages = role === 'system'
    ? [
        { role: 'system', content: imageContent },
        { role: 'user', content: text },
      ]
    : [
        { role: 'user', content: text },
        { role: 'assistant', content: imageContent },
      ]
  const messagesSnapshot = structuredClone(messages)
  const request = createRequest(messages)
  const requestSnapshot = structuredClone(request)

  assert.throws(
    () => prepare(request),
    error => {
      assert.equal(error instanceof UnsupportedContentError, true)
      assert.equal(error.code, 'image_in_role')
      assert.equal(error.role, role)
      return true
    },
  )
  assert.deepStrictEqual(messages, messagesSnapshot)
  assert.deepStrictEqual(request, requestSnapshot)
}

// Feature: anthropic-messages-protocol, Property 11: Image mapping preserves source and tool-result ownership
// **Validates: Requirements 7.1–7.7**
test(`Property 11: Image mapping preserves source and tool-result ownership (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(scenarioArbitrary, scenario => {
      const { messages, tools } = createImageMessages(scenario)
      const messagesSnapshot = structuredClone(messages)
      const request = createRequest(messages)
      const requestSnapshot = structuredClone(request)

      assert.deepStrictEqual(messages, messagesSnapshot)
      assert.equal(hasOwnFieldDeep(request, 'detail'), false)

      const prepared = prepare(request)
      assert.deepStrictEqual(messages, messagesSnapshot)
      assert.deepStrictEqual(request, requestSnapshot)
      assert.equal(hasOwnFieldDeep(prepared.wireBody, 'detail'), false)

      const userTurn = prepared.wireBody.messages[0]
      assert.equal(userTurn.role, 'user')
      assert.deepStrictEqual(userTurn.content, expectedWireContent(scenario.userContent))
      assert.deepStrictEqual(
        userTurn.content.filter(block => block.type === 'image').map(block => block.source),
        imageSpecs(scenario.userContent).map(image => image.expectedSource),
      )

      const assistantIndex = prepared.wireBody.messages.findIndex(message =>
        message.role === 'assistant'
        && message.content.some(block => block.type === 'tool_use')
      )
      assert.notEqual(assistantIndex, -1)
      const toolUseBlocks = prepared.wireBody.messages[assistantIndex].content
        .filter(block => block.type === 'tool_use')
      assert.deepStrictEqual(
        toolUseBlocks.map(block => block.id),
        tools.map(tool => tool.id),
      )

      const resultTurn = prepared.wireBody.messages[assistantIndex + 1]
      assert.equal(resultTurn.role, 'user')
      const resultBlocks = resultTurn.content.slice(0, tools.length)
      assert.equal(resultBlocks.every(block => block.type === 'tool_result'), true)
      assert.equal(resultTurn.content.some(block => block.type === 'image'), false)

      resultBlocks.forEach((block, index) => {
        const tool = tools[index]
        assert.equal(block.tool_use_id, tool.id)
        assert.deepStrictEqual(block.content, expectedWireContent(tool.content))
        assert.deepStrictEqual(
          block.content.filter(part => part.type === 'image').map(part => part.source),
          imageSpecs(tool.content).map(image => image.expectedSource),
        )
      })
      assert.deepStrictEqual(
        resultTurn.content[tools.length],
        { type: 'text', text: scenario.followingUserText },
      )

      const topLevelImages = prepared.wireBody.messages
        .flatMap(message => message.content.filter(block => block.type === 'image'))
      assert.deepStrictEqual(
        topLevelImages.map(block => block.source),
        imageSpecs(scenario.userContent).map(image => image.expectedSource),
      )

      assertTextOnlyShape(scenario)
      const userImages = imageSpecs(scenario.userContent)
      assertUnsupportedImageRole('assistant', userImages[0], scenario.followingUserText)
      assertUnsupportedImageRole('system', userImages[1], scenario.followingUserText)

      userTurn.content.find(block => block.type === 'image').source.__wireMutation = true
      assert.deepStrictEqual(messages, messagesSnapshot)
      assert.deepStrictEqual(request, requestSnapshot)
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
