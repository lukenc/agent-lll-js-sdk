/**
 * Protocol-neutral model result primitives.
 *
 * These values describe only semantics understood by the runtime. Provider
 * wire objects and server-side tools must remain in opaque provider state or
 * metadata; they must never enter the local function execution path.
 */

export const MODEL_TERMINATION_KINDS = Object.freeze([
  'stop',
  'length',
  'local_tool_calls',
  'paused',
  'refusal',
  'incomplete',
  'failed',
  'cancelled',
  'unknown',
])

export const NORMALIZED_OUTPUT_ITEM_KINDS = Object.freeze([
  'message',
  'local_tool_call',
  'reasoning',
  'opaque',
])

export const TOOL_CALL_ERROR_CODES = Object.freeze([
  'invalid_arguments',
  'truncated_arguments',
])

const TERMINATION_KIND_SET = new Set(MODEL_TERMINATION_KINDS)
const TOOL_CALL_ERROR_CODE_SET = new Set(TOOL_CALL_ERROR_CODES)

const LEGACY_FINISH_REASONS = Object.freeze({
  stop: 'stop',
  length: 'length',
  local_tool_calls: 'tool_calls',
  paused: null,
  refusal: null,
  incomplete: null,
  failed: null,
  cancelled: null,
  unknown: null,
})

/**
 * @typedef {object} NormalizedToolCall
 * @property {string} id
 * @property {string} name
 * @property {object} arguments
 * @property {string} argumentsJson
 * @property {boolean} executable
 * @property {'invalid_arguments'|'truncated_arguments'} [errorCode]
 */

/**
 * @typedef {object} LocalToolResult
 * @property {string} callId
 * @property {string} [name]
 * @property {string|Array<object>} content
 * @property {boolean} [isError]
 */

/**
 * @typedef {object} ModelTermination
 * @property {'stop'|'length'|'local_tool_calls'|'paused'|'refusal'|'incomplete'|'failed'|'cancelled'|'unknown'} kind
 * @property {string|null} [providerReason]
 * @property {object|null} [details]
 */

/**
 * @typedef {object} NormalizedUsage
 * @property {number|null} input_tokens
 * @property {number|null} output_tokens
 * @property {number|null} cached_tokens
 * @property {number|null} reasoning_tokens
 */

/**
 * @typedef {object} ModelTurnResult
 * @property {Array<object>} items
 * @property {string} text
 * @property {NormalizedToolCall[]} toolCalls
 * @property {string} [reasoningText]
 * @property {ModelTermination} termination
 * @property {NormalizedUsage} usage
 * @property {string|null} model
 * @property {string} [responseId]
 * @property {string} [requestId]
 * @property {object} [providerState]
 * @property {object} [providerMetadata]
 */

/**
 * Construct a normalized local function call.
 *
 * `arguments` may be a JSON object or a JSON string. Valid objects are copied
 * through JSON semantics and serialized with recursively sorted object keys,
 * so structurally equivalent argument objects always produce the same
 * `argumentsJson`. Invalid, non-object, or truncated arguments become a
 * non-executable call with an explicit error code and a safe empty object.
 *
 * Provider server-tool kinds are rejected. They belong in an opaque output
 * item and cannot be normalized as a host-executable function call.
 *
 * @param {object} input
 * @returns {NormalizedToolCall}
 */
export function createNormalizedToolCall(input) {
  assertRecord(input, 'NormalizedToolCall')
  assertNonEmptyString(input.id, 'NormalizedToolCall.id')
  assertNonEmptyString(input.name, 'NormalizedToolCall.name')
  assertLocalFunctionKind(input)

  let errorCode = normalizeToolCallErrorCode(input.errorCode)
  if (input.truncated === true) errorCode = 'truncated_arguments'

  const source = Object.prototype.hasOwnProperty.call(input, 'arguments')
    ? input.arguments
    : Object.prototype.hasOwnProperty.call(input, 'argumentsJson')
      ? input.argumentsJson
      : {}

  const normalized = normalizeArguments(source)
  if (!normalized.ok && errorCode === undefined) errorCode = 'invalid_arguments'
  if (input.executable === false && errorCode === undefined) errorCode = 'invalid_arguments'

  const args = normalized.ok ? normalized.value : {}
  const call = {
    id: input.id,
    name: input.name,
    arguments: args,
    argumentsJson: deterministicJson(args),
    executable: errorCode === undefined,
  }
  if (errorCode !== undefined) call.errorCode = errorCode
  return call
}

