import {
  createItemDeltaEvent,
  createItemDoneEvent,
  createItemStartEvent,
  createLegacyStreamProjector,
  createResultEvent,
  createUsageEvent,
  projectLegacyStreamEvents,
} from '../../model-io/stream-events.js'
import { LlmStreamIncompleteError } from '../openai-chat-completions.js'
import { createOpenAIResponsesStreamApiError } from './errors.js'
import {
  decodeOpenAIResponsesResponse,
  normalizeOpenAIResponsesOutputItem,
  normalizeOpenAIResponsesUsage,
  projectOpenAIResponsesModelResultToLegacy,
} from './response.js'

const PROTOCOL = 'openai-responses'

/**
 * OpenAI Responses named SSE event families. Unknown named events remain
 * parseable so forward-compatible extensions can be ignored, but malformed
 * known events fail instead of being swallowed.
 */
export const OPENAI_RESPONSES_SSE_EVENT_TYPES = Object.freeze([
  'response.created',
  'response.in_progress',
  'response.queued',
  'response.completed',
  'response.incomplete',
  'response.failed',
  'response.cancelled',
  'response.output_item.added',
  'response.output_item.done',
  'response.content_part.added',
  'response.content_part.done',
  'response.output_text.delta',
  'response.output_text.done',
  'response.output_text.annotation.added',
  'response.refusal.delta',
  'response.refusal.done',
  'response.function_call_arguments.delta',
  'response.function_call_arguments.done',
  'response.reasoning_summary_part.added',
  'response.reasoning_summary_part.done',
  'response.reasoning_summary_text.delta',
  'response.reasoning_summary_text.done',
  'response.reasoning_text.delta',
  'response.reasoning_text.done',
  'response.custom_tool_call_input.delta',
  'response.custom_tool_call_input.done',
  'response.web_search_call.in_progress',
  'response.web_search_call.searching',
  'response.web_search_call.completed',
  'response.file_search_call.in_progress',
  'response.file_search_call.searching',
  'response.file_search_call.completed',
  'response.code_interpreter_call.in_progress',
  'response.code_interpreter_call.interpreting',
  'response.code_interpreter_call.completed',
  'response.code_interpreter_call_code.delta',
  'response.code_interpreter_call_code.done',
  'response.image_generation_call.in_progress',
  'response.image_generation_call.generating',
  'response.image_generation_call.partial_image',
  'response.image_generation_call.completed',
  'response.mcp_call.in_progress',
  'response.mcp_call.completed',
  'response.mcp_call.failed',
  'response.mcp_list_tools.in_progress',
  'response.mcp_list_tools.completed',
  'response.mcp_list_tools.failed',
  'response.audio.delta',
  'response.audio.done',
  'response.audio.transcript.delta',
  'response.audio.transcript.done',
  'error',
])

const KNOWN_EVENT_TYPES = new Set(OPENAI_RESPONSES_SSE_EVENT_TYPES)
const TERMINAL_EVENTS = Object.freeze({
  'response.completed': 'completed',
  'response.incomplete': 'incomplete',
  'response.failed': 'failed',
  'response.cancelled': 'cancelled',
})

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function cloneValue(value) {
  return structuredClone(value)
}

function protocolError(code, knownEvent, message) {
  const error = new TypeError(
    message ?? (
      code === 'event_type_conflict'
        ? 'OpenAI Responses SSE event name conflicts with its JSON payload type'
        : 'OpenAI Responses SSE event contains malformed JSON data'
    ),
  )
  error.name = 'OpenAIResponsesSseProtocolError'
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

function parseFrame(event, dataText) {
  const trimmed = dataText.trim()
  if (
    trimmed === '[DONE]'
    && (event === null || event === '' || event === 'done')
  ) {
    return null
  }

  let data
  try {
    data = JSON.parse(dataText)
  } catch {
    const safeKnownEvent = knownEvent(event)
    if (event !== null && event !== '' && safeKnownEvent === undefined) return null
    throw protocolError('malformed_event_data', safeKnownEvent)
  }

  const payloadType = (
    isPlainObject(data)
    && typeof data.type === 'string'
  )
    ? data.type
    : null

  if (event !== null && event !== '' && payloadType !== null && event !== payloadType) {
    throw protocolError(
      'event_type_conflict',
      knownEvent(event) ?? knownEvent(payloadType),
    )
  }

  const normalizedEvent = event === null || event === '' ? null : event
  const safeKnownEvent = knownEvent(normalizedEvent ?? payloadType)
  if (
    safeKnownEvent !== undefined
    && (normalizedEvent === null ? payloadType !== safeKnownEvent : normalizedEvent !== safeKnownEvent)
  ) {
    throw protocolError('malformed_event_data', safeKnownEvent)
  }
  if (
    normalizedEvent !== null
    && payloadType === null
    && safeKnownEvent !== undefined
  ) {
    throw protocolError('malformed_event_data', safeKnownEvent)
  }

  return { event: normalizedEvent, data }
}

/**
 * Parse one transport-decoded named SSE frame through the same JSON and
 * event-name validation used by the incremental accumulator.
 */
export function parseOpenAIResponsesSseFrame(frame) {
  if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
    throw new TypeError('OpenAI Responses SSE frame must be a plain object')
  }
  const event = frame.event === null || frame.event === ''
    ? null
    : frame.event
  if (event !== null && typeof event !== 'string') {
    throw new TypeError('OpenAI Responses SSE frame event must be a string or null')
  }
  if (typeof frame.data !== 'string') {
    throw new TypeError('OpenAI Responses SSE frame data must be a string')
  }
  return parseFrame(event, frame.data)
}

