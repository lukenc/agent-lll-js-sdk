import {
  createModelTermination,
  createModelTurnResult,
  createNormalizedToolCall,
  createNormalizedUsage,
  toLegacyFinishReason,
} from '../../model-io/model-result.js'
import { attachModelTurn } from '../../model-io/attach-turn.js'
import {
  cloneProviderState,
  createProviderState,
} from '../../model-io/provider-state.js'
import { LlmProtocolAdaptationError } from '../errors.js'
import { stableJsonStringify } from '../stable-json.js'

const PROTOCOL = 'anthropic-messages'
const REPLAY_KIND = 'anthropic-content-blocks'
const PREFIX_DIGEST_RE = /^[0-9a-f]{64}$/
const EMPTY_ANTHROPIC_BINDINGS = Object.freeze([])
const PREFIX_MISMATCH_MESSAGE = 'Anthropic replay prefix validation failed because its recorded system, tools, or earlier messages are unavailable or changed. Start a new conversation or restore the original prefix.'
const INPUT_USAGE_FIELDS = Object.freeze([
  'input_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
])

const TERMINATION_KINDS = Object.freeze({
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  tool_use: 'local_tool_calls',
  pause_turn: 'paused',
  refusal: 'refusal',
})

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

function optionalProviderString(value) {
  return value === null || typeof value === 'string' ? value : undefined
}

function normalizedTerminationDetails(details) {
  if (details === null || isPlainObject(details)) return details
  return undefined
}

function opaqueBlockItem(index) {
  return {
    kind: 'opaque',
    protocol: PROTOCOL,
    reference: `content:${index}`,
  }
}

/**
 * Normalize Anthropic usage without inventing zeroes for absent fields.
 * Anthropic input usage is the sum of every present finite non-negative value
 * among input, cache-creation input, and cache-read input tokens. If none of
 * those fields is usable, normalized input usage remains null.
 */
export function normalizeAnthropicUsage(rawUsage) {
  if (rawUsage === undefined || rawUsage === null) return createNormalizedUsage()
  assertPlainObject(rawUsage, 'Anthropic usage')

  let sawInputTokens = false
  let inputTokens = 0
  for (const field of INPUT_USAGE_FIELDS) {
    const value = finiteTokenCount(rawUsage[field])
    if (value === null) continue
    sawInputTokens = true
    inputTokens += value
  }

  if (!Number.isFinite(inputTokens)) {
    sawInputTokens = false
    inputTokens = 0
  }

  const outputDetails = isPlainObject(rawUsage.output_tokens_details)
    ? rawUsage.output_tokens_details
    : undefined

  return createNormalizedUsage({
    input_tokens: sawInputTokens ? inputTokens : null,
    output_tokens: finiteTokenCount(rawUsage.output_tokens),
    cached_tokens: finiteTokenCount(rawUsage.cache_read_input_tokens),
    reasoning_tokens: finiteTokenCount(outputDetails?.thinking_tokens),
  })
}

/** Map every current Anthropic stop reason conservatively. */
export function normalizeAnthropicTermination(reason, details) {
  const kind = typeof reason === 'string'
    ? (TERMINATION_KINDS[reason] ?? 'unknown')
    : 'unknown'
  const normalizedDetails = normalizedTerminationDetails(details)

  return createModelTermination({
    kind,
    ...(reason === null || typeof reason === 'string'
      ? { providerReason: reason }
      : {}),
    ...(normalizedDetails !== undefined ? { details: normalizedDetails } : {}),
  })
}

function validPrefixDigest(value) {
  return typeof value === 'string' && PREFIX_DIGEST_RE.test(value)
}

function prefixValidationError(messageIndex) {
  return new LlmProtocolAdaptationError(PREFIX_MISMATCH_MESSAGE, {
    protocol: PROTOCOL,
    code: 'anthropic_thinking_prefix_mismatch',
    contentType: 'provider-replay-prefix',
    ...(Number.isSafeInteger(messageIndex) && messageIndex >= 0 ? { messageIndex } : {}),
  })
}