/**
 * Construct a local tool result paired to a normalized local call.
 *
 * @param {object} input
 * @returns {LocalToolResult}
 */
export function createLocalToolResult(input) {
  assertRecord(input, 'LocalToolResult')
  assertNonEmptyString(input.callId, 'LocalToolResult.callId')
  if (input.name !== undefined) assertNonEmptyString(input.name, 'LocalToolResult.name')
  assertModelContent(input.content, 'LocalToolResult.content')
  if (input.isError !== undefined && typeof input.isError !== 'boolean') {
    throw new TypeError('LocalToolResult.isError must be a boolean')
  }

  const result = {
    callId: input.callId,
    content: cloneData(input.content, 'LocalToolResult.content'),
  }
  if (input.name !== undefined) result.name = input.name
  if (input.isError !== undefined) result.isError = input.isError
  return result
}

/**
 * Construct one normalized output item. Only `local_tool_call` items contain a
 * NormalizedToolCall. Opaque items deliberately discard unrelated `call`
 * properties, and unknown/server item kinds are rejected.
 *
 * @param {object} input
 * @returns {object}
 */
export function createNormalizedOutputItem(input) {
  assertRecord(input, 'NormalizedOutputItem')

  switch (input.kind) {
    case 'message': {
      if (input.role !== 'assistant') {
        throw new TypeError('NormalizedOutputItem message role must be "assistant"')
      }
      assertModelContent(input.content, 'NormalizedOutputItem.content')
      const item = {
        kind: 'message',
        role: 'assistant',
        content: cloneData(input.content, 'NormalizedOutputItem.content'),
      }
      copyOptionalString(input, item, 'id', 'NormalizedOutputItem.id')
      copyOptionalString(input, item, 'status', 'NormalizedOutputItem.status')
      return item
    }

    case 'local_tool_call': {
      const call = createNormalizedToolCall(input.call)
      const item = { kind: 'local_tool_call', call }
      copyOptionalString(input, item, 'id', 'NormalizedOutputItem.id')
      copyOptionalString(input, item, 'status', 'NormalizedOutputItem.status')
      return item
    }

    case 'reasoning': {
      const item = { kind: 'reasoning' }
      if (input.text !== undefined) {
        if (typeof input.text !== 'string') {
          throw new TypeError('NormalizedOutputItem.text must be a string')
        }
        item.text = input.text
      }
      copyOptionalString(input, item, 'id', 'NormalizedOutputItem.id')
      copyOptionalString(input, item, 'status', 'NormalizedOutputItem.status')
      return item
    }

    case 'opaque': {
      assertNonEmptyString(input.protocol, 'NormalizedOutputItem.protocol')
      assertNonEmptyString(input.reference, 'NormalizedOutputItem.reference')
      return {
        kind: 'opaque',
        protocol: input.protocol,
        reference: input.reference,
      }
    }

    default:
      throw new TypeError(
        `NormalizedOutputItem.kind must be one of: ${NORMALIZED_OUTPUT_ITEM_KINDS.join(', ')}`
      )
  }
}

/**
 * Construct a normalized termination value.
 *
 * @param {object|string} input
 * @returns {ModelTermination}
 */
export function createModelTermination(input) {
  const source = typeof input === 'string' ? { kind: input } : input
  assertRecord(source, 'ModelTermination')
  if (!TERMINATION_KIND_SET.has(source.kind)) {
    throw new TypeError(
      `ModelTermination.kind must be one of: ${MODEL_TERMINATION_KINDS.join(', ')}`
    )
  }
  if (
    source.providerReason !== undefined &&
    source.providerReason !== null &&
    typeof source.providerReason !== 'string'
  ) {
    throw new TypeError('ModelTermination.providerReason must be a string or null')
  }
  if (
    source.details !== undefined &&
    source.details !== null &&
    !isRecord(source.details)
  ) {
    throw new TypeError('ModelTermination.details must be an object or null')
  }

  const termination = { kind: source.kind }
  if (source.providerReason !== undefined) termination.providerReason = source.providerReason
  if (source.details !== undefined) {
    termination.details = source.details === null
      ? null
      : cloneData(source.details, 'ModelTermination.details')
  }
  return termination
}

