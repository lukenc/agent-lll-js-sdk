import { createNormalizedToolCall } from '../../model-io/model-result.js'
import {
  createItemDeltaEvent,
  createItemDoneEvent,
  createItemStartEvent,
  createLegacyStreamProjector,
  createResultEvent,
  createUsageEvent,
  projectLegacyStreamEvents,
} from '../../model-io/stream-events.js'
import {
  LlmStreamIncompleteError,
} from '../openai-chat-completions.js'
import { createAnthropicStreamApiError } from './errors.js'
import {
  decodeAnthropicResponse,
  normalizeAnthropicUsage,
  projectAnthropicModelResultToLegacy,
} from './response.js'

const PROTOCOL = 'anthropic-messages'

/**
 * Anthropic's currently defined named SSE event families. Unknown named events
 * remain parseable so a later accumulator can ignore forward-compatible
 * extensions, but malformed known events fail instead of being swallowed.
 */
export const ANTHROPIC_SSE_EVENT_TYPES = Object.freeze([
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
  'ping',
  'error',
])

const KNOWN_EVENT_TYPES = new Set(ANTHROPIC_SSE_EVENT_TYPES)

function isByteChunk(value) {
  return value instanceof Uint8Array
}

function protocolError(code, knownEvent) {
  const error = new TypeError(
    code === 'event_type_conflict'
      ? 'Anthropic SSE event name conflicts with its JSON payload type'
      : 'Anthropic SSE event contains malformed JSON data',
  )
  error.name = 'AnthropicSseProtocolError'
  error.protocol = PROTOCOL
  error.code = code
  if (knownEvent !== undefined) error.event = knownEvent
  return error
}

function knownEvent(value) {
  return typeof value === 'string' && KNOWN_EVENT_TYPES.has(value)
    ? value
    : undefined
}

/**
 * Parse one completed SSE event payload. Unknown named events with non-JSON
 * data are ignored because their semantics are intentionally unknown. An
 * unnamed event cannot be classified without JSON and therefore fails safely.
 */
function parseFrame(event, dataText) {
  let data
  try {
    data = JSON.parse(dataText)
  } catch {
    const safeKnownEvent = knownEvent(event)
    if (event !== null && safeKnownEvent === undefined) return null
    throw protocolError('malformed_event_data', safeKnownEvent)
  }

  const payloadType = (
    data !== null
    && typeof data === 'object'
    && !Array.isArray(data)
    && typeof data.type === 'string'
  )
    ? data.type
    : null

  if (event !== null && payloadType !== null && event !== payloadType) {
    throw protocolError(
      'event_type_conflict',
      knownEvent(event) ?? knownEvent(payloadType),
    )
  }

  const safeKnownEvent = knownEvent(event)
  if (safeKnownEvent !== undefined && payloadType !== safeKnownEvent) {
    throw protocolError('malformed_event_data', safeKnownEvent)
  }

  return { event, data }
}

/**
 * Parse one transport-decoded named SSE frame through the same Anthropic JSON
 * and event-name validation used by the incremental byte decoder.
 */
export function parseAnthropicSseFrame(frame) {
  if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
    throw new TypeError('Anthropic SSE frame must be a plain object')
  }
  const event = frame.event === null || frame.event === ''
    ? null
    : frame.event
  if (event !== null && typeof event !== 'string') {
    throw new TypeError('Anthropic SSE frame event must be a string or null')
  }
  if (typeof frame.data !== 'string') {
    throw new TypeError('Anthropic SSE frame data must be a string')
  }
  return parseFrame(event, frame.data)
}

/**
 * Incremental byte decoder for named SSE frames.
 *
 * `push()` and `finish()` are generators so callers can forward earlier frames
 * before a later frame in the same transport chunk fails. TextDecoder's stream
 * mode retains split UTF-8 code points, while `textBuffer` retains split lines
 * (including a CR separated from its following LF).
 */
