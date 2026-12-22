import { attachProviderState, cloneProviderState } from './provider-state.js'

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function canonicalToolCall(call) {
  return {
    id: call.id,
    type: 'function',
    function: {
      name: call.name,
      arguments: call.argumentsJson,
    },
  }
}

/**
 * Project one protocol-neutral completed turn into the Canonical_Message shape
 * persisted by Agent memory.
 *
 * The common layer owns only normalized text/local-call projection and opaque
 * ProviderState attachment. Provider-specific compatibility fields (for
 * example OpenAI reasoning field names or Anthropic provider_content) are
 * supplied by the selected adapter projection hook. The authoritative opaque
 * state is attached after that hook so an adapter cannot accidentally replace
 * it with a mutable reference.
 *
 * @param {import('./model-result.js').ModelTurnResult} turnResult
 * @param {object} adapter selected protocol adapter
 * @returns {object} Canonical assistant memory entry
 */
export function attachModelTurn(turnResult, adapter) {
  if (!isPlainObject(turnResult)) throw new TypeError('turnResult must be a plain object')
  if (!Array.isArray(turnResult.toolCalls)) {
    throw new TypeError('turnResult.toolCalls must be an array')
  }
  const project = adapter?.projections?.toCanonicalMemoryEntry
  if (typeof project !== 'function') {
    throw new TypeError('adapter.projections.toCanonicalMemoryEntry must be a function')
  }

  let entry = {
    role: 'assistant',
    content: turnResult.toolCalls.length > 0
      ? (turnResult.text || null)
      : turnResult.text,
    ...(turnResult.toolCalls.length > 0
      ? { tool_calls: turnResult.toolCalls.map(canonicalToolCall) }
      : {}),
  }

  const providerState = turnResult.providerState === undefined
    ? undefined
    : cloneProviderState(turnResult.providerState)
  const projected = project({
    entry: structuredClone(entry),
    result: structuredClone(turnResult),
    ...(providerState === undefined
      ? {}
      : { providerState: cloneProviderState(providerState) }),
  })
  if (!isPlainObject(projected)) {
    throw new TypeError('adapter.projections.toCanonicalMemoryEntry must return a plain object')
  }

  entry = projected
  return attachProviderState(entry, providerState)
}
