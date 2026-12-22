import { normalizeProtocol } from './index.js'

const TARGET_KEYS = new Set(['protocol', 'protocolOptions'])
const ANTHROPIC_CONVENIENCE_OPTION_KEYS = Object.freeze([
  'anthropicVersion',
  'anthropicBeta',
  'anthropicThinking',
])
const OPENAI_RESPONSES_CONVENIENCE_OPTION_KEYS = Object.freeze([
  'openaiResponsesStore',
  'openaiResponsesInclude',
  'openaiResponsesReasoningSummary',
])
const ALL_CONVENIENCE_OPTION_KEYS = Object.freeze([
  ...ANTHROPIC_CONVENIENCE_OPTION_KEYS,
  ...OPENAI_RESPONSES_CONVENIENCE_OPTION_KEYS,
])
const TARGET_OPTION_KEYS = new Set([
  'protocol',
  'protocolOptions',
  ...ALL_CONVENIENCE_OPTION_KEYS,
])
const FORBIDDEN_TARGET_FIELDS = new Set(['url', 'apiKey', 'api_key', 'model'])
const DERIVATION_PURPOSES = Object.freeze({
  SIDECAR: 'sidecar',
  SUBAGENT: 'subagent',
  MCP_SAMPLING: 'mcp-sampling',
})

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) throw new TypeError(`${label} must be a plain object`)
}

function assertAllowedKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new TypeError(`${label} contains unsupported field ${JSON.stringify(key)}`)
    }
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
}