const STREAM_PHASES = Object.freeze({
  AWAITING_RESPONSE: 'awaiting_response',
  STREAMING: 'streaming',
  COMPLETED: 'completed',
  FAILED: 'failed',
})

function streamProtocolError(code, event, index) {
  const messages = {
    invalid_frame: 'OpenAI Responses stream frame is malformed',
    invalid_lifecycle: 'OpenAI Responses stream event violates the response lifecycle',
    invalid_index: 'OpenAI Responses stream output index is invalid',
    invalid_event_data: 'OpenAI Responses stream event data is malformed',
    invalid_delta: 'OpenAI Responses stream item delta is invalid',
    event_type_conflict: 'OpenAI Responses stream event name conflicts with its payload type',
  }
  const error = new TypeError(messages[code] ?? 'OpenAI Responses stream protocol error')
  error.name = 'OpenAIResponsesStreamProtocolError'
  error.protocol = PROTOCOL
  error.code = code
  if (typeof event === 'string' && event.length > 0) error.event = event
  if (Number.isSafeInteger(index) && index >= 0) error.index = index
  return error
}

function assertSafeIndex(value, event) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw streamProtocolError('invalid_index', event)
  }
  return value
}

function validateStartItem(item, event, index) {
  if (!isPlainObject(item) || typeof item.type !== 'string' || item.type.length === 0) {
    throw streamProtocolError('invalid_event_data', event, index)
  }
  if (item.type === 'function_call') {
    if (
      typeof item.call_id !== 'string'
      || item.call_id.length === 0
      || typeof item.name !== 'string'
      || item.name.length === 0
      || (item.arguments !== undefined && typeof item.arguments !== 'string')
    ) {
      throw streamProtocolError('invalid_event_data', event, index)
    }
  } else if (item.type === 'message') {
    if (
      item.role !== undefined
      && typeof item.role !== 'string'
    ) {
      throw streamProtocolError('invalid_event_data', event, index)
    }
    if (item.content !== undefined && !Array.isArray(item.content)) {
      throw streamProtocolError('invalid_event_data', event, index)
    }
  } else if (item.type === 'reasoning') {
    if (item.summary !== undefined && !Array.isArray(item.summary)) {
      throw streamProtocolError('invalid_event_data', event, index)
    }
    if (item.content !== undefined && !Array.isArray(item.content)) {
      throw streamProtocolError('invalid_event_data', event, index)
    }
  }
}

function startItemForRaw(index, item) {
  if (item.type === 'message') {
    return { kind: 'message', role: 'assistant' }
  }
  if (item.type === 'function_call') {
    return {
      kind: 'local_tool_call',
      call: {
        id: item.call_id,
        name: item.name,
        argumentsJson: '',
      },
    }
  }
  if (item.type === 'reasoning') return { kind: 'reasoning' }
  return {
    kind: 'opaque',
    protocol: PROTOCOL,
    reference: `output:${index}`,
  }
}

function createItemState(index, item) {
  return {
    index,
    type: item.type,
    raw: cloneValue(item),
    itemId: typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined,
    callId: item.type === 'function_call' ? item.call_id : undefined,
    text: '',
    arguments: item.type === 'function_call' && typeof item.arguments === 'string'
      ? item.arguments
      : '',
    sawArgumentsDelta: false,
  }
}

/**
 * Strict OpenAI Responses stream lifecycle accumulator.
 *
 * It consumes already-decoded SSE frames and emits only protocol-neutral
 * ModelStreamEvent values. Terminal response events are the sole successful
 * completion signal.
 */
