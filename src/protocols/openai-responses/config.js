import { stableJsonStringify } from '../stable-json.js'

const PROTOCOL_OPTION_KEYS = new Set([
  'store',
  'include',
  'reasoningSummary',
  'parallelToolCalls',
  'truncation',
  'serviceTier',
  'metadata',
  'promptCacheKey',
  'safetyIdentifier',
  'user',
  'topP',
  'text',
  'maxToolCalls',
  'serverTools',
])
const CONVENIENCE_OPTION_KEYS = Object.freeze([
  'openaiResponsesStore',
  'openaiResponsesInclude',
  'openaiResponsesReasoningSummary',
])
const CONVENIENCE_OPTION_KEY_SET = new Set(CONVENIENCE_OPTION_KEYS)
const REASONING_SUMMARIES = Object.freeze(['auto', 'concise', 'detailed'])
const REASONING_SUMMARY_SET = new Set(REASONING_SUMMARIES)
const TRUNCATIONS = Object.freeze(['auto', 'disabled'])
const TRUNCATION_SET = new Set(TRUNCATIONS)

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

function normalizeBoolean(value, label) {
  if (typeof value !== 'boolean') throw new TypeError(`${label} must be a boolean`)
  return value
}

function normalizeString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
  return value
}

function normalizeInclude(value, label = 'protocolOptions.include') {
  if (value === undefined) return undefined
  const values = typeof value === 'string' ? [value] : value
  if (!Array.isArray(values)) {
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

function normalizeReasoningSummary(value, label = 'protocolOptions.reasoningSummary') {
  if (!REASONING_SUMMARY_SET.has(value)) {
    throw new TypeError(`${label} must be one of: ${REASONING_SUMMARIES.join(', ')}`)
  }
  return value
}

function normalizeTruncation(value, label = 'protocolOptions.truncation') {
  if (!TRUNCATION_SET.has(value)) {
    throw new TypeError(`${label} must be one of: ${TRUNCATIONS.join(', ')}`)
  }
  return value
}

function normalizeTopP(value, label = 'protocolOptions.topP') {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError(`${label} must be a finite number between 0 and 1`)
  }
  return value
}

function normalizeMaxToolCalls(value, label = 'protocolOptions.maxToolCalls') {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive safe integer`)
  }
  return value
}

function normalizeMetadata(value, label = 'protocolOptions.metadata') {
  assertPlainObject(value, label)
  const copy = {}
  for (const key of Object.keys(value)) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError(`${label} keys must be non-empty strings`)
    }
    const item = value[key]
    if (typeof item !== 'string') {
      throw new TypeError(`${label} values must be strings`)
    }
    Object.defineProperty(copy, key, {
      value: item,
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return copy
}

function normalizeText(value, label = 'protocolOptions.text') {
  assertPlainObject(value, label)
  return copyPlainData(value, label)
}

function normalizeServerTools(value, label = 'protocolOptions.serverTools') {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`)
  return value.map((tool, index) => {
    const itemLabel = `${label}[${index}]`
    assertPlainObject(tool, itemLabel)
    if (typeof tool.type !== 'string' || tool.type.trim().length === 0) {
      throw new TypeError(`${itemLabel}.type must be a non-empty string`)
    }
    if (tool.type === 'function') {
      throw new TypeError(`${itemLabel}.type must identify a server tool, not a local function`)
    }
    return copyPlainData(tool, itemLabel)
  })
}

const PROTOCOL_OPTION_NORMALIZERS = Object.freeze({
  store: (value, label) => normalizeBoolean(value, label),
  include: (value, label) => normalizeInclude(value, label),
  reasoningSummary: (value, label) => normalizeReasoningSummary(value, label),
  parallelToolCalls: (value, label) => normalizeBoolean(value, label),
  truncation: (value, label) => normalizeTruncation(value, label),
  serviceTier: (value, label) => normalizeString(value, label),
  metadata: (value, label) => normalizeMetadata(value, label),
  promptCacheKey: (value, label) => normalizeString(value, label),
  safetyIdentifier: (value, label) => normalizeString(value, label),
  user: (value, label) => normalizeString(value, label),
  topP: (value, label) => normalizeTopP(value, label),
  text: (value, label) => normalizeText(value, label),
  maxToolCalls: (value, label) => normalizeMaxToolCalls(value, label),
  serverTools: (value, label) => normalizeServerTools(value, label),
})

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

function normalizeOptionSelection({ protocolOptions, convenienceOptions }) {
  assertPlainObject(protocolOptions, 'protocolOptions')
  assertPlainObject(convenienceOptions, 'OpenAI Responses convenience options')
  assertAllowedKeys(
    convenienceOptions,
    CONVENIENCE_OPTION_KEY_SET,
    'OpenAI Responses convenience options',
  )

  const normalized = copyUnknownProtocolOptions(protocolOptions)
  for (const key of Object.keys(PROTOCOL_OPTION_NORMALIZERS)) {
    const value = normalizeSelectedOption({
      protocolOptions,
      convenienceOptions,
      genericKey: key,
      convenienceKey: `openaiResponses${key[0].toUpperCase()}${key.slice(1)}`,
      normalize: PROTOCOL_OPTION_NORMALIZERS[key],
    })
    if (value !== undefined) normalized[key] = value
  }
  return normalized
}

/**
 * Normalize adapter-owned OpenAI Responses options. Generic options and
 * convenience aliases may coexist only when their normalized meanings match.
 */
export function normalizeOpenAIResponsesProtocolOptions({
  protocolOptions = {},
  convenienceOptions = {},
} = {}) {
  return normalizeOptionSelection({ protocolOptions, convenienceOptions })
}

/**
 * Derive options for sidecars/subagents/MCP sampling. Sidecars inherit only
 * transport-level storage/truncation/service-tier options; everything else is
 * inherited for subagents and MCP sampling.
 */
export function deriveOpenAIResponsesProtocolOptions({
  parentOptions,
  overrides,
  convenienceOptions = {},
  purpose,
} = {}) {
  const normalizedParent = parentOptions === undefined
    ? undefined
    : normalizeOpenAIResponsesProtocolOptions({ protocolOptions: parentOptions })
  let inherited = {}
  if (normalizedParent !== undefined) {
    if (purpose === 'sidecar') {
      inherited = {
        ...(normalizedParent.store !== undefined ? { store: normalizedParent.store } : {}),
        ...(normalizedParent.truncation !== undefined
          ? { truncation: normalizedParent.truncation }
          : {}),
        ...(normalizedParent.serviceTier !== undefined
          ? { serviceTier: normalizedParent.serviceTier }
          : {}),
      }
    } else {
      inherited = copyPlainData(normalizedParent, 'parentOptions')
    }
  }

  const hasConvenience = Object.keys(convenienceOptions).length > 0
  if (overrides === undefined && !hasConvenience) return inherited

  const explicit = normalizeOptionSelection({
    protocolOptions: overrides ?? {},
    convenienceOptions,
  })
  return { ...inherited, ...explicit }
}

/** Build OpenAI Responses authorization headers. */
export function createOpenAIResponsesHeaders({ apiKey } = {}) {
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    throw new TypeError('apiKey must be a non-empty string')
  }
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`,
  }
}
