import { stableJsonStringify } from '../stable-json.js'

export const DEFAULT_ANTHROPIC_VERSION = '2026-10-21'
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096

const PROTOCOL_OPTION_KEYS = new Set(['version', 'beta', 'thinking'])
const CONVENIENCE_OPTION_KEYS = new Set([
  'anthropicVersion',
  'anthropicBeta',
  'anthropicThinking',
])
const THINKING_TYPES = Object.freeze([
  'adaptive',
  'enabled',
  'between_tools',
  'disabled',
])
const THINKING_TYPE_SET = new Set(THINKING_TYPES)
const THINKING_DISPLAYS = Object.freeze(['summarized', 'omitted'])
const THINKING_DISPLAY_SET = new Set(THINKING_DISPLAYS)
const THINKING_KEYS = Object.freeze({
  adaptive: new Set(['type', 'display']),
  enabled: new Set(['type', 'budget_tokens', 'display']),
  between_tools: new Set(['type']),
  disabled: new Set(['type']),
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
    if (!allowed.has(key)) throw new TypeError(`${label} contains unsupported fields`)
  }
}

function copyPlainData(value, label, stack = new Set()) {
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
  if (typeof value !== 'object') throw new TypeError(`${label} must contain only plain data`)
  if (stack.has(value)) throw new TypeError(`${label} must not contain circular references`)

  stack.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) => copyPlainData(item, `${label}[${index}]`, stack))
    }
    assertPlainObject(value, label)
    const copy = {}
    for (const key of Object.keys(value)) {
      Object.defineProperty(copy, key, {
        value: copyPlainData(value[key], `${label}.${key}`, stack),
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

function assertEffectiveMaxTokens(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError('max_tokens must be a positive safe integer')
  }
}

function normalizeVersion(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
  return value.trim()
}

/** Normalize one Anthropic beta name or list for the comma-separated header. */
export function normalizeAnthropicBeta(value, label = 'protocolOptions.beta') {
  if (value === undefined) return undefined
  const values = typeof value === 'string' ? [value] : value
  if (!Array.isArray(values) || values.length === 0) {
    throw new TypeError(`${label} must be a non-empty string or string array`)
  }

  const normalized = []
  const seen = new Set()
  for (let index = 0; index < values.length; index++) {
    const item = values[index]
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new TypeError(`${label} entries must be non-empty strings`)
    }
    const trimmed = item.trim()
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    normalized.push(trimmed)
  }
  return normalized
}

/**
 * Validate and defensively copy Anthropic's four supported thinking tagged
 * unions. Model-specific support remains the provider's responsibility.
 */
export function normalizeAnthropicThinking(
  value,
  { maxTokens = DEFAULT_ANTHROPIC_MAX_TOKENS, label = 'protocolOptions.thinking' } = {},
) {
  if (value === undefined) return undefined
  assertEffectiveMaxTokens(maxTokens)
  assertPlainObject(value, label)

  const type = value.type
  if (!THINKING_TYPE_SET.has(type)) {
    throw new TypeError(`${label}.type must be one of: ${THINKING_TYPES.join(', ')}`)
  }
  assertAllowedKeys(value, THINKING_KEYS[type], label)

  const hasDisplay = value.display !== undefined
  if (hasDisplay && !THINKING_DISPLAY_SET.has(value.display)) {
    throw new TypeError(`${label}.display must be one of: ${THINKING_DISPLAYS.join(', ')}`)
  }

  if (type === 'enabled') {
    const budget = value.budget_tokens
    if (
      !Number.isSafeInteger(budget)
      || budget < 1024
      || budget >= maxTokens
    ) {
      throw new TypeError(
        `${label}.budget_tokens must be a safe integer greater than or equal to 1024 and less than max_tokens`,
      )
    }
    return {
      type,
      budget_tokens: budget,
      ...(hasDisplay ? { display: value.display } : {}),
    }
  }

  return {
    type,
    ...(hasDisplay ? { display: value.display } : {}),
  }
}

function optionIsPresent(value, key) {
  return Object.hasOwn(value, key) && value[key] !== undefined
}

function normalizeSelectedOption({
  protocolOptions,
  convenienceOptions,
  genericKey,
  convenienceKey,
  normalize,
}) {
  const hasGeneric = optionIsPresent(protocolOptions, genericKey)
  const hasConvenience = optionIsPresent(convenienceOptions, convenienceKey)
  if (!hasGeneric && !hasConvenience) return undefined

  const genericValue = hasGeneric
    ? normalize(protocolOptions[genericKey], `protocolOptions.${genericKey}`)
    : undefined
  const convenienceValue = hasConvenience
    ? normalize(convenienceOptions[convenienceKey], convenienceKey)
    : undefined

  if (
    hasGeneric
    && hasConvenience
    && stableJsonStringify(genericValue) !== stableJsonStringify(convenienceValue)
  ) {
    throw new TypeError(`protocolOptions.${genericKey} conflicts with ${convenienceKey}`)
  }
  return hasConvenience ? convenienceValue : genericValue
}

function copyUnknownProtocolOptions(protocolOptions) {
  const copy = {}
  for (const key of Object.keys(protocolOptions)) {
    if (PROTOCOL_OPTION_KEYS.has(key)) continue
    Object.defineProperty(copy, key, {
      value: copyPlainData(protocolOptions[key], `protocolOptions.${key}`),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return copy
}

function normalizeOptionSelection({
  protocolOptions,
  convenienceOptions,
  maxTokens,
  defaultVersion,
}) {
  assertPlainObject(protocolOptions, 'protocolOptions')
  assertPlainObject(convenienceOptions, 'Anthropic convenience options')
  assertAllowedKeys(
    convenienceOptions,
    CONVENIENCE_OPTION_KEYS,
    'Anthropic convenience options',
  )
  assertEffectiveMaxTokens(maxTokens)

  const version = normalizeSelectedOption({
    protocolOptions,
    convenienceOptions,
    genericKey: 'version',
    convenienceKey: 'anthropicVersion',
    normalize: normalizeVersion,
  })
  const beta = normalizeSelectedOption({
    protocolOptions,
    convenienceOptions,
    genericKey: 'beta',
    convenienceKey: 'anthropicBeta',
    normalize: normalizeAnthropicBeta,
  })
  const thinking = normalizeSelectedOption({
    protocolOptions,
    convenienceOptions,
    genericKey: 'thinking',
    convenienceKey: 'anthropicThinking',
    normalize: (value, label) => normalizeAnthropicThinking(value, { maxTokens, label }),
  })

  return {
    ...copyUnknownProtocolOptions(protocolOptions),
    ...(version !== undefined
      ? { version }
      : defaultVersion !== undefined
        ? { version: defaultVersion }
        : {}),
    ...(beta !== undefined ? { beta } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
  }
}

/**
 * Normalize adapter-owned Anthropic options. Generic options and convenience
 * aliases may coexist only when their normalized meanings are identical.
 */
export function normalizeAnthropicProtocolOptions({
  protocolOptions = {},
  convenienceOptions = {},
  maxTokens = DEFAULT_ANTHROPIC_MAX_TOKENS,
} = {}) {
  return normalizeOptionSelection({
    protocolOptions,
    convenienceOptions,
    maxTokens,
    defaultVersion: DEFAULT_ANTHROPIC_VERSION,
  })
}

/**
 * Derive options for sidecars/subagents/MCP sampling. Sidecars inherit only
 * version and beta. Their thinking config must be supplied explicitly.
 */
export function deriveAnthropicProtocolOptions({
  parentOptions,
  overrides,
  convenienceOptions = {},
  purpose,
  maxTokens = DEFAULT_ANTHROPIC_MAX_TOKENS,
} = {}) {
  assertEffectiveMaxTokens(maxTokens)
  const hasParentOptions = parentOptions !== undefined
  const normalizedParent = hasParentOptions
    ? normalizeAnthropicProtocolOptions({
        protocolOptions: parentOptions,
        maxTokens,
      })
    : undefined
  const inherited = normalizedParent === undefined
    ? {}
    : purpose === 'sidecar'
      ? {
          version: normalizedParent.version,
          ...(normalizedParent.beta !== undefined
            ? { beta: copyPlainData(normalizedParent.beta, 'parentOptions.beta') }
            : {}),
        }
      : copyPlainData(normalizedParent, 'parentOptions')

  const hasConvenience = Object.keys(convenienceOptions).length > 0
  if (overrides === undefined && !hasConvenience) return inherited

  const explicit = normalizeOptionSelection({
    protocolOptions: overrides ?? {},
    convenienceOptions,
    maxTokens,
    defaultVersion: undefined,
  })
  const derived = { ...inherited, ...explicit }
  if (derived.thinking !== undefined) {
    derived.thinking = normalizeAnthropicThinking(derived.thinking, { maxTokens })
  }
  return derived
}

/** Build Anthropic authentication/version headers from normalized options. */
export function createAnthropicHeaders({
  apiKey,
  protocolOptions = {},
  convenienceOptions = {},
  maxTokens = DEFAULT_ANTHROPIC_MAX_TOKENS,
} = {}) {
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    throw new TypeError('apiKey must be a non-empty string')
  }
  const options = normalizeAnthropicProtocolOptions({
    protocolOptions,
    convenienceOptions,
    maxTokens,
  })
  return {
    'Content-Type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': options.version,
    ...(options.beta !== undefined
      ? { 'anthropic-beta': options.beta.join(',') }
      : {}),
  }
}