export class AnthropicNamedSseDecoder {
  constructor() {
    this.decoder = new TextDecoder()
    this.textBuffer = ''
    this.eventName = ''
    this.dataLines = []
    this.finished = false
  }

  *_dispatchFrame() {
    if (this.dataLines.length === 0) {
      const event = this.eventName || null
      this.eventName = ''
      const safeKnownEvent = knownEvent(event)
      if (safeKnownEvent !== undefined) {
        throw protocolError('malformed_event_data', safeKnownEvent)
      }
      return
    }

    const event = this.eventName || null
    const dataText = this.dataLines.join('\n')
    this.eventName = ''
    this.dataLines = []

    const frame = parseAnthropicSseFrame({ event, data: dataText })
    if (frame !== null) yield frame
  }

  *_acceptLine(sourceLine) {
    let line = sourceLine
    if (line.endsWith('\r')) line = line.slice(0, -1)

    if (line === '') {
      yield* this._dispatchFrame()
      return
    }
    if (line.startsWith(':')) return

    const separator = line.indexOf(':')
    const field = separator === -1 ? line : line.slice(0, separator)
    let value = separator === -1 ? '' : line.slice(separator + 1)
    if (value.startsWith(' ')) value = value.slice(1)

    if (field === 'event') {
      this.eventName = value
    } else if (field === 'data') {
      this.dataLines.push(value)
    }
    // id, retry, and extension fields do not affect Anthropic frame decoding.
  }

  *_acceptText(text) {
    this.textBuffer += text
    const lines = this.textBuffer.split('\n')
    this.textBuffer = lines.pop()
    for (const line of lines) yield* this._acceptLine(line)
  }

  *push(chunk) {
    if (this.finished) throw new TypeError('Anthropic SSE decoder is already finished')
    if (!isByteChunk(chunk)) {
      throw new TypeError('Anthropic SSE decoder chunks must be Uint8Array values')
    }
    yield* this._acceptText(this.decoder.decode(chunk, { stream: true }))
  }

  *finish() {
    if (this.finished) throw new TypeError('Anthropic SSE decoder is already finished')
    this.finished = true

    yield* this._acceptText(this.decoder.decode())
    if (this.textBuffer.length > 0) {
      const residual = this.textBuffer
      this.textBuffer = ''
      yield* this._acceptLine(residual)
    }
    yield* this._dispatchFrame()
  }
}

/** Decode an iterable or async iterable of byte chunks into parsed SSE frames. */
export async function* decodeAnthropicSseFrames(chunks) {
  if (
    chunks === null
    || chunks === undefined
    || (
      typeof chunks[Symbol.iterator] !== 'function'
      && typeof chunks[Symbol.asyncIterator] !== 'function'
    )
  ) {
    throw new TypeError('Anthropic SSE chunks must be an iterable of Uint8Array values')
  }

  const decoder = new AnthropicNamedSseDecoder()
  for await (const chunk of chunks) yield* decoder.push(chunk)
  yield* decoder.finish()
}

const STREAM_PHASES = Object.freeze({
  AWAITING_MESSAGE_START: 'awaiting_message_start',
  RECEIVING_BLOCKS: 'receiving_blocks',
  COMPLETED: 'completed',
  FAILED: 'failed',
})

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function cloneValue(value) {
  return structuredClone(value)
}

function streamProtocolError(code, event, index) {
  const messages = {
    invalid_frame: 'Anthropic stream frame is malformed',
    invalid_lifecycle: 'Anthropic stream event violates the message lifecycle',
    invalid_block_index: 'Anthropic stream content block index is invalid',
    invalid_event_data: 'Anthropic stream event data is malformed',
    invalid_block_delta: 'Anthropic stream content block delta is invalid',
    event_type_conflict: 'Anthropic stream event name conflicts with its payload type',
  }
  const error = new TypeError(messages[code] ?? 'Anthropic stream protocol error')
  error.name = 'AnthropicStreamProtocolError'
  error.protocol = PROTOCOL
  error.code = code
  if (typeof event === 'string' && event.length > 0) error.event = event
  if (Number.isSafeInteger(index) && index >= 0) error.index = index
  return error
}

