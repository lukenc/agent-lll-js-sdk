import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'

import { LlmStreamIncompleteError } from '../openai-chat-completions.js'
import {
  decodeAnthropicResponse,
  projectAnthropicModelResultToLegacy,
} from './response.js'
import {
  AnthropicStreamAccumulator,
  createAnthropicLegacyStreamProjector,
  decodeAnthropicSseFrames,
  projectAnthropicModelStreamEventsToLegacy,
} from './stream.js'

const PROPERTY_SEED = 14061502
const PROPERTY_RUNS = 300
const encoder = new TextEncoder()
const BLOCK_KINDS = Object.freeze([
  'text',
  'tool',
  'thinking',
  'redacted',
  'unknown',
])
const SAFE_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789_']

const safeTokenArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 1, maxLength: 14 })
  .map(characters => characters.join(''))

const unicodeTextArbitrary = fc.record({
  prefix: fc.string({ maxLength: 16 }),
  marker: fc.constantFrom('你', '🙂', 'é', '界'),
  suffix: fc.string({ maxLength: 16 }),
}).map(({ prefix, marker, suffix }) => `${prefix}${marker}${suffix}`)

const jsonLeafArbitrary = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer({ min: -10_000, max: 10_000 }),
  fc.string({ maxLength: 20 }),
)

const jsonExtensionArbitrary = fc.oneof(
  jsonLeafArbitrary,
  fc.array(jsonLeafArbitrary, { maxLength: 4 }),
  fc.dictionary(safeTokenArbitrary, jsonLeafArbitrary, { maxKeys: 4 }),
)

const toolInputArbitrary = fc.record({
  query: unicodeTextArbitrary,
  count: fc.integer({ min: 0, max: 1_000 }),
  enabled: fc.boolean(),
  tags: fc.array(fc.string({ maxLength: 12 }), { maxLength: 4 }),
  metadata: fc.dictionary(safeTokenArbitrary, jsonLeafArbitrary, { maxKeys: 4 }),
})

const usageArbitrary = fc.record({
  inputTokens: fc.integer({ min: 0, max: 20_000 }),
  cacheCreationTokens: fc.integer({ min: 0, max: 5_000 }),
  cacheReadTokens: fc.integer({ min: 0, max: 5_000 }),
  firstOutputTokens: fc.integer({ min: 1, max: 200 }),
  additionalOutputTokens: fc.integer({ min: 1, max: 200 }),
  firstThinkingTokens: fc.integer({ min: 0, max: 100 }),
  additionalThinkingTokens: fc.integer({ min: 0, max: 100 }),
}).map(generated => {
  const firstThinkingTokens = generated.firstThinkingTokens
    % (generated.firstOutputTokens + 1)
  const additionalThinkingTokens = generated.additionalThinkingTokens
    % (generated.additionalOutputTokens + 1)
  return {
    inputTokens: generated.inputTokens,
    cacheCreationTokens: generated.cacheCreationTokens,
    cacheReadTokens: generated.cacheReadTokens,
    firstOutputTokens: generated.firstOutputTokens,
    finalOutputTokens: generated.firstOutputTokens + generated.additionalOutputTokens,
    firstThinkingTokens,
    finalThinkingTokens: firstThinkingTokens + additionalThinkingTokens,
  }
})

const blockOrderArbitrary = fc
  .tuple(fc.nat(), fc.nat(), fc.nat(), fc.nat(), fc.nat())
  .map(priorities => BLOCK_KINDS
    .map((kind, index) => ({ kind, priority: priorities[index], index }))
    .sort((left, right) => left.priority - right.priority || left.index - right.index)
    .map(entry => entry.kind))

const scenarioArbitrary = fc.record({
  idSuffix: safeTokenArbitrary,
  modelSuffix: safeTokenArbitrary,
  textParts: fc.array(unicodeTextArbitrary, { minLength: 1, maxLength: 4 }),
  thinkingParts: fc.array(unicodeTextArbitrary, { minLength: 1, maxLength: 3 }),
  signatureParts: fc.array(unicodeTextArbitrary, { minLength: 1, maxLength: 3 }),
  redactedData: unicodeTextArbitrary,
  unknownPayload: jsonExtensionArbitrary,
  unknownDelta: jsonExtensionArbitrary,
  toolName: safeTokenArbitrary,
  toolInput: toolInputArbitrary,
  toolSplitHints: fc.array(fc.nat(), { maxLength: 6 }),
  blockOrder: blockOrderArbitrary,
  usage: usageArbitrary,
  arbitraryCuts: fc.array(fc.nat(), { maxLength: 80 }),
  truncatedCuts: fc.array(fc.nat(), { maxLength: 80 }),
  truncationHint: fc.nat(),
})

