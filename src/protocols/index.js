import { openAIChatCompletionsAdapter } from './openai-chat-completions.js'
import { validateProviderReplay } from '../model-io/provider-state.js'
import { DEFAULT_ANTHROPIC_VERSION } from './anthropic/config.js'
import { createAnthropicMessagesAdapter } from './anthropic/index.js'
import { createOpenAIResponsesAdapter } from './openai-responses/index.js'

export const OPENAI_CHAT_COMPLETIONS_PROTOCOL = 'openai-chat-completions'
export const ANTHROPIC_MESSAGES_PROTOCOL = 'anthropic-messages'
export const OPENAI_RESPONSES_PROTOCOL = 'openai-responses'
export { DEFAULT_ANTHROPIC_VERSION }

function dispatchValidateProviderReplay(validation) {
  return validateProviderReplay({
    ...validation,
    resolveAdapter: resolveProtocolAdapter,
  })
}

const anthropicMessagesAdapter = createAnthropicMessagesAdapter({
  validateProviderReplay: dispatchValidateProviderReplay,
})

const openAIResponsesAdapter = createOpenAIResponsesAdapter({
  validateProviderReplay: dispatchValidateProviderReplay,
})

// The registry is intentionally module-private. Protocol implementations are built in,
// and hosts cannot add, remove, or replace entries at runtime.
const BUILTIN_PROTOCOL_REGISTRY = new Map([
  [OPENAI_CHAT_COMPLETIONS_PROTOCOL, openAIChatCompletionsAdapter],
  [ANTHROPIC_MESSAGES_PROTOCOL, anthropicMessagesAdapter],
  [OPENAI_RESPONSES_PROTOCOL, openAIResponsesAdapter],
])

export const LLM_PROTOCOLS = Object.freeze([...BUILTIN_PROTOCOL_REGISTRY.keys()])

/**
 * Normalize a public protocol option against the closed built-in registry.
 * Missing values preserve the historical OpenAI Chat Completions default.
 */
export function normalizeProtocol(value, name = 'protocol') {
  if (value == null) return OPENAI_CHAT_COMPLETIONS_PROTOCOL

  const registered = BUILTIN_PROTOCOL_REGISTRY.get(value)
  if (registered) return registered.protocol

  const optionName = typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_.]*$/.test(name)
    ? name
    : 'protocol'
  throw new TypeError(
    `Invalid ${optionName} ${formatInvalidScalar(value)}. ` +
    `Expected one of: ${LLM_PROTOCOLS.join(', ')}.`,
  )
}

/**
 * Resolve one frozen built-in adapter for internal runtime use. The registry
 * itself remains module-private and cannot be extended or replaced by hosts.
 */
export function resolveProtocolAdapter(value) {
  const protocol = normalizeProtocol(value)
  return BUILTIN_PROTOCOL_REGISTRY.get(protocol)
}

export { LlmProtocolAdaptationError } from './errors.js'

function formatInvalidScalar(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (value === null) return 'null'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN'
    if (value === Infinity) return 'Infinity'
    if (value === -Infinity) return '-Infinity'
    return String(value)
  }
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'boolean' || typeof value === 'undefined') return String(value)
  if (typeof value === 'symbol') return String(value)
  return Array.isArray(value) ? '[array]' : `[${typeof value}]`
}