function assertSafeIndex(value, event) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw streamProtocolError('invalid_block_index', event)
  }
  return value
}

function mergeUsageSnapshot(previous, next) {
  const merged = isPlainObject(previous) ? cloneValue(previous) : {}
  for (const [key, value] of Object.entries(next)) {
    if (isPlainObject(value) && isPlainObject(merged[key])) {
      merged[key] = { ...merged[key], ...cloneValue(value) }
    } else {
      merged[key] = cloneValue(value)
    }
  }
  return merged
}

function startItemForBlock(index, block) {
  if (block.type === 'text') {
    return { kind: 'message', role: 'assistant' }
  }
  if (block.type === 'thinking') return { kind: 'reasoning' }
  if (block.type === 'tool_use') {
    return {
      kind: 'local_tool_call',
      call: {
        id: block.id,
        name: block.name,
        argumentsJson: '',
      },
    }
  }
  return {
    kind: 'opaque',
    protocol: PROTOCOL,
    reference: `content:${index}`,
  }
}

function validateStartBlock(block, event, index) {
  if (!isPlainObject(block) || typeof block.type !== 'string' || block.type.length === 0) {
    throw streamProtocolError('invalid_event_data', event, index)
  }

  if (block.type === 'text' && typeof block.text !== 'string') {
    throw streamProtocolError('invalid_event_data', event, index)
  }
  if (block.type === 'thinking') {
    if (typeof block.thinking !== 'string') {
      throw streamProtocolError('invalid_event_data', event, index)
    }
    if (block.signature !== undefined && typeof block.signature !== 'string') {
      throw streamProtocolError('invalid_event_data', event, index)
    }
  }
  if (block.type === 'redacted_thinking' && typeof block.data !== 'string') {
    throw streamProtocolError('invalid_event_data', event, index)
  }
  if (block.type === 'tool_use') {
    if (
      typeof block.id !== 'string'
      || block.id.length === 0
      || typeof block.name !== 'string'
      || block.name.length === 0
      || !isPlainObject(block.input)
    ) {
      throw streamProtocolError('invalid_event_data', event, index)
    }
  }
}

function createBlockState(index, block) {
  return {
    index,
    type: block.type,
    raw: cloneValue(block),
    text: block.type === 'text' ? block.text : '',
    thinking: block.type === 'thinking' ? block.thinking : '',
    signature: block.type === 'thinking' && typeof block.signature === 'string'
      ? block.signature
      : '',
    sawSignature: block.type === 'thinking'
      && typeof block.signature === 'string'
      && block.signature.length > 0,
    partialJson: '',
    sawInputJsonDelta: false,
  }
}

function finalizeBlock(state) {
  const block = cloneValue(state.raw)
  let item

  if (state.type === 'text') {
    block.text = state.text
    item = { kind: 'message', role: 'assistant', content: state.text }
  } else if (state.type === 'thinking') {
    block.thinking = state.thinking
    if (state.sawSignature) block.signature = state.signature
    item = { kind: 'reasoning', text: state.thinking }
  } else if (state.type === 'tool_use') {
    const hasIncrementalInput = state.sawInputJsonDelta && state.partialJson.length > 0
    let input = block.input
    if (hasIncrementalInput) {
      try {
        input = JSON.parse(state.partialJson)
      } catch {
        input = null
      }
      block.input = input
    }
    item = {
      kind: 'local_tool_call',
      call: createNormalizedToolCall({
        id: block.id,
        name: block.name,
        ...(hasIncrementalInput
          ? { argumentsJson: state.partialJson }
          : { arguments: input }),
      }),
    }
  } else {
    item = {
      kind: 'opaque',
      protocol: PROTOCOL,
      reference: `content:${state.index}`,
    }
  }

  return { block, item }
}

