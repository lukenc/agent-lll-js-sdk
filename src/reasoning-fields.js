/**
 * OpenAI-compatible string reasoning fields. Kept separate from adapter routing
 * so protocol adapters can use these helpers without creating a registry cycle.
 */

/** Recognized string reasoning fields, in read priority order. */
export const REASONING_FIELDS = Object.freeze(['reasoning_content', 'reasoning'])

const isAssistant = message => message != null && message.role === 'assistant'
const fieldsOf = message => REASONING_FIELDS.filter(
  field => typeof message?.[field] === 'string',
)
const hasToolCalls = message => (
  Array.isArray(message?.tool_calls) && message.tool_calls.length > 0
)
const needsEcho = message => (
  isAssistant(message) && hasToolCalls(message) && fieldsOf(message).length === 0
)

/** Read only OpenAI-compatible string reasoning fields. */
export function stringReasoningText(message) {
  const fields = fieldsOf(message)
  if (fields.length === 0) return undefined
  return fields.map(field => message[field]).find(value => value.length > 0) ?? ''
}

/** Preserve provider-returned string reasoning fields under their original names. */
export function withReasoning(entry, source) {
  const fields = fieldsOf(source)
  if (fields.length === 0) return entry
  const out = { ...entry }
  for (const field of fields) out[field] = source[field]
  return out
}

/**
 * Fill missing reasoning fields on assistant tool calls after a conversation has
 * entered an OpenAI-compatible reasoning mode. This only modifies copies.
 */
export function fillReasoningEcho(messages) {
  if (!Array.isArray(messages)) return messages
  const seen = new Set()
  for (const message of messages) {
    if (!isAssistant(message)) continue
    for (const field of fieldsOf(message)) seen.add(field)
  }
  if (seen.size === 0 || !messages.some(needsEcho)) return messages

  const blanks = Object.fromEntries([...seen].map(field => [field, '']))
  return messages.map(message => (needsEcho(message) ? { ...message, ...blanks } : message))
}
