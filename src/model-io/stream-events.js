export const MODEL_STREAM_EVENT_TYPES = Object.freeze([
  'item.start',
  'item.delta',
  'item.done',
  'usage',
  'result',
])

export const MODEL_ITEM_DELTA_KINDS = Object.freeze([
  'text',
  'reasoning',
  'tool_arguments',
  'opaque',
])

const EVENT_TYPE_SET = new Set(MODEL_STREAM_EVENT_TYPES)
const DELTA_KIND_SET = new Set(MODEL_ITEM_DELTA_KINDS)

function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertRecord(value, label) {
  if (!isRecord(value)) throw new TypeError(`${label} must be a plain object`)
}

function assertIndex(index) {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new TypeError('modelStreamEvent.index must be a non-negative safe integer')
  }
}

function assertOptionalItemId(itemId) {
  if (itemId !== undefined && (typeof itemId !== 'string' || itemId.length === 0)) {
    throw new TypeError('modelStreamEvent.itemId must be a non-empty string when provided')
  }
}

function assertDelta(delta) {
  assertRecord(delta, 'modelStreamEvent.delta')
  if (!DELTA_KIND_SET.has(delta.kind)) {
    throw new TypeError(
      `modelStreamEvent.delta.kind must be one of ${MODEL_ITEM_DELTA_KINDS.join(', ')}`
    )
  }

  if (delta.kind === 'opaque') {
    if (!Object.hasOwn(delta, 'value')) {
      throw new TypeError('opaque modelStreamEvent.delta must include value')
    }
    return
  }

  if (typeof delta.text !== 'string') {
    throw new TypeError(`${delta.kind} modelStreamEvent.delta.text must be a string`)
  }
}

/**
 * Validates one protocol-neutral stream event without interpreting provider data.
 * The event itself is returned so callers can validate at adapter boundaries.
 */
export function validateModelStreamEvent(event) {
  assertRecord(event, 'modelStreamEvent')
  if (!EVENT_TYPE_SET.has(event.type)) {
    throw new TypeError(
      `modelStreamEvent.type must be one of ${MODEL_STREAM_EVENT_TYPES.join(', ')}`
    )
  }

  if (event.type === 'item.start' || event.type === 'item.done') {
    assertIndex(event.index)
    assertRecord(event.item, 'modelStreamEvent.item')
  } else if (event.type === 'item.delta') {
    assertIndex(event.index)
    assertOptionalItemId(event.itemId)
    assertDelta(event.delta)
  } else if (event.type === 'usage') {
    assertRecord(event.usage, 'modelStreamEvent.usage')
  } else {
    assertRecord(event.result, 'modelStreamEvent.result')
  }

  return event
}

export function createItemStartEvent({ index, item } = {}) {
  return validateModelStreamEvent({ type: 'item.start', index, item })
}

export function createItemDeltaEvent({ index, itemId, delta } = {}) {
  const event = { type: 'item.delta', index, delta }
  if (itemId !== undefined) event.itemId = itemId
  return validateModelStreamEvent(event)
}

export function createItemDoneEvent({ index, item } = {}) {
  return validateModelStreamEvent({ type: 'item.done', index, item })
}

export function createUsageEvent(usage) {
  return validateModelStreamEvent({ type: 'usage', usage })
}

export function createResultEvent(result) {
  return validateModelStreamEvent({ type: 'result', result })
}

function callFromItem(item, previous = null) {
  if (item?.kind !== 'local_tool_call' || !isRecord(item.call)) return null
  const call = item.call
  return {
    id: typeof call.id === 'string' ? call.id : (previous?.id ?? ''),
    type: 'function',
    name: typeof call.name === 'string' ? call.name : (previous?.name ?? ''),
    arguments: typeof call.argumentsJson === 'string'
      ? call.argumentsJson
      : (previous?.arguments ?? ''),
  }
}

function callSignature(call) {
  return JSON.stringify([call.id, call.type, call.name, call.arguments])
}

/**
 * Creates the stateful compatibility boundary used by a single model stream.
 *
 * `toLegacyResponse` belongs to the selected protocol adapter. Keeping it as a
 * callback prevents this common layer from inspecting provider state or wire
 * response shapes.
 */
export function createLegacyStreamProjector({ toLegacyResponse } = {}) {
  if (typeof toLegacyResponse !== 'function') {
    throw new TypeError('toLegacyResponse must be a function')
  }

  const toolCalls = new Map()
  let resultProjected = false

  function project(event) {
    validateModelStreamEvent(event)

    if (resultProjected) {
      throw new TypeError('model stream events must end after their single result event')
    }

    if (event.type === 'item.start') {
      const call = callFromItem(event.item)
      if (call) toolCalls.set(event.index, { call, emittedSignature: null })
      return []
    }

    if (event.type === 'item.delta') {
      const { delta } = event
      if (delta.kind === 'text') {
        return delta.text ? [{ type: 'delta', content: delta.text }] : []
      }
      if (delta.kind === 'reasoning') {
        return delta.text ? [{ type: 'reasoning', content: delta.text }] : []
      }
      if (delta.kind === 'opaque') return []

      const current = toolCalls.get(event.index) ?? {
        call: {
          id: event.itemId ?? '',
          type: 'function',
          name: '',
          arguments: '',
        },
        emittedSignature: null,
      }
      if (!current.call.id && event.itemId) current.call.id = event.itemId
      current.call.arguments += delta.text
      current.emittedSignature = callSignature(current.call)
      toolCalls.set(event.index, current)
      return [{ type: 'tool_call', index: event.index, toolCall: { ...current.call } }]
    }

    if (event.type === 'item.done') {
      const current = toolCalls.get(event.index) ?? null
      const call = callFromItem(event.item, current?.call)
      if (!call) return []

      const signature = callSignature(call)
      toolCalls.set(event.index, { call, emittedSignature: signature })
      if (current?.emittedSignature === signature) return []
      return [{ type: 'tool_call', index: event.index, toolCall: { ...call } }]
    }

    if (event.type === 'usage') {
      return [{ type: 'usage', usage: event.usage }]
    }

    resultProjected = true
    return [{ type: 'done', response: toLegacyResponse(event.result) }]
  }

  function finish() {
    if (!resultProjected) {
      throw new TypeError('model stream ended without its required result event')
    }
  }

  return Object.freeze({ project, finish })
}

/**
 * Projects a complete synchronous event sequence. Lifecycle-only and opaque
 * events are intentionally absent from the returned legacy event list.
 */
export function projectLegacyStreamEvents(events, options) {
  if (events == null || typeof events[Symbol.iterator] !== 'function') {
    throw new TypeError('events must be iterable')
  }

  const projector = createLegacyStreamProjector(options)
  const projected = []
  for (const event of events) projected.push(...projector.project(event))
  projector.finish()
  return projected
}
