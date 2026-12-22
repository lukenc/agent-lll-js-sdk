import { attachModelTurn } from '../../model-io/attach-turn.js'
import {
  createModelTermination,
  createModelTurnResult,
  createNormalizedToolCall,
  createNormalizedUsage,
  toLegacyFinishReason,
} from '../../model-io/model-result.js'
import {
  cloneProviderState,
  createProviderState,
} from '../../model-io/provider-state.js'
import { LlmProtocolAdaptationError } from '../errors.js'
import { stableJsonStringify } from '../stable-json.js'

const PROTOCOL = 'openai-responses'
const REPLAY_KIND = 'openai-responses-output-items'
const EMPTY_RESPONSES_BINDINGS = Object.freeze([])
const INVALID_REPLAY_MESSAGE = 'OpenAI Responses provider replay state is invalid.'

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) throw new TypeError(`${label} must be a plain object`)
}

function finiteTokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? (Object.is(value, -0) ? 0 : value)
    : null
}

function cloneProviderValue(value, label) {
  try {
    return structuredClone(value)
  } catch {
    throw new TypeError(`${label} must be structured-cloneable`)
  }
}

function optionalId(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function opaqueOutputItem(reference) {
  return {
    kind: 'opaque',
    protocol: PROTOCOL,
    reference,
  }
}

function visibleReasoningTextFromItem(item) {
  const pieces = []
  if (Array.isArray(item.summary)) {
    for (const part of item.summary) {
      if (isPlainObject(part) && part.type === 'summary_text' && typeof part.text === 'string') {
        pieces.push(part.text)
      }
    }
  }
  if (pieces.length === 0 && Array.isArray(item.content)) {
    for (const part of item.content) {
      if (isPlainObject(part) && part.type === 'reasoning_text' && typeof part.text === 'string') {
        pieces.push(part.text)
      }
    }
  }
  return pieces.join('')
}

function messageItemText(item) {
  if (!Array.isArray(item.content)) return { text: '', hasRefusal: false }
  let text = ''
  let hasRefusal = false
  for (const part of item.content) {
    if (!isPlainObject(part)) continue
    if (part.type === 'output_text' && typeof part.text === 'string') {
      text += part.text
      continue
    }
    if (part.type === 'refusal' && typeof part.refusal === 'string') {
      text += part.refusal
      hasRefusal = true
    }
  }
  return { text, hasRefusal }
}

/**
 * Decode one raw Responses output item into exactly one normalized item.
 * Unknown or malformed provider items remain opaque and can never become
 * host-executable local tool calls.
 */
export function normalizeOpenAIResponsesOutputItem(rawItem, index = 0) {
  if (!isPlainObject(rawItem) || typeof rawItem.type !== 'string') {
    return {
      item: opaqueOutputItem(`output:${index}`),
      text: '',
      hasRefusal: false,
      hasLocalToolCall: false,
    }
  }

  if (rawItem.type === 'message') {
    const { text, hasRefusal } = messageItemText(rawItem)
    return {
      item: { kind: 'message', role: 'assistant', content: text },
      text,
      hasRefusal,
      hasLocalToolCall: false,
    }
  }

  if (rawItem.type === 'function_call') {
    const callId = optionalId(rawItem.call_id)
    const name = optionalId(rawItem.name)
    if (callId === undefined || name === undefined) {
      return {
        item: opaqueOutputItem(`output:${index}`),
        text: '',
        hasRefusal: false,
        hasLocalToolCall: false,
      }
    }
    const argumentsJson = typeof rawItem.arguments === 'string'
      ? rawItem.arguments
      : rawItem.arguments === undefined
        ? '{}'
        : ''
    return {
      item: {
        kind: 'local_tool_call',
        call: createNormalizedToolCall({
          id: callId,
          name,
          argumentsJson,
        }),
      },
      text: '',
      hasRefusal: false,
      hasLocalToolCall: true,
    }
  }

  if (rawItem.type === 'reasoning') {
    return {
      item: { kind: 'reasoning', text: visibleReasoningTextFromItem(rawItem) },
      text: '',
      hasRefusal: false,
      hasLocalToolCall: false,
    }
  }

  return {
    item: opaqueOutputItem(`output:${index}`),
    text: '',
    hasRefusal: false,
    hasLocalToolCall: false,
  }
}

/**
 * Normalize OpenAI Responses usage without inventing zeroes for absent fields.
 * Responses `input_tokens` already includes cached input tokens, so cached
 * tokens are reported separately and never added to the input total.
 */
export function normalizeOpenAIResponsesUsage(rawUsage) {
  if (rawUsage === undefined || rawUsage === null) return createNormalizedUsage()
  assertPlainObject(rawUsage, 'OpenAI Responses usage')

  const inputDetails = isPlainObject(rawUsage.input_tokens_details)
    ? rawUsage.input_tokens_details
    : undefined
  const outputDetails = isPlainObject(rawUsage.output_tokens_details)
    ? rawUsage.output_tokens_details
    : undefined

  return createNormalizedUsage({
    input_tokens: finiteTokenCount(rawUsage.input_tokens),
    output_tokens: finiteTokenCount(rawUsage.output_tokens),
    cached_tokens: finiteTokenCount(inputDetails?.cached_tokens),
    reasoning_tokens: finiteTokenCount(outputDetails?.reasoning_tokens),
  })
}

function normalizedDetails(value) {
  if (value === null) return null
  if (isPlainObject(value)) return cloneProviderValue(value, 'OpenAI Responses termination details')
  return undefined
}

/** Map Responses response status and incomplete details conservatively. */
export function normalizeOpenAIResponsesTermination(
  status,
  { incompleteDetails, error, hasLocalToolCalls = false, hasRefusal = false } = {},
) {
  const details = normalizedDetails(
    status === 'failed' ? error : incompleteDetails,
  )

  if (status === 'completed') {
    const kind = hasLocalToolCalls
      ? 'local_tool_calls'
      : hasRefusal
        ? 'refusal'
        : 'stop'
    return createModelTermination({
      kind,
      providerReason: 'completed',
    })
  }

  if (status === 'incomplete') {
    const reason = isPlainObject(incompleteDetails) ? incompleteDetails.reason : undefined
    const kind = reason === 'max_output_tokens'
      ? 'length'
      : reason === 'content_filter'
        ? 'refusal'
        : 'incomplete'
    return createModelTermination({
      kind,
      providerReason: 'incomplete',
      ...(details !== undefined ? { details } : {}),
    })
  }

  if (status === 'failed') {
    return createModelTermination({
      kind: 'failed',
      providerReason: 'failed',
      ...(details !== undefined ? { details } : {}),
    })
  }

  if (status === 'cancelled') {
    return createModelTermination({
      kind: 'cancelled',
      providerReason: 'cancelled',
    })
  }

  if (status === 'queued' || status === 'in_progress') {
    return createModelTermination({
      kind: 'incomplete',
      providerReason: status,
    })
  }

  return createModelTermination({
    kind: 'unknown',
    ...(typeof status === 'string' ? { providerReason: status } : {}),
  })
}

/**
 * Decode one OpenAI Responses response into the protocol-neutral turn model.
 * Raw output items stay preserved verbatim inside opaque ProviderState.
 */
export function decodeOpenAIResponsesResponse(raw, { requestId } = {}) {
  assertPlainObject(raw, 'OpenAI Responses response')
  if (raw.output !== undefined && !Array.isArray(raw.output)) {
    throw new TypeError('OpenAI Responses response.output must be an array')
  }
  const rawOutput = raw.output ?? []

  const items = []
  let visibleText = ''
  let hasRefusal = false
  let hasLocalToolCalls = false

  for (let index = 0; index < rawOutput.length; index++) {
    const decoded = normalizeOpenAIResponsesOutputItem(rawOutput[index], index)
    items.push(decoded.item)
    if (decoded.text.length > 0) visibleText += decoded.text
    if (decoded.hasRefusal) hasRefusal = true
    if (decoded.hasLocalToolCall) hasLocalToolCalls = true
  }

  const responseId = optionalId(raw.id)
  const safeRequestId = optionalId(requestId)
  const providerState = createProviderState({
    protocol: PROTOCOL,
    replay: {
      kind: REPLAY_KIND,
      payload: {
        items: cloneProviderValue(rawOutput, 'OpenAI Responses output items'),
      },
    },
  })

  const providerMetadata = { protocol: PROTOCOL }
  if (responseId !== undefined) providerMetadata.response_id = responseId
  if (safeRequestId !== undefined) providerMetadata.request_id = safeRequestId
  if (typeof raw.status === 'string') providerMetadata.status = raw.status
  if (Object.hasOwn(raw, 'incomplete_details') && raw.incomplete_details !== undefined) {
    providerMetadata.incomplete_details = cloneProviderValue(
      raw.incomplete_details,
      'OpenAI Responses response.incomplete_details',
    )
  }
  if (Object.hasOwn(raw, 'error') && raw.error !== undefined) {
    providerMetadata.error = cloneProviderValue(
      raw.error,
      'OpenAI Responses response.error',
    )
  }
  if (Object.hasOwn(raw, 'usage') && raw.usage !== undefined) {
    providerMetadata.usage = cloneProviderValue(raw.usage, 'OpenAI Responses response.usage')
  }

  return createModelTurnResult({
    items,
    text: visibleText,
    termination: normalizeOpenAIResponsesTermination(raw.status, {
      incompleteDetails: raw.incomplete_details,
      error: raw.error,
      hasLocalToolCalls,
      hasRefusal,
    }),
    usage: normalizeOpenAIResponsesUsage(raw.usage),
    model: typeof raw.model === 'string' ? raw.model : null,
    ...(responseId !== undefined ? { responseId } : {}),
    ...(safeRequestId !== undefined ? { requestId: safeRequestId } : {}),
    providerState,
    providerMetadata,
  })
}

function safeProviderMetadata(result) {
  const source = isPlainObject(result.providerMetadata) ? result.providerMetadata : {}
  const metadata = { protocol: PROTOCOL }

  const responseId = optionalId(source.response_id) ?? optionalId(result.responseId)
  const requestId = optionalId(source.request_id) ?? optionalId(result.requestId)
  if (responseId !== undefined) metadata.response_id = responseId
  if (requestId !== undefined) metadata.request_id = requestId
  if (typeof source.status === 'string') metadata.status = source.status
  if (source.incomplete_details === null || isPlainObject(source.incomplete_details)) {
    metadata.incomplete_details = cloneProviderValue(
      source.incomplete_details,
      'OpenAI Responses provider metadata.incomplete_details',
    )
  }
  if (source.error === null || isPlainObject(source.error)) {
    metadata.error = cloneProviderValue(
      source.error,
      'OpenAI Responses provider metadata.error',
    )
  }
  if (isPlainObject(source.usage)) {
    metadata.usage = cloneProviderValue(
      source.usage,
      'OpenAI Responses provider metadata.usage',
    )
  }
  return metadata
}

function readOpenAIResponsesReplay(providerState) {
  const state = cloneProviderState(providerState)
  if (state.protocol !== PROTOCOL) {
    throw new TypeError('OpenAI Responses provider state protocol must be "openai-responses"')
  }
  if (!isPlainObject(state.replay) || state.replay.kind !== REPLAY_KIND) {
    throw new TypeError('OpenAI Responses provider state replay kind is invalid')
  }
  if (!isPlainObject(state.replay.payload) || !Array.isArray(state.replay.payload.items)) {
    throw new TypeError('OpenAI Responses provider state replay items must be an array')
  }
  for (const item of state.replay.payload.items) {
    if (!isPlainObject(item) || typeof item.type !== 'string' || item.type.length === 0) {
      throw new TypeError('OpenAI Responses provider state replay items must be output item objects')
    }
  }
  return state.replay.payload
}

/** Project exact provider-owned output items for request replay. */
export function projectOpenAIResponsesProviderReplay({ providerState } = {}) {
  const replay = readOpenAIResponsesReplay(providerState)
  return cloneProviderValue(replay.items, 'OpenAI Responses provider state replay items')
}

/**
 * Expose only visible reasoning summary/content text. Encrypted content,
 * signatures, and unknown fields remain opaque.
 */
export function openAIResponsesVisibleReasoning(providerState) {
  const replay = readOpenAIResponsesReplay(providerState)
  const visible = []
  let sawReasoning = false

  for (const item of replay.items) {
    if (item.type !== 'reasoning') continue
    sawReasoning = true
    visible.push(visibleReasoningTextFromItem(item))
  }

  return sawReasoning ? visible.join('') : undefined
}

function replayHasItems(replay) {
  return replay.items.length > 0
}

/**
 * Describe the Canonical history range bound to one preserved Responses turn.
 * Tool results immediately following the assistant replay stay in the same
 * atomic group. No prefix integrity is required because Responses replay items
 * are self-contained.
 */
export function describeOpenAIResponsesProviderBindings({
  entries,
  providerState,
  messageIndex,
} = {}) {
  const replay = readOpenAIResponsesReplay(providerState)
  if (!replayHasItems(replay)) return EMPTY_RESPONSES_BINDINGS
  if (!Array.isArray(entries)) {
    throw new TypeError('OpenAI Responses retention entries must be an array')
  }
  if (
    !Number.isSafeInteger(messageIndex)
    || messageIndex < 0
    || messageIndex >= entries.length
  ) {
    throw new TypeError('OpenAI Responses retention message index is invalid')
  }

  let end = messageIndex + 1
  while (end < entries.length && entries[end]?.role === 'tool') end++
  return [Object.freeze({
    start: messageIndex,
    end,
    atomic: true,
    requiresPrefix: false,
  })]
}

/**
 * Validate one opaque Responses replay state before wire dispatch. All
 * malformed state follows one fixed diagnostic path without leaking payloads.
 */
export function validateOpenAIResponsesProviderReplay({
  providerState,
  messageIndex,
} = {}) {
  try {
    readOpenAIResponsesReplay(providerState)
  } catch {
    throw new LlmProtocolAdaptationError(INVALID_REPLAY_MESSAGE, {
      protocol: PROTOCOL,
      code: 'openai_responses_invalid_provider_replay',
      contentType: 'provider-replay',
      ...(Number.isSafeInteger(messageIndex) && messageIndex >= 0 ? { messageIndex } : {}),
    })
  }
}

/** Derive the public compatibility view from opaque ProviderState. */
export function projectOpenAIResponsesProviderContent(providerState) {
  const replay = readOpenAIResponsesReplay(providerState)
  return {
    protocol: PROTOCOL,
    items: cloneProviderValue(
      replay.items,
      'OpenAI Responses provider state replay items',
    ),
  }
}

function sameCompatibilityView(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false
  try {
    return stableJsonStringify(left) === stableJsonStringify(right)
  } catch {
    return false
  }
}

/**
 * Adapter hook for Canonical assistant memory entries. The common attachment
 * layer owns `provider_state`; this hook derives `provider_content`.
 */
export function projectOpenAIResponsesTurnToCanonicalMemory({
  entry,
  providerState,
  validationOnly = false,
} = {}) {
  assertPlainObject(entry, 'Canonical memory entry')
  if (providerState === undefined || providerState === null) return entry
  if (typeof validationOnly !== 'boolean') {
    throw new TypeError('validationOnly must be a boolean')
  }

  let providerContent
  try {
    providerContent = projectOpenAIResponsesProviderContent(providerState)
  } catch (error) {
    if (!validationOnly || !Object.hasOwn(entry, 'provider_content')) throw error
    return { ...entry }
  }
  if (
    Object.hasOwn(entry, 'provider_content')
    && !sameCompatibilityView(entry.provider_content, providerContent)
  ) {
    throw new TypeError('OpenAI Responses provider_content must match provider_state')
  }

  return {
    ...entry,
    provider_content: providerContent,
  }
}

const OPENAI_RESPONSES_MEMORY_PROJECTION = Object.freeze({
  projections: Object.freeze({
    toCanonicalMemoryEntry: projectOpenAIResponsesTurnToCanonicalMemory,
  }),
})

/** Project one Responses ModelTurnResult to the legacy Canonical_Response shape. */
export function projectOpenAIResponsesModelResultToLegacy(result) {
  assertPlainObject(result, 'OpenAI Responses ModelTurnResult')
  const message = attachModelTurn(result, OPENAI_RESPONSES_MEMORY_PROJECTION)

  return {
    choices: [{
      message,
      finish_reason: toLegacyFinishReason(result.termination),
    }],
    model: typeof result.model === 'string' ? result.model : null,
    usage: cloneProviderValue(result.usage, 'OpenAI Responses normalized usage'),
    provider_metadata: safeProviderMetadata(result),
  }
}
