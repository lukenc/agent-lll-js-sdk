import { LlmProtocolAdaptationError } from '../protocols/errors.js'

export const FULL_HISTORY_MODE = 'full-history'
export const PROVIDER_STATE_MODES = Object.freeze([FULL_HISTORY_MODE])

const PROVIDER_STATE_FIELD = 'provider_state'

function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertRecord(value, label) {
  if (!isRecord(value)) {
    throw new TypeError(`${label} must be a plain object`)
  }
}

function assertProtocol(protocol) {
  if (typeof protocol !== 'string' || protocol.trim().length === 0) {
    throw new TypeError('providerState.protocol must be a non-empty string')
  }
}

function assertMode(mode) {
  if (mode !== FULL_HISTORY_MODE) {
    throw new TypeError(`providerState.mode must be ${JSON.stringify(FULL_HISTORY_MODE)}`)
  }
}

function cloneOpaque(value, label) {
  try {
    return structuredClone(value)
  } catch {
    throw new TypeError(`${label} must be structured-cloneable`)
  }
}

function copyOpaqueFields(source, target) {
  if (Object.hasOwn(source, 'replay')) {
    target.replay = cloneOpaque(source.replay, 'providerState.replay')
  }
  if (Object.hasOwn(source, 'continuation')) {
    target.continuation = cloneOpaque(source.continuation, 'providerState.continuation')
  }
  return target
}

/**
 * Creates provider-owned state without interpreting either opaque payload.
 * The common layer only understands protocol and mode for routing.
 */
export function createProviderState({
  protocol,
  mode = FULL_HISTORY_MODE,
  replay,
  continuation,
} = {}) {
  assertProtocol(protocol)
  assertMode(mode)

  const state = { protocol, mode }
  if (replay !== undefined) state.replay = cloneOpaque(replay, 'providerState.replay')
  if (continuation !== undefined) {
    state.continuation = cloneOpaque(continuation, 'providerState.continuation')
  }
  return state
}

/**
 * Returns a defensive copy while treating replay and continuation as opaque.
 */
export function cloneProviderState(providerState) {
  assertRecord(providerState, 'providerState')
  assertProtocol(providerState.protocol)
  assertMode(providerState.mode)

  return copyOpaqueFields(providerState, {
    protocol: providerState.protocol,
    mode: providerState.mode,
  })
}

/**
 * Returns only the fields the common layer may inspect for adapter routing.
 */
export function getProviderStateRouting(providerState) {
  const { protocol, mode } = cloneProviderState(providerState)
  return Object.freeze({ protocol, mode })
}

/**
 * Persists an isolated ProviderState copy on a canonical entry.
 * No-state calls preserve the existing fast path and object identity.
 */
export function attachProviderState(entry, providerState) {
  assertRecord(entry, 'entry')
  if (providerState === undefined || providerState === null) return entry
  return {
    ...entry,
    [PROVIDER_STATE_FIELD]: cloneProviderState(providerState),
  }
}

/**
 * Reads persisted state as a fresh copy so callers cannot mutate memory.
 */
export function readProviderState(entry) {
  assertRecord(entry, 'entry')
  if (!Object.hasOwn(entry, PROVIDER_STATE_FIELD)) return undefined
  if (entry[PROVIDER_STATE_FIELD] === undefined || entry[PROVIDER_STATE_FIELD] === null) {
    return undefined
  }
  return cloneProviderState(entry[PROVIDER_STATE_FIELD])
}

export const EMPTY_PROVIDER_BINDINGS = Object.freeze([])

/**
 * Routes one opaque ProviderState to its adapter retention hook. The common
 * layer reads only protocol/mode routing fields and never inspects replay or
 * continuation payloads. Missing state is the allocation-free fast path.
 */
export function describeProviderBindings({
  entries,
  providerState,
  messageIndex,
  resolveAdapter,
} = {}) {
  if (providerState === undefined || providerState === null) {
    return EMPTY_PROVIDER_BINDINGS
  }
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array')
  if (
    messageIndex !== undefined
    && (!Number.isSafeInteger(messageIndex) || messageIndex < 0 || messageIndex >= entries.length)
  ) {
    throw new TypeError('messageIndex must identify an entry')
  }

  const { adapter, state } = resolveStateAdapter(providerState, resolveAdapter)
  const hook = requireAdapterHook(
    adapter.retention?.describeBindings,
    'adapter.retention.describeBindings',
  )
  const bindings = hook({ entries, providerState: state, messageIndex })
  if (!Array.isArray(bindings)) {
    throw new TypeError('adapter.retention.describeBindings must return an array')
  }
  if (bindings.length === 0) return EMPTY_PROVIDER_BINDINGS
  return bindings.map((binding, index) => normalizeProviderBinding(
    binding,
    index,
    entries.length,
  ))
}

function normalizeProviderBinding(binding, index, entriesLength) {
  const label = `adapter.retention.describeBindings result[${index}]`
  assertRecord(binding, label)
  for (const key of Object.keys(binding)) {
    if (!['start', 'end', 'atomic', 'requiresPrefix'].includes(key)) {
      throw new TypeError(`${label} contains unsupported field ${JSON.stringify(key)}`)
    }
  }
  if (!Number.isSafeInteger(binding.start) || binding.start < 0) {
    throw new TypeError(`${label}.start must be a non-negative safe integer`)
  }
  if (
    !Number.isSafeInteger(binding.end)
    || binding.end <= binding.start
    || binding.end > entriesLength
  ) {
    throw new TypeError(`${label}.end must be a safe integer after start within entries`)
  }
  if (typeof binding.atomic !== 'boolean') {
    throw new TypeError(`${label}.atomic must be a boolean`)
  }
  if (typeof binding.requiresPrefix !== 'boolean') {
    throw new TypeError(`${label}.requiresPrefix must be a boolean`)
  }
  return Object.freeze({
    start: binding.start,
    end: binding.end,
    atomic: binding.atomic,
    requiresPrefix: binding.requiresPrefix,
  })
}