export class OpenAIResponsesStreamAccumulator {
  constructor({ requestId, errorHeaderFields } = {}) {
    this.requestId = requestId
    this.errorHeaderFields = isPlainObject(errorHeaderFields)
      ? { ...errorHeaderFields }
      : {}
    this.phase = STREAM_PHASES.AWAITING_RESPONSE
    this.started = false
    this.openItems = new Map()
    this.doneItems = new Map()
    this.frameCount = 0
    this.partialContentLength = 0
    this.failure = null
  }

  _throw(error) {
    this.phase = STREAM_PHASES.FAILED
    this.failure = error
    throw error
  }

  _requireStarted(event) {
    if (!this.started || this.phase !== STREAM_PHASES.STREAMING) {
      this._throw(streamProtocolError('invalid_lifecycle', event))
    }
  }

  _acceptStart(data, event) {
    if (this.started || this.phase !== STREAM_PHASES.AWAITING_RESPONSE) {
      this._throw(streamProtocolError('invalid_lifecycle', event))
    }
    if (!isPlainObject(data.response)) {
      this._throw(streamProtocolError('invalid_event_data', event))
    }
    if (data.response.output !== undefined && !Array.isArray(data.response.output)) {
      this._throw(streamProtocolError('invalid_event_data', event))
    }
    this.started = true
    this.phase = STREAM_PHASES.STREAMING
    return []
  }

  _acceptProgress(data, event) {
    if (!isPlainObject(data.response)) {
      this._throw(streamProtocolError('invalid_event_data', event))
    }
    if (!this.started) {
      if (this.phase !== STREAM_PHASES.AWAITING_RESPONSE) {
        this._throw(streamProtocolError('invalid_lifecycle', event))
      }
      this.started = true
      this.phase = STREAM_PHASES.STREAMING
    }
    return []
  }

  _acceptItemAdded(data) {
    this._requireStarted('response.output_item.added')
    let index
    try {
      index = assertSafeIndex(data.output_index, 'response.output_item.added')
    } catch (error) {
      this._throw(error)
    }
    if (this.openItems.has(index) || this.doneItems.has(index)) {
      this._throw(streamProtocolError('invalid_lifecycle', 'response.output_item.added', index))
    }
    try {
      validateStartItem(data.item, 'response.output_item.added', index)
    } catch (error) {
      this._throw(error)
    }
    const state = createItemState(index, data.item)
    this.openItems.set(index, state)
    return [createItemStartEvent({
      index,
      item: startItemForRaw(index, data.item),
    })]
  }

  _requireOpenItem(data, event, expectedType) {
    this._requireStarted(event)
    let index
    try {
      index = assertSafeIndex(data.output_index, event)
    } catch (error) {
      this._throw(error)
    }
    const state = this.openItems.get(index)
    if (state === undefined) {
      this._throw(streamProtocolError('invalid_lifecycle', event, index))
    }
    if (expectedType !== undefined && state.type !== expectedType) {
      this._throw(streamProtocolError('invalid_delta', event, index))
    }
    return state
  }

  _appendTextDelta(data, event) {
    const state = this._requireOpenItem(data, event, 'message')
    if (typeof data.delta !== 'string') {
      this._throw(streamProtocolError('invalid_event_data', event, state.index))
    }
    state.text += data.delta
    this.partialContentLength += data.delta.length
    return [createItemDeltaEvent({
      index: state.index,
      delta: { kind: 'text', text: data.delta },
    })]
  }

  _appendReasoningDelta(data, event) {
    const state = this._requireOpenItem(data, event, 'reasoning')
    if (typeof data.delta !== 'string') {
      this._throw(streamProtocolError('invalid_event_data', event, state.index))
    }
    state.text += data.delta
    return [createItemDeltaEvent({
      index: state.index,
      delta: { kind: 'reasoning', text: data.delta },
    })]
  }

  _appendToolArgumentsDelta(data) {
    const event = 'response.function_call_arguments.delta'
    const state = this._requireOpenItem(data, event, 'function_call')
    if (typeof data.delta !== 'string') {
      this._throw(streamProtocolError('invalid_event_data', event, state.index))
    }
    state.sawArgumentsDelta = true
    state.arguments += data.delta
    return [createItemDeltaEvent({
      index: state.index,
      itemId: state.callId,
      delta: { kind: 'tool_arguments', text: data.delta },
    })]
  }