/**
 * Decode one Anthropic Messages response into the protocol-neutral turn model.
 * Provider blocks remain opaque and are copied in their original order. This
 * codec intentionally does not project a legacy response or interpret thinking
 * replay; those belong to later adapter layers.
 */
export function decodeAnthropicResponse(raw, { requestId, prefixDigest } = {}) {
  assertPlainObject(raw, 'Anthropic response')
  if (!Array.isArray(raw.content)) {
    throw new TypeError('Anthropic response.content must be an array')
  }
  if (prefixDigest !== undefined && !validPrefixDigest(prefixDigest)) {
    throw new TypeError('Anthropic response prefix digest must be a lowercase SHA-256 digest')
  }

  const items = []
  const visibleText = []

  for (let index = 0; index < raw.content.length; index++) {
    const block = raw.content[index]
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
      visibleText.push(block.text)
      items.push({
        kind: 'message',
        role: 'assistant',
        content: block.text,
      })
      continue
    }

    if (
      isPlainObject(block)
      && block.type === 'tool_use'
      && optionalId(block.id) !== undefined
      && optionalId(block.name) !== undefined
    ) {
      // Anthropic `tool_use.input` is already a decoded JSON object. Do not
      // pass a string through the generic NormalizedToolCall JSON parser: a
      // supplier value such as `'{"query":"x"}'` is still a non-object
      // Anthropic input and must never become host-executable merely because
      // its contents happen to parse as an object.
      const executableInput = isPlainObject(block.input)
      items.push({
        kind: 'local_tool_call',
        call: createNormalizedToolCall({
          id: block.id,
          name: block.name,
          arguments: executableInput ? block.input : {},
          ...(executableInput ? {} : { errorCode: 'invalid_arguments' }),
        }),
      })
      continue
    }

    items.push(opaqueBlockItem(index))
  }

  const responseId = optionalId(raw.id)
  const safeRequestId = optionalId(requestId)
  const providerState = createProviderState({
    protocol: PROTOCOL,
    replay: {
      kind: REPLAY_KIND,
      payload: {
        blocks: raw.content,
        ...(prefixDigest !== undefined
          ? { integrity: { prefixDigest } }
          : {}),
      },
    },
  })
  const providerMetadata = { protocol: PROTOCOL }

  if (responseId !== undefined) providerMetadata.message_id = responseId
  if (safeRequestId !== undefined) providerMetadata.request_id = safeRequestId

  const stopReason = optionalProviderString(raw.stop_reason)
  const stopSequence = optionalProviderString(raw.stop_sequence)
  if (stopReason !== undefined) providerMetadata.stop_reason = stopReason
  if (stopSequence !== undefined) providerMetadata.stop_sequence = stopSequence
  if (Object.hasOwn(raw, 'stop_details') && raw.stop_details !== undefined) {
    providerMetadata.stop_details = cloneProviderValue(
      raw.stop_details,
      'Anthropic response.stop_details',
    )
  }
  if (Object.hasOwn(raw, 'usage') && raw.usage !== undefined) {
    providerMetadata.usage = cloneProviderValue(raw.usage, 'Anthropic response.usage')
  }

  return createModelTurnResult({
    items,
    text: visibleText.join(''),
    termination: normalizeAnthropicTermination(raw.stop_reason, raw.stop_details),
    usage: normalizeAnthropicUsage(raw.usage),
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

  const messageId = optionalId(source.message_id) ?? optionalId(result.responseId)
  const requestId = optionalId(source.request_id) ?? optionalId(result.requestId)
  const metadataStopReason = optionalProviderString(source.stop_reason)
  const stopReason = metadataStopReason !== undefined
    ? metadataStopReason
    : optionalProviderString(result.termination?.providerReason)
  const stopSequence = optionalProviderString(source.stop_sequence)

  if (messageId !== undefined) metadata.message_id = messageId
  if (requestId !== undefined) metadata.request_id = requestId
  if (stopReason !== undefined) metadata.stop_reason = stopReason
  if (stopSequence !== undefined) metadata.stop_sequence = stopSequence
  if (source.stop_details === null || isPlainObject(source.stop_details)) {
    metadata.stop_details = cloneProviderValue(
      source.stop_details,
      'Anthropic provider metadata.stop_details',
    )
  }
  if (isPlainObject(source.usage)) {
    metadata.usage = cloneProviderValue(
      source.usage,
      'Anthropic provider metadata.usage',
    )
  }

  return metadata
}

function readAnthropicReplay(providerState) {
  const state = cloneProviderState(providerState)
  if (state.protocol !== PROTOCOL) {
    throw new TypeError('Anthropic provider state protocol must be "anthropic-messages"')
  }
  if (!isPlainObject(state.replay) || state.replay.kind !== REPLAY_KIND) {
    throw new TypeError('Anthropic provider state replay kind is invalid')
  }
  if (!isPlainObject(state.replay.payload) || !Array.isArray(state.replay.payload.blocks)) {
    throw new TypeError('Anthropic provider state replay blocks must be an array')
  }
  return state.replay.payload
}

/**
 * Describe the Canonical history range bound to one preserved-thinking turn.
 * This is the only layer that opens Anthropic replay blocks. Common retention
 * code receives only an index range plus protocol-neutral atomic/prefix flags.
 */
function hasPreservedThinkingBlocks(replay) {
  return replay.blocks.some(block =>
    isPlainObject(block)
    && (block.type === 'thinking' || block.type === 'redacted_thinking')
  )
}

export function describeAnthropicProviderBindings({
  entries,
  providerState,
  messageIndex,
} = {}) {
  const replay = readAnthropicReplay(providerState)
  if (!hasPreservedThinkingBlocks(replay)) return EMPTY_ANTHROPIC_BINDINGS
  if (!Array.isArray(entries)) throw new TypeError('Anthropic retention entries must be an array')
  if (
    !Number.isSafeInteger(messageIndex)
    || messageIndex < 0
    || messageIndex >= entries.length
  ) {
    throw new TypeError('Anthropic retention message index is invalid')
  }

  // Tool results immediately following the assistant replay belong to the same
  // turn. Keeping this group requires the complete earlier protocol prefix;
  // dropping it advances past every paired result as one operation.
  let end = messageIndex + 1
  while (end < entries.length && entries[end]?.role === 'tool') end++
  return [Object.freeze({
    start: messageIndex,
    end,
    atomic: true,
    requiresPrefix: true,
  })]
}

/**
 * Compare one opaque replay state's recorded prefix digest with the digest
 * computed from the request's actual Anthropic projection. All malformed,
 * missing, or mismatched state follows one fixed diagnostic path so raw prefix
 * content, signatures, redacted data, and credentials cannot enter the error.
 */
export function validateAnthropicProviderReplay({
  providerState,
  requestContext,
  messageIndex,
} = {}) {
  let replay
  try {
    replay = readAnthropicReplay(providerState)
  } catch {
    throw prefixValidationError(messageIndex)
  }

  const expectedDigest = replay.integrity?.prefixDigest
  // Anthropic's prefix-integrity rule is specific to preserved thinking.
  // Plain text/tool replay remains valid after safe history projections such
  // as image quantum offload, so it must not be pinned to the old prefix.
  if (!hasPreservedThinkingBlocks(replay)) return

  const records = requestContext?.protocol === PROTOCOL
    && Array.isArray(requestContext.replayPrefixDigests)
    ? requestContext.replayPrefixDigests
    : []
  const matches = records.filter(record =>
    isPlainObject(record)
    && record.messageIndex === messageIndex
    && validPrefixDigest(record.prefixDigest)
  )

  if (
    !isPlainObject(replay.integrity)
    || !validPrefixDigest(expectedDigest)
    || matches.length !== 1
    || matches[0].prefixDigest !== expectedDigest
  ) {
    throw prefixValidationError(messageIndex)
  }
}

/**
 * Project exact provider-owned blocks for Anthropic request replay. The common
 * request layer only routes opaque ProviderState; this adapter alone validates
 * and opens the Anthropic replay payload. The returned array is isolated from
 * memory and preserves every block, field, boundary, and position.
 */
export function projectAnthropicProviderReplay({ providerState } = {}) {
  const replay = readAnthropicReplay(providerState)
  return cloneProviderValue(replay.blocks, 'Anthropic provider state replay blocks')
}

/**
 * Expose only visible thinking text from Anthropic replay state. Signatures,
 * redacted-thinking data, unknown fields, and all non-thinking blocks remain
 * opaque. An explicitly present empty thinking block projects to ''.
 */
export function anthropicVisibleReasoning(providerState) {
  const replay = readAnthropicReplay(providerState)
  const visible = []
  let sawThinking = false

  for (const block of replay.blocks) {
    if (!isPlainObject(block) || block.type !== 'thinking') continue
    if (typeof block.thinking !== 'string') continue
    sawThinking = true
    visible.push(block.thinking)
  }

  return sawThinking ? visible.join('') : undefined
}

/**
 * Derive the public Anthropic compatibility view from opaque ProviderState.
 * ProviderState remains authoritative: callers cannot supply blocks through a
 * second path, and every returned view is an isolated defensive copy.
 */
export function projectAnthropicProviderContent(providerState) {
  const replay = readAnthropicReplay(providerState)
  const content = {
    protocol: PROTOCOL,
    blocks: cloneProviderValue(
      replay.blocks,
      'Anthropic provider state replay blocks',
    ),
  }
  const integrity = replay.integrity
  if (integrity !== undefined) {
    if (
      !isPlainObject(integrity)
      || typeof integrity.prefixDigest !== 'string'
      || integrity.prefixDigest.length === 0
    ) {
      throw new TypeError('Anthropic provider state prefix digest is invalid')
    }
    content.prefix_digest = integrity.prefixDigest
  }
  return content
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
 * layer owns `provider_state`; this hook only derives `provider_content` from
 * that state and rejects any pre-existing inconsistent compatibility view.
 */
export function projectAnthropicTurnToCanonicalMemory({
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
    providerContent = projectAnthropicProviderContent(providerState)
  } catch (error) {
    // Protocol-neutral ModelRequest construction can carry an opaque replay
    // shape whose projector is supplied at the wire boundary. In that
    // validation-only pass the wire projector remains responsible for rejecting
    // malformed state before dispatch. Memory attachment stays strict.
    if (!validationOnly || !Object.hasOwn(entry, 'provider_content')) throw error
    return { ...entry }
  }
  if (
    Object.hasOwn(entry, 'provider_content')
    && !sameCompatibilityView(entry.provider_content, providerContent)
  ) {
    throw new TypeError('Anthropic provider_content must match provider_state')
  }

  return {
    ...entry,
    provider_content: providerContent,
  }
}

const ANTHROPIC_MEMORY_PROJECTION = Object.freeze({
  projections: Object.freeze({
    toCanonicalMemoryEntry: projectAnthropicTurnToCanonicalMemory,
  }),
})

/**
 * Project one Anthropic ModelTurnResult to the existing public low-level
 * Canonical_Response shape. The projection is intentionally lossy for terminal
 * states that OpenAI finish_reason cannot represent.
 */
export function projectAnthropicModelResultToLegacy(result) {
  assertPlainObject(result, 'Anthropic ModelTurnResult')
  const message = attachModelTurn(result, ANTHROPIC_MEMORY_PROJECTION)

  return {
    choices: [{
      message,
      finish_reason: toLegacyFinishReason(result.termination),
    }],
    model: typeof result.model === 'string' ? result.model : null,
    usage: cloneProviderValue(result.usage, 'Anthropic normalized usage'),
    provider_metadata: safeProviderMetadata(result),
  }
}