/**
 * Strict Anthropic Messages stream lifecycle accumulator.
 *
 * The accumulator consumes already-decoded named SSE frames. It emits only
 * protocol-neutral ModelStreamEvent values, preserves provider blocks for the
 * terminal response codec, and treats `message_stop` as the sole successful
 * terminal signal.
 */
export class AnthropicStreamAccumulator {
  constructor({ requestId, prefixDigest, errorHeaderFields } = {}) {
    this.requestId = requestId
    this.prefixDigest = prefixDigest
    this.errorHeaderFields = isPlainObject(errorHeaderFields)
      ? { ...errorHeaderFields }
      : {}
    this.phase = STREAM_PHASES.AWAITING_MESSAGE_START
    this.message = null
    this.blocks = []
    this.openBlock = null
    this.nextBlockIndex = 0
    this.sawMessageDelta = false
    this.usage = undefined
    this.frameCount = 0
    this.partialContentLength = 0
    this.failure = null
  }

  _throw(error) {
    this.phase = STREAM_PHASES.FAILED
    this.failure = error
    throw error
  }

  _assertReceiving(event) {
    if (this.phase !== STREAM_PHASES.RECEIVING_BLOCKS) {
      this._throw(streamProtocolError('invalid_lifecycle', event))
    }
  }

  _acceptMessageStart(data) {
    if (this.phase !== STREAM_PHASES.AWAITING_MESSAGE_START) {
      this._throw(streamProtocolError('invalid_lifecycle', 'message_start'))
    }
    const message = data.message
    if (
      !isPlainObject(message)
      || message.type !== 'message'
      || message.role !== 'assistant'
      || typeof message.id !== 'string'
      || message.id.length === 0
      || typeof message.model !== 'string'
      || !Array.isArray(message.content)
      || message.content.length !== 0
      || (
        message.stop_reason !== undefined
        && message.stop_reason !== null
        && typeof message.stop_reason !== 'string'
      )
      || (
        message.stop_sequence !== undefined
        && message.stop_sequence !== null
        && typeof message.stop_sequence !== 'string'
      )
      || (message.usage !== undefined && !isPlainObject(message.usage))
    ) {
      this._throw(streamProtocolError('invalid_event_data', 'message_start'))
    }

    this.message = cloneValue(message)
    this.usage = message.usage === undefined ? undefined : cloneValue(message.usage)
    this.phase = STREAM_PHASES.RECEIVING_BLOCKS
    return []
  }

  _acceptBlockStart(data) {
    this._assertReceiving('content_block_start')
    if (this.openBlock !== null || this.sawMessageDelta) {
      this._throw(streamProtocolError('invalid_lifecycle', 'content_block_start'))
    }
    let index
    try {
      index = assertSafeIndex(data.index, 'content_block_start')
    } catch (error) {
      this._throw(error)
    }
    if (index !== this.nextBlockIndex) {
      this._throw(streamProtocolError('invalid_block_index', 'content_block_start', index))
    }

    try {
      validateStartBlock(data.content_block, 'content_block_start', index)
    } catch (error) {
      this._throw(error)
    }
    this.openBlock = createBlockState(index, data.content_block)
    if (this.openBlock.type === 'text') {
      this.partialContentLength += this.openBlock.text.length
    }
    return [createItemStartEvent({
      index,
      item: startItemForBlock(index, data.content_block),
    })]
  }

  _requireOpenBlock(data, event) {
    this._assertReceiving(event)
    let index
    try {
      index = assertSafeIndex(data.index, event)
    } catch (error) {
      this._throw(error)
    }
    if (this.openBlock === null || this.openBlock.index !== index) {
      this._throw(streamProtocolError('invalid_lifecycle', event, index))
    }
    return this.openBlock
  }