function namedFrame(event, fields = {}) {
  return {
    event,
    data: { type: event, ...fields },
  }
}

function splitAtHints(text, hints) {
  if (text.length < 2 || hints.length === 0) return [text]
  const cuts = new Set(hints.map(hint => 1 + (hint % (text.length - 1))))
  const sortedCuts = [...cuts].sort((left, right) => left - right)
  const parts = []
  let start = 0
  for (const end of sortedCuts) {
    parts.push(text.slice(start, end))
    start = end
  }
  parts.push(text.slice(start))
  return parts
}

function contentBlockFrames(kind, index, scenario) {
  if (kind === 'text') {
    const frames = [namedFrame('content_block_start', {
      index,
      content_block: { type: 'text', text: '', x_text_extension: true },
    })]
    for (const text of scenario.textParts) {
      frames.push(namedFrame('content_block_delta', {
        index,
        delta: { type: 'text_delta', text },
      }))
    }
    frames.push(namedFrame('content_block_stop', { index }))
    return {
      frames,
      block: {
        type: 'text',
        text: scenario.textParts.join(''),
        x_text_extension: true,
      },
    }
  }

  if (kind === 'tool') {
    const id = `call_${scenario.idSuffix}`
    const partialJson = JSON.stringify(scenario.toolInput)
    const frames = [namedFrame('content_block_start', {
      index,
      content_block: {
        type: 'tool_use',
        id,
        name: `tool_${scenario.toolName}`,
        input: {},
        x_tool_extension: true,
      },
    })]
    for (const part of splitAtHints(partialJson, scenario.toolSplitHints)) {
      frames.push(namedFrame('content_block_delta', {
        index,
        delta: { type: 'input_json_delta', partial_json: part },
      }))
    }
    frames.push(namedFrame('content_block_stop', { index }))
    return {
      frames,
      block: {
        type: 'tool_use',
        id,
        name: `tool_${scenario.toolName}`,
        input: structuredClone(scenario.toolInput),
        x_tool_extension: true,
      },
    }
  }

  if (kind === 'thinking') {
    const frames = [namedFrame('content_block_start', {
      index,
      content_block: {
        type: 'thinking',
        thinking: '',
        signature: '',
        x_thinking_extension: true,
      },
    })]
    for (const thinking of scenario.thinkingParts) {
      frames.push(namedFrame('content_block_delta', {
        index,
        delta: { type: 'thinking_delta', thinking },
      }))
    }
    for (const signature of scenario.signatureParts) {
      frames.push(namedFrame('content_block_delta', {
        index,
        delta: { type: 'signature_delta', signature },
      }))
    }
    frames.push(namedFrame('content_block_stop', { index }))
    return {
      frames,
      block: {
        type: 'thinking',
        thinking: scenario.thinkingParts.join(''),
        signature: scenario.signatureParts.join(''),
        x_thinking_extension: true,
      },
    }
  }

  if (kind === 'redacted') {
    const block = {
      type: 'redacted_thinking',
      data: scenario.redactedData,
      x_redacted_extension: true,
    }
    return {
      frames: [
        namedFrame('content_block_start', { index, content_block: block }),
        namedFrame('content_block_stop', { index }),
      ],
      block,
    }
  }

  const block = {
    type: `future_block_${scenario.idSuffix}`,
    payload: scenario.unknownPayload,
    x_unknown_extension: true,
  }
  return {
    frames: [
      namedFrame('content_block_start', { index, content_block: block }),
      namedFrame('content_block_delta', {
        index,
        delta: {
          type: `future_delta_${scenario.idSuffix}`,
          payload: scenario.unknownDelta,
        },
      }),
      namedFrame('content_block_stop', { index }),
    ],
    block,
  }
}

