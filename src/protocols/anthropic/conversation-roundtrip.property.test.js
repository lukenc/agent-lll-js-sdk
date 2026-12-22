import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import test from 'node:test'
import fc from 'fast-check'

import { SUPPORTED_IMAGE_TYPES } from '../../content/image-meta.js'
import { createModelRequestFromMessages } from '../../model-io/model-request.js'
import { encodeAnthropicRequest } from './request.js'
import { decodeAnthropicResponse } from './response.js'

const PROTOCOL = 'anthropic-messages'
const PROPERTY_SEED = 130155015
const PROPERTY_RUNS = 300
const SAFE_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789_']
const SEGMENTS = Object.freeze(['user-run', 'assistant-run', 'tool-round'])
const USER_PARTS = Object.freeze(['text-a', 'data-image', 'text-b', 'url-image'])
const TOOL_IMAGE_PARTS = Object.freeze(['text-a', 'image', 'text-b'])

const safeTokenArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 1, maxLength: 18 })
  .map(characters => characters.join(''))

const shortTextArbitrary = fc.string({ maxLength: 80 })
const argumentsArbitrary = fc.dictionary(
  safeTokenArbitrary.map(token => `arg_${token}`),
  fc.jsonValue(),
  { maxKeys: 5 },
)

const dataImageArbitrary = fc.record({
  mediaType: fc.constantFrom(...SUPPORTED_IMAGE_TYPES),
  bytes: fc.uint8Array({ minLength: 1, maxLength: 48 }),
}).map(({ mediaType, bytes }) => {
  const data = Buffer.from(bytes).toString('base64')
  return {
    url: `data:${mediaType};base64,${data}`,
    source: { type: 'base64', media_type: mediaType, data },
  }
})

const urlImageArbitrary = fc.record({
  scheme: fc.constantFrom('http', 'https'),
  host: safeTokenArbitrary,
  path: safeTokenArbitrary,
  query: safeTokenArbitrary,
}).map(({ scheme, host, path, query }) => {
  const url = `${scheme}://${host}.example.test/assets/${path}.png?source=${query}`
  return { url, source: { type: 'url', url } }
})

const imageArbitrary = fc.oneof(dataImageArbitrary, urlImageArbitrary)

const scenarioArbitrary = fc
  .uniqueArray(safeTokenArbitrary, { minLength: 2, maxLength: 2 })
  .chain(callSuffixes => fc.record({
    callArguments: fc.tuple(argumentsArbitrary, argumentsArbitrary),
    segmentOrder: fc.shuffledSubarray(SEGMENTS, {
      minLength: SEGMENTS.length,
      maxLength: SEGMENTS.length,
    }),
    userPartOrder: fc.shuffledSubarray(USER_PARTS, {
      minLength: USER_PARTS.length,
      maxLength: USER_PARTS.length,
    }),
    toolImagePartOrder: fc.shuffledSubarray(TOOL_IMAGE_PARTS, {
      minLength: TOOL_IMAGE_PARTS.length,
      maxLength: TOOL_IMAGE_PARTS.length,
    }),
    dataImage: dataImageArbitrary,
    urlImage: urlImageArbitrary,
    toolImage: imageArbitrary,
    openingUserText: shortTextArbitrary,
    userTextA: shortTextArbitrary,
    userTextB: shortTextArbitrary,
    assistantTextA: shortTextArbitrary,
    assistantTextB: shortTextArbitrary,
    toolAssistantText: shortTextArbitrary,
    textResult: shortTextArbitrary,
    imageResultTextA: shortTextArbitrary,
    imageResultTextB: shortTextArbitrary,
    followingUserText: shortTextArbitrary,
  }).map(generated => ({ ...generated, callSuffixes })))

function canonicalImagePart(image) {
  return {
    type: 'image_url',
    image_url: { url: image.url },
  }
}