/**
 * Lossy compatibility mapping to OpenAI-style `finish_reason`.
 * Paused, refused, failed, cancelled, incomplete, and unknown provider states
 * intentionally map to null so callers cannot mistake them for local calls.
 *
 * @param {ModelTermination|string} termination
 * @returns {'stop'|'length'|'tool_calls'|null}
 */
export function toLegacyFinishReason(termination) {
  const kind = typeof termination === 'string' ? termination : termination?.kind
  if (!TERMINATION_KIND_SET.has(kind)) {
    throw new TypeError(
      `ModelTermination.kind must be one of: ${MODEL_TERMINATION_KINDS.join(', ')}`
    )
  }
  return LEGACY_FINISH_REASONS[kind]
}

/** Alias with the direction spelled out for adapter call sites. */
export const terminationToLegacyFinishReason = toLegacyFinishReason

/**
 * Construct the protocol-neutral usage shape. Missing values are null; zero is
 * retained. Token counts must be finite, non-negative numbers.
 *
 * @param {object|null|undefined} [input]
 * @returns {NormalizedUsage}
 */
export function createNormalizedUsage(input = {}) {
  if (input == null) input = {}
  assertRecord(input, 'NormalizedUsage')
  return {
    input_tokens: normalizeTokenCount(input.input_tokens, 'NormalizedUsage.input_tokens'),
    output_tokens: normalizeTokenCount(input.output_tokens, 'NormalizedUsage.output_tokens'),
    cached_tokens: normalizeTokenCount(input.cached_tokens, 'NormalizedUsage.cached_tokens'),
    reasoning_tokens: normalizeTokenCount(input.reasoning_tokens, 'NormalizedUsage.reasoning_tokens'),
  }
}

/**
 * Construct a protocol-neutral completed model turn.
 *
 * `toolCalls` is a projection of `items`, not an independent state source. If
 * callers provide both, they must agree exactly. If callers provide only
 * `toolCalls`, corresponding ordered local-tool items are created. Opaque and
 * server-like output items therefore cannot enter the executable projection.
 *
 * @param {object} input
 * @returns {ModelTurnResult}
 */
export function createModelTurnResult(input) {
  assertRecord(input, 'ModelTurnResult')
  if (input.termination === undefined) {
    throw new TypeError('ModelTurnResult.termination is required')
  }

  const hasItems = Object.prototype.hasOwnProperty.call(input, 'items')
  if (hasItems && !Array.isArray(input.items)) {
    throw new TypeError('ModelTurnResult.items must be an array')
  }
  if (input.toolCalls !== undefined && !Array.isArray(input.toolCalls)) {
    throw new TypeError('ModelTurnResult.toolCalls must be an array')
  }

  let items = (input.items ?? []).map(createNormalizedOutputItem)
  const suppliedCalls = input.toolCalls?.map(createNormalizedToolCall)

  if (!hasItems && suppliedCalls) {
    items = suppliedCalls.map(call => ({ kind: 'local_tool_call', call }))
  }

  const toolCalls = items
    .filter(item => item.kind === 'local_tool_call')
    .map(item => item.call)

  if (hasItems && suppliedCalls && !sameToolCalls(toolCalls, suppliedCalls)) {
    throw new TypeError('ModelTurnResult.toolCalls must match local_tool_call items')
  }

  const text = input.text === undefined ? textFromItems(items) : input.text
  if (typeof text !== 'string') throw new TypeError('ModelTurnResult.text must be a string')

  const result = {
    items,
    text,
    toolCalls,
    termination: createModelTermination(input.termination),
    usage: createNormalizedUsage(input.usage),
    model: normalizeNullableString(input.model, 'ModelTurnResult.model'),
  }

  const reasoningText = input.reasoningText === undefined
    ? reasoningFromItems(items)
    : input.reasoningText
  if (reasoningText !== undefined) {
    if (typeof reasoningText !== 'string') {
      throw new TypeError('ModelTurnResult.reasoningText must be a string')
    }
    result.reasoningText = reasoningText
  }

  copyOptionalString(input, result, 'responseId', 'ModelTurnResult.responseId')
  copyOptionalString(input, result, 'requestId', 'ModelTurnResult.requestId')

  if (input.providerState !== undefined) {
    assertRecord(input.providerState, 'ModelTurnResult.providerState')
    result.providerState = input.providerState
  }
  if (input.providerMetadata !== undefined) {
    assertRecord(input.providerMetadata, 'ModelTurnResult.providerMetadata')
    result.providerMetadata = input.providerMetadata
  }

  return result
}