  _acceptItemDone(data) {
    this._requireStarted('response.output_item.done')
    let index
    try {
      index = assertSafeIndex(data.output_index, 'response.output_item.done')
    } catch (error) {
      this._throw(error)
    }
    const state = this.openItems.get(index)
    if (state === undefined) {
      this._throw(streamProtocolError('invalid_lifecycle', 'response.output_item.done', index))
    }
    if (!isPlainObject(data.item) || typeof data.item.type !== 'string') {
      this._throw(streamProtocolError('invalid_event_data', 'response.output_item.done', index))
    }
    if (data.item.type !== state.type) {
      this._throw(streamProtocolError('invalid_event_data', 'response.output_item.done', index))
    }

    const rawItem = cloneValue(data.item)
    if (state.type === 'function_call' && typeof rawItem.arguments !== 'string') {
      rawItem.arguments = state.arguments
    }
    if (state.type === 'message' && !Array.isArray(rawItem.content)) {
      rawItem.content = [{ type: 'output_text', text: state.text }]
    }
    if (
      state.type === 'reasoning'
      && rawItem.summary === undefined
      && rawItem.content === undefined
      && state.text.length > 0
    ) {
      rawItem.summary = [{ type: 'summary_text', text: state.text }]
    }
    if (
      state.type === 'function_call'
      && typeof rawItem.arguments === 'string'
      && state.sawArgumentsDelta
      && rawItem.arguments.length === 0
      && state.arguments.length > 0
    ) {
      rawItem.arguments = state.arguments
    }

    const decoded = normalizeOpenAIResponsesOutputItem(rawItem, index)
    this.openItems.delete(index)
    this.doneItems.set(index, rawItem)
    return [createItemDoneEvent({ index, item: decoded.item })]
  }

  _acceptTerminal(data, event) {
    this._requireStarted(event)
    if (!isPlainObject(data.response)) {
      this._throw(streamProtocolError('invalid_event_data', event))
    }
    if (this.openItems.size > 0) {
      const [firstIndex] = this.openItems.keys()
      this._throw(streamProtocolError('invalid_lifecycle', event, firstIndex))
    }

    const rawResponse = cloneValue(data.response)
    if (!Array.isArray(rawResponse.output) && this.doneItems.size > 0) {
      rawResponse.output = [...this.doneItems.entries()]
        .sort((left, right) => left[0] - right[0])
        .map(([, item]) => cloneValue(item))
    }
    if (typeof rawResponse.status !== 'string') {
      rawResponse.status = TERMINAL_EVENTS[event]
    }

    let result
    try {
      result = decodeOpenAIResponsesResponse(rawResponse, {
        requestId: this.requestId,
      })
    } catch (error) {
      this._throw(error)
    }
    this.phase = STREAM_PHASES.COMPLETED
    const events = []
    if (Object.hasOwn(rawResponse, 'usage') && rawResponse.usage !== undefined && rawResponse.usage !== null) {
      events.push(createUsageEvent(normalizeOpenAIResponsesUsage(rawResponse.usage)))
    }
    events.push(createResultEvent(result))
    return events
  }

  accept(frame) {
    if (this.phase === STREAM_PHASES.FAILED) throw this.failure
    if (this.phase === STREAM_PHASES.COMPLETED) {
      throw streamProtocolError('invalid_lifecycle', 'after_terminal_event')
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
      this._throw(createOpenAIResponsesStreamApiError(frame.data, {
        requestId: this.requestId,
        ...this.errorHeaderFields,
      }))
    }
    if (!KNOWN_EVENT_TYPES.has(event)) return []
    if (TERMINAL_EVENTS[event] !== undefined) {
      return this._acceptTerminal(frame.data, event)
    }

    switch (event) {
      case 'response.created':
        return this._acceptStart(frame.data, event)
      case 'response.in_progress':
      case 'response.queued':
        return this._acceptProgress(frame.data, event)
      case 'response.output_item.added':
        return this._acceptItemAdded(frame.data)
      case 'response.output_item.done':
        return this._acceptItemDone(frame.data)
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        return this._appendTextDelta(frame.data, event)
      case 'response.function_call_arguments.delta':
        return this._appendToolArgumentsDelta(frame.data)
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        return this._appendReasoningDelta(frame.data, event)
      default:
        return []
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

export function createOpenAIResponsesStreamAccumulator(options) {
  return new OpenAIResponsesStreamAccumulator(options)
}

/**
 * Create the stateful compatibility projection for one Responses model stream.
 */
export function createOpenAIResponsesLegacyStreamProjector() {
  return createLegacyStreamProjector({
    toLegacyResponse: projectOpenAIResponsesModelResultToLegacy,
  })
}

/** Project one complete semantic Responses stream into the legacy event list. */
export function projectOpenAIResponsesModelStreamEventsToLegacy(events) {
  return projectLegacyStreamEvents(events, {
    toLegacyResponse: projectOpenAIResponsesModelResultToLegacy,
  })
}