function createScenarioMessages(scenario) {
  const calls = scenario.callSuffixes.map((suffix, index) => ({
    id: `call_${index}_${suffix}`,
    name: `local_tool_${index}_${suffix}`,
    arguments: scenario.callArguments[index],
  }))

  const userParts = {
    'text-a': { type: 'text', text: scenario.userTextA },
    'data-image': canonicalImagePart(scenario.dataImage),
    'text-b': { type: 'text', text: scenario.userTextB },
    'url-image': canonicalImagePart(scenario.urlImage),
  }
  const toolImageParts = {
    'text-a': { type: 'text', text: scenario.imageResultTextA },
    image: canonicalImagePart(scenario.toolImage),
    'text-b': { type: 'text', text: scenario.imageResultTextB },
  }
  const segments = {
    'user-run': [
      { role: 'user', content: scenario.openingUserText },
      {
        role: 'user',
        content: scenario.userPartOrder.map(kind => userParts[kind]),
      },
    ],
    'assistant-run': [
      { role: 'assistant', content: scenario.assistantTextA },
      { role: 'assistant', content: scenario.assistantTextB },
    ],
    'tool-round': [
      {
        role: 'assistant',
        content: scenario.toolAssistantText,
        tool_calls: calls.map(call => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        })),
      },
      {
        role: 'tool',
        tool_call_id: calls[0].id,
        name: calls[0].name,
        content: scenario.textResult,
      },
      {
        role: 'tool',
        tool_call_id: calls[1].id,
        name: calls[1].name,
        content: scenario.toolImagePartOrder.map(kind => toolImageParts[kind]),
      },
      { role: 'user', content: scenario.followingUserText },
    ],
  }

  return {
    calls,
    messages: scenario.segmentOrder.flatMap(segment => segments[segment]),
  }
}