  _acceptBlockDelta(data) {
    const block = this._requireOpenBlock(data, 'content_block_delta')
    const delta = data.delta
    if (!isPlainObject(delta) || typeof delta.type !== 'string' || delta.type.length === 0) {
      this._throw(streamProtocolError('invalid_event_data', 'content_block_delta', block.index))
    }

    if (delta.type === 'text_delta') {
      if (block.type !== 'text' || typeof delta.text !== 'string') {
        this._throw(streamProtocolError('invalid_block_delta', 'content_block_delta', block.index))
      }
      block.text += delta.text
      this.partialContentLength += delta.text.length
      return [createItemDeltaEvent({
        index: block.index,
        delta: { kind: 'text', text: delta.text },
      })]
    }

    if (delta.type === 'thinking_delta') {
      if (
        block.type !== 'thinking'
        || block.sawSignature
        || typeof delta.thinking !== 'string'
      ) {
        this._throw(streamProtocolError('invalid_block_delta', 'content_block_delta', block.index))
      }
      block.thinking += delta.thinking
      return delta.thinking.length === 0
        ? []
        : [createItemDeltaEvent({
            index: block.index,
            delta: { kind: 'reasoning', text: delta.thinking },
          })]
    }

    if (delta.type === 'signature_delta') {
      if (block.type !== 'thinking' || typeof delta.signature !== 'string') {
        this._throw(streamProtocolError('invalid_block_delta', 'content_block_delta', block.index))
      }
      block.sawSignature = true
      block.signature += delta.signature
      return []
    }

    if (delta.type === 'input_json_delta') {
      if (block.type !== 'tool_use' || typeof delta.partial_json !== 'string') {
        this._throw(streamProtocolError('invalid_block_delta', 'content_block_delta', block.index))
      }
      block.sawInputJsonDelta = true
      block.partialJson += delta.partial_json
      return [createItemDeltaEvent({
        index: block.index,
        itemId: block.raw.id,
        delta: { kind: 'tool_arguments', text: delta.partial_json },
      })]
    }

    return [createItemDeltaEvent({
      index: block.index,
      delta: { kind: 'opaque', value: cloneValue(delta) },
    })]
  }

  _acceptBlockStop(data) {
    const block = this._requireOpenBlock(data, 'content_block_stop')
    const { block: completedBlock, item } = finalizeBlock(block)
    this.blocks.push(completedBlock)
    this.openBlock = null
    this.nextBlockIndex++
    return [createItemDoneEvent({ index: block.index, item })]
  }

  _acceptMessageDelta(data) {
    this._assertReceiving('message_delta')
    if (this.openBlock !== null) {
      this._throw(streamProtocolError('invalid_lifecycle', 'message_delta', this.openBlock.index))
    }
    if (!isPlainObject(data.delta)) {
      this._throw(streamProtocolError('invalid_event_data', 'message_delta'))
    }
    if (data.usage !== undefined && !isPlainObject(data.usage)) {
      this._throw(streamProtocolError('invalid_event_data', 'message_delta'))
    }
    if (
      Object.hasOwn(data.delta, 'stop_reason')
      && data.delta.stop_reason !== null
      && typeof data.delta.stop_reason !== 'string'
    ) {
      this._throw(streamProtocolError('invalid_event_data', 'message_delta'))
    }
    if (
      Object.hasOwn(data.delta, 'stop_sequence')
      && data.delta.stop_sequence !== null
      && typeof data.delta.stop_sequence !== 'string'
    ) {
      this._throw(streamProtocolError('invalid_event_data', 'message_delta'))
    }
    if (
      Object.hasOwn(data.delta, 'stop_details')
      && data.delta.stop_details !== null
      && !isPlainObject(data.delta.stop_details)
    ) {
      this._throw(streamProtocolError('invalid_event_data', 'message_delta'))
    }

    this.sawMessageDelta = true
    for (const field of ['stop_reason', 'stop_sequence', 'stop_details']) {
      if (Object.hasOwn(data.delta, field)) this.message[field] = cloneValue(data.delta[field])
    }

    if (data.usage === undefined) return []
    this.usage = mergeUsageSnapshot(this.usage, data.usage)
    return [createUsageEvent(normalizeAnthropicUsage(this.usage))]
  }