function clonePlainData(value, label, stack = new Set()) {
  if (
    value === null
    || value === undefined
    || typeof value === 'string'
    || typeof value === 'boolean'
    || typeof value === 'bigint'
  ) {
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${label} must contain only finite numbers`)
    return value
  }
  if (typeof value !== 'object') {
    throw new TypeError(`${label} must contain only plain data`)
  }
  if (stack.has(value)) throw new TypeError(`${label} must not contain circular references`)

  stack.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) => clonePlainData(item, `${label}[${index}]`, stack))
    }
    assertPlainObject(value, label)
    const copy = {}
    for (const key of Object.keys(value)) {
      Object.defineProperty(copy, key, {
        value: clonePlainData(value[key], `${label}.${key}`, stack),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return copy
  } finally {
    stack.delete(value)
  }
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const key of Object.keys(value)) deepFreeze(value[key], seen)
  return Object.freeze(value)
}

function assertCredentialFree(value, label, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_TARGET_FIELDS.has(key)) {
      throw new TypeError(`${label} contains forbidden endpoint field ${JSON.stringify(key)}`)
    }
    assertCredentialFree(value[key], `${label}.${key}`, seen)
  }
}

function copyProtocolOptions(protocolOptions, label = 'protocolOptions') {
  assertPlainObject(protocolOptions, label)
  return clonePlainData(protocolOptions, label)
}

function freezeTarget(protocol, protocolOptions) {
  assertNonEmptyString(protocol, 'protocol')
  const copiedOptions = copyProtocolOptions(protocolOptions, 'normalized protocolOptions')
  assertCredentialFree(copiedOptions, 'normalized protocolOptions')
  return Object.freeze({
    protocol,
    protocolOptions: deepFreeze(copiedOptions),
  })
}

function assertAdapter(adapter, protocol, methodName) {
  if (adapter === null || typeof adapter !== 'object' || Array.isArray(adapter)) {
    throw new TypeError('selected adapter must be an object')
  }
  assertNonEmptyString(adapter.protocol, 'selected adapter.protocol')
  if (adapter.protocol !== protocol) {
    throw new TypeError(
      `selected adapter protocol ${JSON.stringify(adapter.protocol)} does not match target protocol ${JSON.stringify(protocol)}`,
    )
  }
  if (typeof adapter[methodName] !== 'function') {
    throw new TypeError(`selected adapter.${methodName} must be a function`)
  }
}

function copyTarget(target, label = 'parentTarget') {
  assertPlainObject(target, label)
  assertAllowedKeys(target, TARGET_KEYS, label)
  assertNonEmptyString(target.protocol, `${label}.protocol`)
  const protocol = normalizeProtocol(target.protocol, `${label}.protocol`)
  const protocolOptions = target.protocolOptions === undefined ? {} : target.protocolOptions
  return freezeTarget(protocol, protocolOptions)
}

function normalizeTargetOptions(options, label) {
  assertPlainObject(options, label)
  assertAllowedKeys(options, TARGET_OPTION_KEYS, label)
  const protocolOptions = options.protocolOptions === undefined ? {} : options.protocolOptions
  const convenienceOptions = {}
  for (const key of ALL_CONVENIENCE_OPTION_KEYS) {
    if (!Object.hasOwn(options, key)) continue
    Object.defineProperty(convenienceOptions, key, {
      value: clonePlainData(options[key], `${label}.${key}`),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return {
    protocol: options.protocol,
    protocolOptions: copyProtocolOptions(protocolOptions, `${label}.protocolOptions`),
    convenienceOptions,
  }
}

/**
 * Creates the main model target. Protocol selection is performed by the caller's
 * static registry; only the selected adapter interprets protocolOptions.
 */
export function createMainProtocolTarget(options = {}, adapter) {
  const normalizedInput = normalizeTargetOptions(options, 'main target options')
  const protocol = normalizeProtocol(normalizedInput.protocol, 'protocol')
  assertAdapter(adapter, protocol, 'normalizeProtocolOptions')

  const normalizedOptions = adapter.normalizeProtocolOptions({
    protocolOptions: normalizedInput.protocolOptions,
    convenienceOptions: normalizedInput.convenienceOptions,
  })
  return freezeTarget(protocol, normalizedOptions)
}

function deriveProtocolTarget(
  parentTarget,
  overrides,
  adapter,
  purpose,
  { inheritParentOptions = true } = {},
) {
  const parent = copyTarget(parentTarget)
  const normalizedOverrides = normalizeTargetOptions(overrides, `${purpose} target overrides`)
  const protocol = normalizedOverrides.protocol === undefined
    ? parent.protocol
    : normalizeProtocol(normalizedOverrides.protocol, 'protocol')
  assertAdapter(adapter, protocol, 'deriveProtocolOptions')

  const hasOverrides = Object.hasOwn(overrides, 'protocolOptions')
    || ALL_CONVENIENCE_OPTION_KEYS.some(key => Object.hasOwn(overrides, key))
  const sameProtocol = protocol === parent.protocol
  const normalizedOptions = adapter.deriveProtocolOptions({
    parentOptions: sameProtocol && inheritParentOptions
      ? clonePlainData(parent.protocolOptions, 'parent protocolOptions')
      : undefined,
    overrides: hasOverrides
      ? normalizedOverrides.protocolOptions
      : undefined,
    convenienceOptions: normalizedOverrides.convenienceOptions,
    purpose,
  })
  return freezeTarget(protocol, normalizedOptions)
}

/** Derives the intent/summarizer/skill-filter target from the main target. */
export function deriveSidecarProtocolTarget(parentTarget, overrides = {}, adapter) {
  return deriveProtocolTarget(parentTarget, overrides, adapter, DERIVATION_PURPOSES.SIDECAR)
}

/** Derives a child Agent target after its endpoint/model alias has been resolved. */
export function deriveSubagentProtocolTarget(
  parentTarget,
  overrides = {},
  adapter,
  derivationOptions,
) {
  return deriveProtocolTarget(
    parentTarget,
    overrides,
    adapter,
    DERIVATION_PURPOSES.SUBAGENT,
    derivationOptions,
  )
}

/** Derives the target used when MCP sampling borrows an Agent model. */
export function deriveMcpSamplingProtocolTarget(parentTarget, overrides = {}, adapter) {
  return deriveProtocolTarget(parentTarget, overrides, adapter, DERIVATION_PURPOSES.MCP_SAMPLING)
}