function buildStreamScenario(scenario) {
  const message = {
    id: `msg_${scenario.idSuffix}`,
    type: 'message',
    role: 'assistant',
    model: `claude-property-${scenario.modelSuffix}`,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: {
      input_tokens: scenario.usage.inputTokens,
      cache_creation_input_tokens: scenario.usage.cacheCreationTokens,
      cache_read_input_tokens: scenario.usage.cacheReadTokens,
      output_tokens: 0,
      output_tokens_details: { thinking_tokens: 0 },
    },
  }
  const ignoredEvent = `vendor_event_${scenario.idSuffix}`
  const frames = [
    namedFrame('ping'),
    namedFrame(ignoredEvent, { payload: scenario.unknownPayload }),
    namedFrame('message_start', { message }),
    namedFrame('ping'),
  ]
  const blocks = []

  scenario.blockOrder.forEach((kind, index) => {
    const generated = contentBlockFrames(kind, index, scenario)
    frames.push(...generated.frames)
    blocks.push(structuredClone(generated.block))
    frames.push(index % 2 === 0
      ? namedFrame('ping')
      : namedFrame(ignoredEvent, { payload: scenario.unknownDelta }))
  })

  frames.push(
    namedFrame('message_delta', {
      delta: { stop_reason: null },
      usage: {
        output_tokens: scenario.usage.firstOutputTokens,
        output_tokens_details: {
          thinking_tokens: scenario.usage.firstThinkingTokens,
        },
      },
    }),
    namedFrame('ping'),
    namedFrame(ignoredEvent, { payload: scenario.unknownPayload }),
    namedFrame('message_delta', {
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: {
        output_tokens: scenario.usage.finalOutputTokens,
        output_tokens_details: {
          thinking_tokens: scenario.usage.finalThinkingTokens,
        },
      },
    }),
    namedFrame('message_stop'),
  )

  return {
    frames,
    ignoredEvent,
    requestId: `req_${scenario.idSuffix}`,
    expectedRaw: {
      ...structuredClone(message),
      content: blocks,
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: {
        input_tokens: scenario.usage.inputTokens,
        cache_creation_input_tokens: scenario.usage.cacheCreationTokens,
        cache_read_input_tokens: scenario.usage.cacheReadTokens,
        output_tokens: scenario.usage.finalOutputTokens,
        output_tokens_details: {
          thinking_tokens: scenario.usage.finalThinkingTokens,
        },
      },
    },
  }
}

function encodeFrames(frames) {
  const source = frames
    .map(frame => `event: ${frame.event}\r\ndata: ${JSON.stringify(frame.data)}\r\n\r\n`)
    .join('')
  return encoder.encode(source)
}

function transportBoundaryCuts(bytes) {
  const utf8 = []
  const crlf = []
  for (let index = 0; index < bytes.length - 1; index++) {
    if (bytes[index] === 13 && bytes[index + 1] === 10) crlf.push(index + 1)
    if (bytes[index] >= 0xc2 && bytes[index] <= 0xf4) utf8.push(index + 1)
  }
  return { utf8, crlf }
}

function partitionBytes(bytes, arbitraryCuts) {
  if (bytes.length === 0) return { chunks: [], cuts: [] }

  const required = transportBoundaryCuts(bytes)
  const cuts = new Set([...required.utf8, ...required.crlf])
  for (const hint of arbitraryCuts) {
    if (bytes.length > 1) cuts.add(1 + (hint % (bytes.length - 1)))
  }
  const sortedCuts = [...cuts]
    .filter(cut => cut > 0 && cut < bytes.length)
    .sort((left, right) => left - right)
  const chunks = []
  let start = 0
  for (const end of [...sortedCuts, bytes.length]) {
    chunks.push(bytes.subarray(start, end))
    start = end
  }
  return { chunks, cuts: sortedCuts, required }
}

async function accumulateComplete(chunks, requestId) {
  const accumulator = new AnthropicStreamAccumulator({ requestId })
  const events = []
  for await (const frame of decodeAnthropicSseFrames(chunks)) {
    events.push(...accumulator.accept(frame))
  }
  assert.deepStrictEqual(accumulator.finish(), [])
  return {
    events,
    publicEvents: projectAnthropicModelStreamEventsToLegacy(events),
  }
}

async function accumulateIncomplete(chunks, requestId) {
  const accumulator = new AnthropicStreamAccumulator({ requestId })
  const projector = createAnthropicLegacyStreamProjector()
  const events = []
  const publicEvents = []

  for await (const frame of decodeAnthropicSseFrames(chunks)) {
    const next = accumulator.accept(frame)
    events.push(...next)
    for (const event of next) publicEvents.push(...projector.project(event))
  }

  let error
  try {
    accumulator.finish()
  } catch (caught) {
    error = caught
  }
  assert.ok(error instanceof LlmStreamIncompleteError)
  return {
    events,
    publicEvents,
    error: {
      name: error.name,
      chunkCount: error.chunkCount,
      partialContentLength: error.partialContentLength,
    },
  }
}

