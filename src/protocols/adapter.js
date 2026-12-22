const ADAPTER_HOOK_KEYS = new Set([
  'prepareRequest',
  'parseResponse',
  'createStreamAccumulator',
  'projections',
  'parseHttpError',
  'retention',
])
const PROJECTION_HOOK_KEYS = new Set([
  'toLegacyResponse',
  'toLegacyStreamEvent',
  'toCanonicalMemoryEntry',
  'visibleReasoning',
])
const RETENTION_HOOK_KEYS = new Set([
  'describeBindings',
  'validateReplay',
])

const EMPTY_RETENTION_BINDINGS = Object.freeze([])

/**
 * ProviderState hooks for the stateless OpenAI Chat Completions adapter.
 * They deliberately impose no retention constraint and perform no replay
 * validation. Keeping these as real hooks lets common code remain protocol
 * neutral without manufacturing ProviderState on the OpenAI fast path.
 */
export const OPENAI_NOOP_RETENTION_HOOKS = Object.freeze({
  describeBindings() {
    return EMPTY_RETENTION_BINDINGS
  },
  validateReplay() {},
})

export function openAIVisibleReasoning() {
  return undefined
}

/**
 * Defines the wire/projection/provider-state hook surface implemented by a
 * protocol adapter. This module validates shape only; codecs retain sole
 * ownership of each hook's protocol-specific behavior.
 *
 * The full adapter adds protocol, capabilities, option normalization, and
 * preflight beside this frozen hook table.
 */
export function defineAdapterHooks(value) {
  assertPlainObject(value, 'adapter hooks')
  assertAllowedKeys(value, ADAPTER_HOOK_KEYS, 'adapter hooks')

  const projections = copyHookGroup(
    value.projections,
    PROJECTION_HOOK_KEYS,
    'adapter hooks.projections',
  )
  const retention = copyHookGroup(
    value.retention,
    RETENTION_HOOK_KEYS,
    'adapter hooks.retention',
  )

  return Object.freeze({
    prepareRequest: requireFunction(value.prepareRequest, 'adapter hooks.prepareRequest'),
    parseResponse: requireFunction(value.parseResponse, 'adapter hooks.parseResponse'),
    createStreamAccumulator: requireFunction(
      value.createStreamAccumulator,
      'adapter hooks.createStreamAccumulator',
    ),
    projections,
    parseHttpError: requireFunction(value.parseHttpError, 'adapter hooks.parseHttpError'),
    retention,
  })
}

function copyHookGroup(value, keys, label) {
  assertPlainObject(value, label)
  assertAllowedKeys(value, keys, label)
  const copy = {}
  for (const key of keys) copy[key] = requireFunction(value[key], `${label}.${key}`)
  return Object.freeze(copy)
}

function requireFunction(value, label) {
  if (typeof value !== 'function') throw new TypeError(`${label} must be a function`)
  return value
}

function assertAllowedKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new TypeError(`${label} contains unsupported field ${JSON.stringify(key)}`)
    }
  }
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label} must be a plain object`)
  }
}