function sourceFromCanonicalUrl(url) {
  if (/^https?:\/\//i.test(url)) return { type: 'url', url }

  const marker = ';base64,'
  const markerIndex = url.indexOf(marker)
  assert.equal(url.startsWith('data:'), true)
  assert.notEqual(markerIndex, -1)
  return {
    type: 'base64',
    media_type: url.slice('data:'.length, markerIndex),
    data: url.slice(markerIndex + marker.length),
  }
}

function canonicalContentSemantics(content) {
  if (typeof content === 'string') return [{ kind: 'text', text: content }]
  return content.map(part => {
    if (part.type === 'text') return { kind: 'text', text: part.text }
    return {
      kind: 'image',
      source: sourceFromCanonicalUrl(part.image_url.url),
    }
  })
}

function mergeTurn(turns, role, blocks) {
  const previous = turns.at(-1)
  if (previous?.role === role) {
    previous.blocks.push(...blocks)
  } else {
    turns.push({ role, blocks: [...blocks] })
  }
}

function canonicalConversationSemantics(messages) {
  const turns = []

  for (const message of messages) {
    if (message.role === 'user') {
      mergeTurn(turns, 'user', canonicalContentSemantics(message.content))
      continue
    }

    if (message.role === 'assistant') {
      const blocks = canonicalContentSemantics(message.content)
      for (const call of message.tool_calls ?? []) {
        blocks.push({
          kind: 'local_tool_call',
          id: call.id,
          name: call.function.name,
          arguments: JSON.parse(call.function.arguments),
        })
      }
      mergeTurn(turns, 'assistant', blocks)
      continue
    }

    assert.equal(message.role, 'tool')
    mergeTurn(turns, 'user', [{
      kind: 'local_tool_result',
      callId: message.tool_call_id,
      name: message.name,
      content: canonicalContentSemantics(message.content),
    }])
  }

  return turns
}

function wireContentSemantics(content) {
  if (typeof content === 'string') return [{ kind: 'text', text: content }]
  return content.map(block => {
    if (block.type === 'text') return { kind: 'text', text: block.text }
    assert.equal(block.type, 'image')
    return { kind: 'image', source: structuredClone(block.source) }
  })
}

function decodeAssistantSemantics(content, messageIndex) {
  const hasToolUse = content.some(block => block.type === 'tool_use')
  const result = decodeAnthropicResponse({
    id: `msg_roundtrip_${messageIndex}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-property-roundtrip',
    content,
    stop_reason: hasToolUse ? 'tool_use' : 'end_turn',
    stop_sequence: null,
  })

  return result.items.map(item => {
    if (item.kind === 'message') {
      return { kind: 'text', text: item.content }
    }
    assert.equal(item.kind, 'local_tool_call')
    return {
      kind: 'local_tool_call',
      id: item.call.id,
      name: item.call.name,
      arguments: item.call.arguments,
    }
  })
}

function reconstructWireSemantics(messages) {
  const turns = []
  const callNames = new Map()

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]
    if (message.role === 'assistant') {
      const blocks = decodeAssistantSemantics(message.content, messageIndex)
      for (const block of blocks) {
        if (block.kind === 'local_tool_call') callNames.set(block.id, block.name)
      }
      turns.push({ role: 'assistant', blocks })
      continue
    }

    assert.equal(message.role, 'user')
    const blocks = message.content.map(block => {
      if (block.type === 'text') return { kind: 'text', text: block.text }
      if (block.type === 'image') {
        return { kind: 'image', source: structuredClone(block.source) }
      }
      assert.equal(block.type, 'tool_result')
      return {
        kind: 'local_tool_result',
        callId: block.tool_use_id,
        name: callNames.get(block.tool_use_id),
        content: wireContentSemantics(block.content),
      }
    })
    turns.push({ role: 'user', blocks })
  }

  return turns
}

function flattenBlocks(turns) {
  return turns.flatMap(turn => turn.blocks)
}

function normalizeJsonSemantics(value) {
  return JSON.parse(JSON.stringify(value))
}

// Feature: anthropic-messages-protocol, Property 13: Supported Canonical conversations round-trip through Anthropic mapping
// **Validates: Requirements 15.5**
test(`Property 13: Supported Canonical conversations round-trip through Anthropic mapping (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(scenarioArbitrary, scenario => {
      const { calls, messages } = createScenarioMessages(scenario)
      const request = createModelRequestFromMessages({
        model: 'claude-property-roundtrip',
        messages,
        tools: [],
        generation: { maxOutputTokens: 2048 },
        target: {
          protocol: PROTOCOL,
          protocolOptions: { version: '2026-10-21' },
        },
      })
      const prepared = encodeAnthropicRequest({
        apiKey: 'property-test-key',
        request,
        target: request.target,
        runtime: 'node',
      })

      const expected = canonicalConversationSemantics(messages)
      const reconstructed = reconstructWireSemantics(prepared.wireBody.messages)

      assert.deepStrictEqual(reconstructed, expected)
      assert.deepStrictEqual(
        reconstructed.map(turn => turn.role),
        expected.map(turn => turn.role),
      )
      for (let index = 1; index < reconstructed.length; index++) {
        assert.notEqual(reconstructed[index - 1].role, reconstructed[index].role)
      }

      const reconstructedBlocks = flattenBlocks(reconstructed)
      const reconstructedCalls = reconstructedBlocks.filter(
        block => block.kind === 'local_tool_call',
      )
      const reconstructedResults = reconstructedBlocks.filter(
        block => block.kind === 'local_tool_result',
      )
      assert.deepStrictEqual(
        reconstructedCalls.map(({ id, name, arguments: callArguments }) => ({
          id,
          name,
          arguments: normalizeJsonSemantics(callArguments),
        })),
        calls.map(call => ({
          id: call.id,
          name: call.name,
          arguments: normalizeJsonSemantics(call.arguments),
        })),
      )
      assert.deepStrictEqual(
        reconstructedResults.map(result => ({
          callId: result.callId,
          name: result.name,
        })),
        calls.map(call => ({ callId: call.id, name: call.name })),
      )

      const expectedImages = flattenBlocks(expected)
        .flatMap(block => block.kind === 'local_tool_result' ? block.content : [block])
        .filter(block => block.kind === 'image')
        .map(block => block.source)
      const reconstructedImages = reconstructedBlocks
        .flatMap(block => block.kind === 'local_tool_result' ? block.content : [block])
        .filter(block => block.kind === 'image')
        .map(block => block.source)
      assert.deepStrictEqual(reconstructedImages, expectedImages)
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