function terminalResult(events) {
  const resultEvents = events.filter(event => event.type === 'result')
  assert.equal(resultEvents.length, 1)
  return resultEvents[0].result
}

// Feature: anthropic-messages-protocol, Property 14: Stream accumulation is invariant under transport chunking
// **Validates: Requirements 6.1, 6.2, 6.3, 6.7, 6.8, 6.9, 6.10, 6.11, 15.2**
test(`Property 14: Stream accumulation is invariant under transport chunking (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, async () => {
  await fc.assert(
    fc.asyncProperty(scenarioArbitrary, async scenario => {
      const generated = buildStreamScenario(scenario)
      const completeBytes = encodeFrames(generated.frames)
      const partitioned = partitionBytes(completeBytes, scenario.arbitraryCuts)

      assert.ok(partitioned.required.utf8.length > 0)
      assert.ok(partitioned.required.crlf.length > 0)
      for (const cut of partitioned.required.utf8) assert.ok(partitioned.cuts.includes(cut))
      for (const cut of partitioned.required.crlf) assert.ok(partitioned.cuts.includes(cut))

      const baseline = await accumulateComplete([completeBytes], generated.requestId)
      const chunked = await accumulateComplete(partitioned.chunks, generated.requestId)
      assert.deepStrictEqual(chunked.events, baseline.events)
      assert.deepStrictEqual(chunked.publicEvents, baseline.publicEvents)

      const framesWithoutIgnoredEvents = generated.frames.filter(frame =>
        frame.event !== 'ping' && frame.event !== generated.ignoredEvent
      )
      const withoutIgnoredEvents = await accumulateComplete(
        [encodeFrames(framesWithoutIgnoredEvents)],
        generated.requestId,
      )
      assert.deepStrictEqual(baseline.events, withoutIgnoredEvents.events)
      assert.deepStrictEqual(baseline.publicEvents, withoutIgnoredEvents.publicEvents)

      const expectedResult = decodeAnthropicResponse(generated.expectedRaw, {
        requestId: generated.requestId,
      })
      const result = terminalResult(baseline.events)
      assert.deepStrictEqual(result, expectedResult)
      assert.deepStrictEqual(
        baseline.publicEvents.at(-1),
        {
          type: 'done',
          response: projectAnthropicModelResultToLegacy(expectedResult),
        },
      )
      assert.equal(baseline.publicEvents.filter(event => event.type === 'done').length, 1)

      const itemEvents = baseline.events.filter(event => event.type.startsWith('item.'))
      assert.equal(itemEvents.filter(event => event.type === 'item.start').length, BLOCK_KINDS.length)
      assert.equal(itemEvents.filter(event => event.type === 'item.done').length, BLOCK_KINDS.length)
      assert.deepStrictEqual(
        new Set(itemEvents
          .filter(event => event.type === 'item.delta')
          .map(event => event.delta.kind)),
        new Set(['text', 'reasoning', 'tool_arguments', 'opaque']),
      )

      const usageEvents = baseline.events.filter(event => event.type === 'usage')
      assert.equal(usageEvents.length, 2)
      assert.deepStrictEqual(usageEvents.at(-1).usage, expectedResult.usage)
      assert.equal(usageEvents.at(-1).usage.output_tokens, scenario.usage.finalOutputTokens)
      assert.notEqual(
        usageEvents.at(-1).usage.output_tokens,
        scenario.usage.firstOutputTokens + scenario.usage.finalOutputTokens,
      )

      const truncationFrameCount = scenario.truncationHint % generated.frames.length
      const truncatedBytes = encodeFrames(
        generated.frames.slice(0, truncationFrameCount),
      )
      const truncatedPartition = partitionBytes(truncatedBytes, scenario.truncatedCuts)
      const truncatedBaseline = await accumulateIncomplete(
        truncatedBytes.length === 0 ? [] : [truncatedBytes],
        generated.requestId,
      )
      const truncatedChunked = await accumulateIncomplete(
        truncatedPartition.chunks,
        generated.requestId,
      )

      assert.deepStrictEqual(truncatedChunked, truncatedBaseline)
      assert.equal(truncatedChunked.events.some(event => event.type === 'result'), false)
      assert.equal(truncatedChunked.publicEvents.some(event => event.type === 'done'), false)
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
