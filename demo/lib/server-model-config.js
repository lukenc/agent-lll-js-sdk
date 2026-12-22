import {
  ANTHROPIC_MESSAGES_PROTOCOL,
  DEFAULT_ANTHROPIC_VERSION,
  LLM_PROTOCOLS,
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  OPENAI_RESPONSES_PROTOCOL,
} from '../../src/index.js'

const KEY_ENV_BY_PROVIDER = Object.freeze({
  openai: ['OPENAI_API_KEY'],
  'openai-responses': ['OPENAI_RESPONSES_API_KEY', 'OPENAI_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  qwen: ['DASHSCOPE_API_KEY', 'QWEN_API_KEY'],
  moonshot: ['MOONSHOT_API_KEY'],
  zhipu: ['ZHIPU_API_KEY'],
  'x-grok': ['XAI_API_KEY', 'GROK_API_KEY'],
  xiaomi: ['MIMO_API_KEY'],
})

const DEFAULT_MODEL_BY_PROVIDER = Object.freeze({
  openai: 'gpt-4',
  'openai-responses': 'gpt-4',
  deepseek: 'deepseek-flash',
  anthropic: 'claude-sonnet-4-5',
  qwen: 'qwen-plus',
  moonshot: 'moonshot-v1-8k',
  zhipu: 'glm-4',
  'x-grok': 'grok-2-latest',
  xiaomi: 'mimo-v2.5',
})

const PATCH_KEYS = new Set([
  'provider',
  'protocol',
  'model',
  'url',
  'anthropicVersion',
  'anthropicBeta',
  'anthropicThinking',
  'openaiResponsesStore',
  'openaiResponsesInclude',
  'openaiResponsesReasoningSummary',
  'reasoningEffort',
  'maxOutputTokens',
  'vision',
])

function nonEmptyString(value, label, { optional = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (optional) return undefined
    throw new TypeError(`${label} must be a non-empty string`)
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
  return value.trim()
}

function envString(env, name) {
  return nonEmptyString(env[name], name, { optional: true })
}

function positiveInteger(value, label, { optional = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (optional) return undefined
    throw new TypeError(`${label} must be a positive safe integer`)
  }
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new TypeError(`${label} must be a positive safe integer`)
  }
  return parsed
}

function booleanValue(value, label, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'boolean') return value
  if (/^(1|true|yes|on)$/i.test(value)) return true
  if (/^(0|false|no|off)$/i.test(value)) return false
  throw new TypeError(`${label} must be one of 1/0, true/false, yes/no, on/off`)
}

function normalizeProtocol(value) {
  const protocol = value === undefined || value === null || value === ''
    ? OPENAI_CHAT_COMPLETIONS_PROTOCOL
    : nonEmptyString(value, 'protocol')
  if (!LLM_PROTOCOLS.includes(protocol)) {
    throw new TypeError(`protocol must be one of: ${LLM_PROTOCOLS.join(', ')}`)
  }
  return protocol
}

function normalizeProvider(value) {
  return nonEmptyString(value, 'provider').toLowerCase()
}

function normalizeBeta(value, label = 'anthropicBeta') {
  if (value === undefined || value === null || value === '') return undefined
  const values = Array.isArray(value) ? value : String(value).split(',')
  const result = []
  const seen = new Set()
  for (const item of values) {
    const beta = nonEmptyString(item, `${label} entry`)
    if (!seen.has(beta)) {
      seen.add(beta)
      result.push(beta)
    }
  }
  return result.length > 0 ? result : undefined
}

function cloneThinking(value) {
  if (value === undefined) return undefined
  return structuredClone(value)
}

/**
 * Parse the demo's explicit Anthropic thinking setting. Missing/off means the
 * option is omitted; no provider-owned thinking block or replay state enters
 * this configuration object.
 */