  _acceptMessageStop() {
    this._assertReceiving('message_stop')
    if (this.openBlock !== null || !this.sawMessageDelta) {
      this._throw(streamProtocolError(
        'invalid_lifecycle',
        'message_stop',
        this.openBlock?.index,
      ))
    }

    const raw = {
      ...cloneValue(this.message),
      content: cloneValue(this.blocks),
    }
    if (this.usage === undefined) delete raw.usage
    else raw.usage = cloneValue(this.usage)

    let result
    try {
      result = decodeAnthropicResponse(raw, {
        requestId: this.requestId,
        prefixDigest: this.prefixDigest,
      })
    } catch (error) {
      this._throw(error)
    }
    this.phase = STREAM_PHASES.COMPLETED
    return [createResultEvent(result)]
  }

  accept(frame) {
    if (this.phase === STREAM_PHASES.FAILED) throw this.failure
    if (this.phase === STREAM_PHASES.COMPLETED) {
      throw streamProtocolError('invalid_lifecycle', 'after_message_stop')
    }
    if (!isPlainObject(frame) || !isPlainObject(frame.data)) {
      this._throw(streamProtocolError('invalid_frame'))
    }

    this.frameCount++
    const namedEvent = frame.event === null || frame.event === ''
      ? null
      : frame.event
    if (namedEvent !== null && typeof namedEvent !== 'string') {
      this._throw(streamProtocolError('invalid_frame'))
    }
    const payloadType = typeof frame.data.type === 'string' ? frame.data.type : null
    if (namedEvent !== null && payloadType !== null && namedEvent !== payloadType) {
      this._throw(streamProtocolError('event_type_conflict', namedEvent))
    }
    const event = namedEvent ?? payloadType
    if (typeof event !== 'string' || event.length === 0) {
      this._throw(streamProtocolError('invalid_frame'))
    }

    if (event === 'error') {
      this._throw(createAnthropicStreamApiError(frame.data, {
        requestId: this.requestId,
        ...this.errorHeaderFields,
      }))
    }
    if (event === 'ping' || !KNOWN_EVENT_TYPES.has(event)) return []

    switch (event) {
      case 'message_start': return this._acceptMessageStart(frame.data)
      case 'content_block_start': return this._acceptBlockStart(frame.data)
      case 'content_block_delta': return this._acceptBlockDelta(frame.data)
      case 'content_block_stop': return this._acceptBlockStop(frame.data)
      case 'message_delta': return this._acceptMessageDelta(frame.data)
      case 'message_stop': return this._acceptMessageStop()
      default: return []
    }
  }

  finish() {
    if (this.phase === STREAM_PHASES.FAILED) throw this.failure
    if (this.phase === STREAM_PHASES.COMPLETED) return []

    const error = new LlmStreamIncompleteError({
      chunkCount: this.frameCount,
      partialContentLength: this.partialContentLength,
    })
    this.phase = STREAM_PHASES.FAILED
    this.failure = error
    throw error
  }
}

export function createAnthropicStreamAccumulator(options) {
  return new AnthropicStreamAccumulator(options)
}

/**
 * Create the stateful compatibility projection for one Anthropic model stream.
 *
 * The common projector owns protocol-neutral delta and tool-call accumulation;
 * this adapter supplies the Anthropic terminal response projection. Keeping the
 * projector per stream prevents tool argument state or terminal state from
 * leaking across concurrent requests.
 */
export function createAnthropicLegacyStreamProjector() {
  return createLegacyStreamProjector({
    toLegacyResponse: projectAnthropicModelResultToLegacy,
  })
}

/** Project one complete semantic Anthropic stream into the legacy event list. */
export function projectAnthropicModelStreamEventsToLegacy(events) {
  return projectLegacyStreamEvents(events, {
    toLegacyResponse: projectAnthropicModelResultToLegacy,
  })
}