/**
 * Reject a projection rewrite that would alter a provider-bound replay prefix.
 * This common helper reads only normalized binding ranges; replay payloads stay
 * opaque and are opened solely by the owning adapter hook.
 */
export function assertProviderRetentionRewriteAllowed({
  entries,
  changedIndexes,
  resolveAdapter,
} = {}) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array')
  if (!Array.isArray(changedIndexes)) throw new TypeError('changedIndexes must be an array')
  if (changedIndexes.length === 0) return

  const indexes = new Set()
  for (const index of changedIndexes) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= entries.length) {
      throw new TypeError('changedIndexes must identify entries')
    }
    indexes.add(index)
  }

  for (let messageIndex = 0; messageIndex < entries.length; messageIndex++) {
    const providerState = readProviderState(entries[messageIndex])
    if (providerState === undefined) continue
    const { protocol } = getProviderStateRouting(providerState)
    const bindings = describeProviderBindings({
      entries,
      providerState,
      messageIndex,
      resolveAdapter,
    })
    for (const binding of bindings) {
      for (const index of indexes) {
        const changesRequiredPrefix = binding.requiresPrefix && index < binding.end
        const changesAtomicRange = binding.atomic && index >= binding.start && index < binding.end
        if (!changesRequiredPrefix && !changesAtomicRange) continue
        throw new LlmProtocolAdaptationError(
          'History reduction cannot satisfy the token budget, minimum-message rule, tool-call pairing, and provider replay prefix integrity. Increase the context budget or start a new conversation.',
          {
            protocol,
            code: 'provider_retention_conflict',
            contentType: 'provider-replay-retention',
          },
        )
      }
    }
  }
}

/**
 * Routes replay validation by ProviderState.protocol immediately before wire
 * dispatch. Missing state performs no adapter lookup and returns undefined.
 */
export function validateProviderReplay({
  request,
  providerState,
  requestContext,
  messageIndex,
  resolveAdapter,
} = {}) {
  if (providerState === undefined || providerState === null) return undefined

  const { adapter, state } = resolveStateAdapter(providerState, resolveAdapter)
  const hook = requireAdapterHook(
    adapter.retention?.validateReplay,
    'adapter.retention.validateReplay',
  )
  return hook({ request, providerState: state, requestContext, messageIndex })
}

/**
 * Obtains provider-visible reasoning without teaching the common layer the
 * provider payload shape. Only string/undefined results cross this boundary.
 */
export function visibleProviderReasoning({
  providerState,
  resolveAdapter,
} = {}) {
  if (providerState === undefined || providerState === null) return undefined

  const { adapter, state } = resolveStateAdapter(providerState, resolveAdapter)
  const hook = requireAdapterHook(
    adapter.projections?.visibleReasoning,
    'adapter.projections.visibleReasoning',
  )
  const text = hook(state)
  if (text !== undefined && typeof text !== 'string') {
    throw new TypeError('adapter.projections.visibleReasoning must return a string or undefined')
  }
  return text
}

/**
 * Lets the owning adapter derive compatibility fields, then attaches the
 * authoritative ProviderState defensively. With no state, the original entry
 * is returned unchanged and no adapter is resolved.
 */
export function projectProviderStateToCanonicalEntry({
  entry,
  providerState,
  resolveAdapter,
  validationOnly = false,
} = {}) {
  assertRecord(entry, 'entry')
  if (providerState === undefined || providerState === null) return entry
  if (typeof validationOnly !== 'boolean') {
    throw new TypeError('validationOnly must be a boolean')
  }

  const { adapter, state } = resolveStateAdapter(providerState, resolveAdapter)
  const hook = requireAdapterHook(
    adapter.projections?.toCanonicalMemoryEntry,
    'adapter.projections.toCanonicalMemoryEntry',
  )
  const projected = hook({
    entry: cloneOpaque(entry, 'entry'),
    providerState: cloneProviderState(state),
    validationOnly,
  })
  assertRecord(projected, 'adapter.projections.toCanonicalMemoryEntry result')
  return attachProviderState(projected, state)
}

function resolveStateAdapter(providerState, resolveAdapter) {
  if (typeof resolveAdapter !== 'function') {
    throw new TypeError('resolveAdapter must be a function')
  }

  const state = cloneProviderState(providerState)
  const routing = getProviderStateRouting(state)
  const adapter = resolveAdapter(routing.protocol)
  if (adapter === null || typeof adapter !== 'object' || Array.isArray(adapter)) {
    throw new TypeError('resolveAdapter must return an adapter object')
  }
  if (adapter.protocol !== routing.protocol) {
    throw new TypeError('resolved adapter protocol must match providerState.protocol')
  }
  return { adapter, state }
}

function requireAdapterHook(hook, label) {
  if (typeof hook !== 'function') throw new TypeError(`${label} must be a function`)
  return hook
}