/**
 * Return executable local calls only when the normalized turn termination says
 * the host should enter a local tool loop. Opaque items are never considered.
 *
 * @param {ModelTurnResult} result
 * @returns {NormalizedToolCall[]}
 */
export function getExecutableLocalToolCalls(result) {
  if (result?.termination?.kind !== 'local_tool_calls' || !Array.isArray(result.items)) {
    return []
  }
  return result.items
    .filter(item => item?.kind === 'local_tool_call' && item.call?.executable === true)
    .map(item => item.call)
}

/** @param {ModelTurnResult} result */
export function hasExecutableLocalToolCalls(result) {
  return getExecutableLocalToolCalls(result).length > 0
}

function assertLocalFunctionKind(input) {
  if (
    input.kind !== undefined &&
    input.kind !== 'local_tool_call' &&
    input.kind !== 'local_function'
  ) {
    throw new TypeError('NormalizedToolCall cannot represent a non-local tool kind')
  }
  if (
    input.type !== undefined &&
    input.type !== 'function' &&
    input.type !== 'local_function'
  ) {
    throw new TypeError('NormalizedToolCall cannot represent a non-local tool type')
  }
}

function normalizeToolCallErrorCode(value) {
  if (value === undefined || value === null) return undefined
  if (!TOOL_CALL_ERROR_CODE_SET.has(value)) {
    throw new TypeError(`NormalizedToolCall.errorCode must be one of: ${TOOL_CALL_ERROR_CODES.join(', ')}`)
  }
  return value
}

function normalizeArguments(source) {
  let value = source
  if (typeof source === 'string') {
    try {
      value = JSON.parse(source)
    } catch {
      return { ok: false }
    }
  }
  if (!isRecord(value)) return { ok: false }
  try {
    const json = JSON.stringify(value)
    if (json === undefined) return { ok: false }
    const parsed = JSON.parse(json)
    if (!isRecord(parsed)) return { ok: false }
    return { ok: true, value: sortJsonValue(parsed) }
  } catch {
    return { ok: false }
  }
}

function deterministicJson(value) {
  return JSON.stringify(sortJsonValue(value))
}

function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map(key => [key, sortJsonValue(value[key])])
  )
}

function normalizeTokenCount(value, name) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a finite non-negative number or null`)
  }
  return Object.is(value, -0) ? 0 : value
}

function normalizeNullableString(value, name) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string or null`)
  return value
}

function textFromItems(items) {
  let text = ''
  for (const item of items) {
    if (item.kind !== 'message') continue
    if (typeof item.content === 'string') {
      text += item.content
      continue
    }
    for (const part of item.content) {
      if (part?.kind === 'text' && typeof part.text === 'string') text += part.text
    }
  }
  return text
}

function reasoningFromItems(items) {
  let sawReasoning = false
  let text = ''
  for (const item of items) {
    if (item.kind !== 'reasoning') continue
    sawReasoning = true
    if (typeof item.text === 'string') text += item.text
  }
  return sawReasoning ? text : undefined
}

function sameToolCalls(left, right) {
  if (left.length !== right.length) return false
  return left.every((call, index) => {
    const other = right[index]
    return call.id === other.id &&
      call.name === other.name &&
      call.argumentsJson === other.argumentsJson &&
      call.executable === other.executable &&
      call.errorCode === other.errorCode
  })
}

function assertModelContent(value, name) {
  if (typeof value === 'string') return
  if (!Array.isArray(value)) throw new TypeError(`${name} must be a string or an array`)
  for (const part of value) {
    if (!isRecord(part)) throw new TypeError(`${name} parts must be objects`)
  }
}

function copyOptionalString(source, target, key, name) {
  if (source[key] === undefined) return
  if (typeof source[key] !== 'string') throw new TypeError(`${name} must be a string`)
  target[key] = source[key]
}

function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`)
  }
}

function assertRecord(value, name) {
  if (!isRecord(value)) throw new TypeError(`${name} must be an object`)
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cloneData(value, name, seen = new Map()) {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) throw new TypeError(`${name} must not contain cycles`)
  seen.set(value, true)
  try {
    if (Array.isArray(value)) return value.map(item => cloneData(item, name, seen))
    return Object.fromEntries(
      Object.keys(value).map(key => [key, cloneData(value[key], name, seen)])
    )
  } finally {
    seen.delete(value)
  }
}