export function parseDemoAnthropicThinking(value, {
  budgetTokens,
  label = 'ANTHROPIC_THINKING',
} = {}) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'object' && !Array.isArray(value)) return cloneThinking(value)
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string or object`)

  const raw = value.trim()
  if (/^(off|omit|none)$/i.test(raw)) return undefined
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw)
    if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
      throw new TypeError(`${label} JSON must be an object`)
    }
    return parsed
  }
  if (raw === 'enabled') {
    return {
      type: 'enabled',
      budget_tokens: positiveInteger(budgetTokens ?? 1024, 'ANTHROPIC_THINKING_BUDGET'),
    }
  }
  if (['adaptive', 'between_tools', 'disabled'].includes(raw)) return { type: raw }
  throw new TypeError(`${label} must be adaptive, enabled, between_tools, disabled, off, or a JSON object`)
}

function parseOptionalBoolean(value, label) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'boolean') return value
  if (/^(1|true|yes|on)$/i.test(value)) return true
  if (/^(0|false|no|off)$/i.test(value)) return false
  throw new TypeError(`${label} must be a boolean`)
}

function parseResponsesStore(value) {
  return parseOptionalBoolean(value, 'openaiResponsesStore')
}

function normalizeResponsesInclude(value, label = 'openaiResponsesInclude') {
  if (value === undefined || value === null || value === '') return undefined
  const values = Array.isArray(value) ? value : String(value).split(',')
  const result = []
  const seen = new Set()
  for (const item of values) {
    const include = nonEmptyString(item, `${label} entry`)
    if (!seen.has(include)) {
      seen.add(include)
      result.push(include)
    }
  }
  return result.length > 0 ? result : undefined
}

function parseResponsesReasoningSummary(value, label = 'openaiResponsesReasoningSummary') {
  if (value === undefined || value === null || value === '') return undefined
  const normalized = nonEmptyString(value, label)
  if (/^(off|omit|none)$/i.test(normalized)) return undefined
  if (!['auto', 'concise', 'detailed'].includes(normalized)) {
    throw new TypeError(`${label} must be auto, concise, detailed, or off`)
  }
  return normalized
}

function firstConfiguredProvider(env) {
  for (const [provider, names] of Object.entries(KEY_ENV_BY_PROVIDER)) {
    if (names.some(name => envString(env, name))) return provider
  }
  return 'openai'
}

/** Resolve a credential separately from the safe model configuration. */
export function resolveDemoApiKey(env, provider) {
  const names = KEY_ENV_BY_PROVIDER[provider] ?? []
  for (const name of names) {
    const value = envString(env, name)
    if (value) return value
  }
  return envString(env, 'LLM_API_KEY')
}

/**
 * Resolve server-demo model settings from environment variables. Provider and
 * protocol are intentionally independent; absent protocol always remains the
 * historical OpenAI Chat Completions default.
 */
export function resolveDemoModelConfig(env = process.env) {
  const provider = normalizeProvider(envString(env, 'PROVIDER') ?? firstConfiguredProvider(env))
  const protocol = normalizeProtocol(envString(env, 'PROTOCOL') ?? envString(env, 'LLM_PROTOCOL'))
  const isResponses = protocol === OPENAI_RESPONSES_PROTOCOL || provider === 'openai-responses'
  const model = envString(env, 'MODEL')
    ?? (provider === 'anthropic' ? envString(env, 'ANTHROPIC_MODEL') : undefined)
    ?? (isResponses ? envString(env, 'OPENAI_RESPONSES_MODEL') : undefined)
    ?? DEFAULT_MODEL_BY_PROVIDER[provider]
    ?? 'gpt-4'
  const defaultResponsesUrl = protocol === OPENAI_RESPONSES_PROTOCOL && provider === 'openai'
    ? 'https://api.openai.com/v1/responses'
    : undefined
  const url = envString(env, 'LLM_URL')
    ?? (provider === 'anthropic' ? envString(env, 'ANTHROPIC_URL') : undefined)
    ?? (isResponses ? envString(env, 'OPENAI_RESPONSES_URL') : undefined)
    ?? defaultResponsesUrl
  const maxOutputTokens = positiveInteger(
    envString(env, 'CONTEXT_MAX_OUTPUT')
      ?? envString(env, 'MAX_OUTPUT_TOKENS')
      ?? (protocol === ANTHROPIC_MESSAGES_PROTOCOL ? envString(env, 'ANTHROPIC_MAX_TOKENS') : undefined)
      ?? (protocol === OPENAI_RESPONSES_PROTOCOL ? envString(env, 'OPENAI_RESPONSES_MAX_TOKENS') : undefined),
    'maxOutputTokens',
    { optional: true },
  )
  const visionRaw = envString(env, 'VISION')
    ?? (protocol === ANTHROPIC_MESSAGES_PROTOCOL ? envString(env, 'ANTHROPIC_VISION') : undefined)
    ?? (protocol === OPENAI_RESPONSES_PROTOCOL ? envString(env, 'OPENAI_RESPONSES_VISION') : undefined)
  const responsesStore = parseResponsesStore(envString(env, 'OPENAI_RESPONSES_STORE'))
  const responsesInclude = normalizeResponsesInclude(envString(env, 'OPENAI_RESPONSES_INCLUDE'))
  const responsesReasoningSummary = parseResponsesReasoningSummary(
    envString(env, 'OPENAI_RESPONSES_REASONING_SUMMARY'),
  )

  return Object.freeze({
    provider,
    protocol,
    model,
    ...(url ? { url } : {}),
    anthropicVersion: envString(env, 'ANTHROPIC_VERSION') ?? DEFAULT_ANTHROPIC_VERSION,
    anthropicBeta: normalizeBeta(envString(env, 'ANTHROPIC_BETA')),
    anthropicThinking: parseDemoAnthropicThinking(envString(env, 'ANTHROPIC_THINKING'), {
      budgetTokens: envString(env, 'ANTHROPIC_THINKING_BUDGET'),
    }),
    ...(responsesStore !== undefined ? { openaiResponsesStore: responsesStore } : {}),
    ...(responsesInclude !== undefined ? { openaiResponsesInclude: responsesInclude } : {}),
    ...(responsesReasoningSummary !== undefined
      ? { openaiResponsesReasoningSummary: responsesReasoningSummary }
      : {}),
    reasoningEffort: envString(env, 'REASONING_EFFORT')
      ?? (protocol === ANTHROPIC_MESSAGES_PROTOCOL ? envString(env, 'ANTHROPIC_EFFORT') : undefined)
      ?? (protocol === OPENAI_RESPONSES_PROTOCOL ? envString(env, 'OPENAI_RESPONSES_EFFORT') : undefined),
    maxOutputTokens,
    vision: booleanValue(visionRaw, 'vision', false),
  })
}

/** Apply a credential-free runtime patch received by the server demo. */
export function patchDemoModelConfig(current, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('model config must be an object')
  }
  for (const key of Object.keys(patch)) {
    if (!PATCH_KEYS.has(key)) throw new TypeError(`unsupported model config field: ${key}`)
  }

  const next = {
    ...current,
    ...(Object.hasOwn(patch, 'provider') ? { provider: normalizeProvider(patch.provider) } : {}),
    ...(Object.hasOwn(patch, 'protocol') ? { protocol: normalizeProtocol(patch.protocol) } : {}),
    ...(Object.hasOwn(patch, 'model') ? { model: nonEmptyString(patch.model, 'model') } : {}),
    ...(Object.hasOwn(patch, 'url')
      ? { url: nonEmptyString(patch.url, 'url', { optional: true }) }
      : {}),
    ...(Object.hasOwn(patch, 'anthropicVersion')
      ? { anthropicVersion: nonEmptyString(patch.anthropicVersion, 'anthropicVersion') }
      : {}),
    ...(Object.hasOwn(patch, 'anthropicBeta')
      ? { anthropicBeta: normalizeBeta(patch.anthropicBeta) }
      : {}),
    ...(Object.hasOwn(patch, 'anthropicThinking')
      ? { anthropicThinking: parseDemoAnthropicThinking(patch.anthropicThinking, { label: 'anthropicThinking' }) }
      : {}),
    ...(Object.hasOwn(patch, 'openaiResponsesStore')
      ? { openaiResponsesStore: parseResponsesStore(patch.openaiResponsesStore) }
      : {}),
    ...(Object.hasOwn(patch, 'openaiResponsesInclude')
      ? { openaiResponsesInclude: normalizeResponsesInclude(patch.openaiResponsesInclude) }
      : {}),
    ...(Object.hasOwn(patch, 'openaiResponsesReasoningSummary')
      ? { openaiResponsesReasoningSummary: parseResponsesReasoningSummary(patch.openaiResponsesReasoningSummary) }
      : {}),
    ...(Object.hasOwn(patch, 'reasoningEffort')
      ? { reasoningEffort: nonEmptyString(patch.reasoningEffort, 'reasoningEffort', { optional: true }) }
      : {}),
    ...(Object.hasOwn(patch, 'maxOutputTokens')
      ? { maxOutputTokens: positiveInteger(patch.maxOutputTokens, 'maxOutputTokens', { optional: true }) }
      : {}),
    ...(Object.hasOwn(patch, 'vision')
      ? { vision: booleanValue(patch.vision, 'vision') }
      : {}),
  }
  if (next.url === undefined) delete next.url
  if (next.openaiResponsesStore === undefined) delete next.openaiResponsesStore
  if (next.openaiResponsesInclude === undefined) delete next.openaiResponsesInclude
  if (next.openaiResponsesReasoningSummary === undefined) delete next.openaiResponsesReasoningSummary
  if (
    next.protocol === OPENAI_RESPONSES_PROTOCOL
    && next.provider === 'openai'
    && next.url === undefined
  ) {
    next.url = 'https://api.openai.com/v1/responses'
  }
  return Object.freeze(next)
}

function safeEndpointUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.href
  } catch {
    return null
  }
}

function finiteToken(value) {
  return Number.isFinite(value) && value >= 0 ? value : null
}

/** Strict allow-list projection of one llm.call event for demo status/UI use. */
export function summarizeDemoLlmCall(event) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return null
  const requestId = typeof event['gen_ai.response.request_id'] === 'string'
    ? event['gen_ai.response.request_id']
    : null
  return {
    system: typeof event['gen_ai.system'] === 'string' ? event['gen_ai.system'] : null,
    operation: typeof event['gen_ai.operation.name'] === 'string' ? event['gen_ai.operation.name'] : null,
    requestModel: typeof event['gen_ai.request.model'] === 'string' ? event['gen_ai.request.model'] : null,
    responseModel: typeof event['gen_ai.response.model'] === 'string' ? event['gen_ai.response.model'] : null,
    finishReasons: Array.isArray(event['gen_ai.response.finish_reasons'])
      ? event['gen_ai.response.finish_reasons'].filter(value => typeof value === 'string')
      : [],
    usage: {
      input_tokens: finiteToken(event['gen_ai.usage.input_tokens']),
      output_tokens: finiteToken(event['gen_ai.usage.output_tokens']),
      cached_tokens: finiteToken(event['gen_ai.usage.cached_tokens']),
      reasoning_tokens: finiteToken(event['gen_ai.usage.reasoning_tokens']),
    },
    requestId,
    durationMs: Number.isFinite(event['gen_ai.client.operation.duration'])
      ? event['gen_ai.client.operation.duration']
      : null,
    ok: event.ok === true,
  }
}

function publicThinking(value) {
  if (value === undefined) return null
  const type = typeof value?.type === 'string' ? value.type : null
  if (!type) return null
  return {
    type,
    ...(Number.isSafeInteger(value.budget_tokens) ? { budget_tokens: value.budget_tokens } : {}),
    ...(typeof value.display === 'string' ? { display: value.display } : {}),
  }
}

/** Build a credential-free, provider-state-free status object. */
export function buildDemoModelStatus(config, agent) {
  const llmCalls = agent?.getLastRunMetrics?.()?.llmCalls
  const lastCall = Array.isArray(llmCalls) && llmCalls.length > 0
    ? summarizeDemoLlmCall(llmCalls[llmCalls.length - 1])
    : null
  const protocolOptions = agent?.mainTarget?.protocolOptions ?? {}
  const effectiveProtocol = agent?.mainTarget?.protocol ?? config.protocol
  const isResponses = effectiveProtocol === OPENAI_RESPONSES_PROTOCOL
  const responsesStore = isResponses ? (protocolOptions.store ?? config.openaiResponsesStore) : config.openaiResponsesStore
  const responsesInclude = isResponses && Array.isArray(protocolOptions.include)
    ? protocolOptions.include.slice()
    : config.openaiResponsesInclude?.slice() ?? []
  const responsesSummary = isResponses
    ? (protocolOptions.reasoningSummary ?? config.openaiResponsesReasoningSummary)
    : config.openaiResponsesReasoningSummary
  return {
    provider: config.provider,
    protocol: effectiveProtocol,
    model: agent?.model ?? config.model,
    url: safeEndpointUrl(agent?.url ?? config.url),
    credentialConfigured: Boolean(agent),
    vision: config.vision === true,
    reasoningEffort: config.reasoningEffort ?? null,
    maxOutputTokens: config.maxOutputTokens ?? null,
    anthropic: {
      version: protocolOptions.version ?? config.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION,
      beta: Array.isArray(protocolOptions.beta)
        ? protocolOptions.beta.slice()
        : config.anthropicBeta?.slice() ?? [],
      thinking: publicThinking(protocolOptions.thinking ?? config.anthropicThinking),
    },
    responses: {
      store: typeof responsesStore === 'boolean' ? responsesStore : null,
      include: responsesInclude,
      reasoningSummary: typeof responsesSummary === 'string' ? responsesSummary : null,
    },
    observability: lastCall,
  }
}

/** Replacer used only for RuntimeHistory snapshots sent by the demo server. */
export function redactDemoContextJson(key, value) {
  if (key === 'provider_state') {
    return value && typeof value === 'object'
      ? { protocol: value.protocol ?? null, mode: value.mode ?? null, redacted: true }
      : { redacted: true }
  }
  if (key === 'provider_content') {
    return value && typeof value === 'object'
      ? { protocol: value.protocol ?? null, redacted: true }
      : { redacted: true }
  }
  if (key === 'url' && typeof value === 'string' && value.startsWith('data:')) {
    return `data:…(${value.length} chars)`
  }
  return value
}
