import { createLocalToolResult, createNormalizedToolCall } from './model-result.js'
import {
  cloneProviderState,
  projectProviderStateToCanonicalEntry,
} from './provider-state.js'

/**
 * Protocol-neutral model request primitives.
 *
 * This module is deliberately limited to runtime semantics. It accepts canonical
 * messages at one boundary, but never stores endpoint credentials or supplier
 * wire envelopes (`messages`, `choices`, Anthropic content blocks, and so on) in
 * the resulting ModelRequest.
 */

export const MODEL_INPUT_KINDS = Object.freeze({
  MESSAGE: 'message',
  LOCAL_TOOL_CALL: 'local_tool_call',
  LOCAL_TOOL_RESULT: 'local_tool_result',
  PROVIDER_REPLAY: 'provider_replay',
})

export const MODEL_CONTENT_KINDS = Object.freeze({
  TEXT: 'text',
  IMAGE: 'image',
})

export const MODEL_INSTRUCTION_SCOPES = Object.freeze({
  CONVERSATION: 'conversation',
  TURN: 'turn',
})

export const MODEL_INSTRUCTION_ROLES = Object.freeze({
  SYSTEM: 'system',
  DEVELOPER: 'developer',
})

export const MODEL_MESSAGE_ROLES = Object.freeze({
  SYSTEM: 'system',
  USER: 'user',
  ASSISTANT: 'assistant',
})

export const GENERATION_HINT_KEYS = Object.freeze([
  'maxOutputTokens',
  'temperature',
  'reasoningEffort',
  'stopSequences',
  'toolChoice',
])

const INPUT_KIND_VALUES = new Set(Object.values(MODEL_INPUT_KINDS))
const CONTENT_KIND_VALUES = new Set(Object.values(MODEL_CONTENT_KINDS))
const INSTRUCTION_SCOPE_VALUES = new Set(Object.values(MODEL_INSTRUCTION_SCOPES))
const INSTRUCTION_ROLE_VALUES = new Set(Object.values(MODEL_INSTRUCTION_ROLES))
const MESSAGE_ROLE_VALUES = new Set(Object.values(MODEL_MESSAGE_ROLES))
const GENERATION_KEYS = new Set(GENERATION_HINT_KEYS)

const MODEL_REQUEST_KEYS = new Set([
  'model',
  'instructions',
  'input',
  'tools',
  'generation',
  // ProtocolTarget is implemented separately. ModelRequest only takes a safe
  // snapshot when a target has already been constructed by that boundary.
  'target',
])
const INSTRUCTION_KEYS = new Set(['scope', 'role', 'content'])
const MESSAGE_ENTRY_KEYS = new Set(['kind', 'role', 'content', 'providerState'])
const TOOL_CALL_ENTRY_KEYS = new Set(['kind', 'call', 'providerState'])
const TOOL_RESULT_ENTRY_KEYS = new Set(['kind', 'result'])
const PROVIDER_REPLAY_ENTRY_KEYS = new Set(['kind', 'state'])
const LOCAL_TOOL_CALL_KEYS = new Set([
  'id',
  'name',
  'arguments',
  'argumentsJson',
  'executable',
  'errorCode',
])
const LOCAL_TOOL_RESULT_KEYS = new Set(['callId', 'name', 'content', 'isError'])
const LOCAL_FUNCTION_TOOL_KEYS = new Set(['name', 'description', 'inputSchema'])
const TARGET_KEYS = new Set(['protocol', 'protocolOptions'])

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) throw new TypeError(`${label} must be a plain object`)
}

function assertArray(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`)
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
}

function assertAllowedKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`${label} contains unsupported field ${JSON.stringify(key)}`)
  }
}

/**
 * Copies JSON-like runtime data without preserving caller prototypes or object
 * identity. This is used for schemas, arguments, content parts, and protocol
 * options. ProviderState uses its own opaque structured-clone contract instead.
 */
function cloneJsonValue(value, label, stack = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${label} must contain only finite numbers`)
    return value
  }
  if (typeof value !== 'object') throw new TypeError(`${label} must contain only JSON-compatible values`)
  if (stack.has(value)) throw new TypeError(`${label} must not contain circular references`)

  stack.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) => cloneJsonValue(item, `${label}[${index}]`, stack))
    }
    assertPlainObject(value, label)
    const out = {}
    for (const key of Object.keys(value)) {
      const copied = cloneJsonValue(value[key], `${label}.${key}`, stack)
      // Assignment to __proto__ mutates an ordinary object's prototype. Define
      // every copied field explicitly so caller-controlled schema keys stay data.
      Object.defineProperty(out, key, {
        value: copied,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return out
  } finally {
    stack.delete(value)
  }
}

function cloneModelContent(content, label, { canonical = false } = {}) {
  if (typeof content === 'string') return content
  assertArray(content, label)

  return content.map((part, index) => {
    const partLabel = `${label}[${index}]`
    assertPlainObject(part, partLabel)

    if (part.kind === MODEL_CONTENT_KINDS.TEXT) {
      if (typeof part.text !== 'string') throw new TypeError(`${partLabel}.text must be a string`)
      return { kind: MODEL_CONTENT_KINDS.TEXT, text: part.text }
    }
    if (part.kind === MODEL_CONTENT_KINDS.IMAGE) {
      assertNonEmptyString(part.url, `${partLabel}.url`)
      return { kind: MODEL_CONTENT_KINDS.IMAGE, url: part.url }
    }

    // Canonical messages currently use OpenAI-style content parts. Conversion
    // happens only at this boundary; the wire names never enter ModelRequest.
    if (canonical && part.type === 'text' && typeof part.text === 'string') {
      return { kind: MODEL_CONTENT_KINDS.TEXT, text: part.text }
    }
    if (canonical && part.type === 'image_url') {
      const url = part.image_url?.url
      assertNonEmptyString(url, `${partLabel}.image_url.url`)
      return { kind: MODEL_CONTENT_KINDS.IMAGE, url }
    }

    const received = typeof part.kind === 'string' ? part.kind : part.type
    throw new TypeError(`${partLabel} has unsupported content kind ${JSON.stringify(received)}`)
  })
}

export function validateModelContent(content, label = 'content') {
  cloneModelContent(content, label)
  return true
}

export function createModelInstruction({
  scope = MODEL_INSTRUCTION_SCOPES.CONVERSATION,
  role = MODEL_INSTRUCTION_ROLES.SYSTEM,
  content,
} = {}) {
  if (!INSTRUCTION_SCOPE_VALUES.has(scope)) {
    throw new TypeError(`instruction.scope must be one of: ${[...INSTRUCTION_SCOPE_VALUES].join(', ')}`)
  }
  if (!INSTRUCTION_ROLE_VALUES.has(role)) {
    throw new TypeError(`instruction.role must be one of: ${[...INSTRUCTION_ROLE_VALUES].join(', ')}`)
  }
  return { scope, role, content: cloneModelContent(content, 'instruction.content') }
}

export function validateModelInstruction(instruction, label = 'instruction') {
  assertPlainObject(instruction, label)
  assertAllowedKeys(instruction, INSTRUCTION_KEYS, label)
  createModelInstruction(instruction)
  return true
}

export function createMessageInput({ role, content, providerState } = {}) {
  if (!MESSAGE_ROLE_VALUES.has(role)) {
    throw new TypeError(`message.role must be one of: ${[...MESSAGE_ROLE_VALUES].join(', ')}`)
  }
  const entry = {
    kind: MODEL_INPUT_KINDS.MESSAGE,
    role,
    content: cloneModelContent(content, 'message.content'),
  }
  if (providerState !== undefined && providerState !== null) {
    entry.providerState = cloneProviderState(providerState)
  }
  return entry
}

function copyLocalToolCall(call, label = 'localToolCall') {
  assertPlainObject(call, label)
  assertAllowedKeys(call, LOCAL_TOOL_CALL_KEYS, label)
  const normalized = createNormalizedToolCall(call)
  return {
    id: normalized.id,
    name: normalized.name,
    arguments: cloneJsonValue(normalized.arguments, `${label}.arguments`),
    argumentsJson: normalized.argumentsJson,
    executable: normalized.executable,
    ...(normalized.errorCode !== undefined ? { errorCode: normalized.errorCode } : {}),
  }
}

export function createLocalToolCallInput(call, { providerState } = {}) {
  const entry = {
    kind: MODEL_INPUT_KINDS.LOCAL_TOOL_CALL,
    call: copyLocalToolCall(call),
  }
  if (providerState !== undefined && providerState !== null) {
    entry.providerState = cloneProviderState(providerState)
  }
  return entry
}

export function validateLocalToolCall(call, label = 'localToolCall') {
  copyLocalToolCall(call, label)
  return true
}

function copyLocalToolResult(result, label = 'localToolResult') {
  assertPlainObject(result, label)
  assertAllowedKeys(result, LOCAL_TOOL_RESULT_KEYS, label)
  const content = cloneModelContent(result.content, `${label}.content`)
  return createLocalToolResult({
    callId: result.callId,
    ...(result.name !== undefined ? { name: result.name } : {}),
    content,
    ...(result.isError !== undefined ? { isError: result.isError } : {}),
  })
}

export function createLocalToolResultInput(result) {
  return {
    kind: MODEL_INPUT_KINDS.LOCAL_TOOL_RESULT,
    result: copyLocalToolResult(result),
  }
}

export function validateLocalToolResult(result, label = 'localToolResult') {
  copyLocalToolResult(result, label)
  return true
}

export function createProviderReplayInput(state) {
  return {
    kind: MODEL_INPUT_KINDS.PROVIDER_REPLAY,
    state: cloneProviderState(state),
  }
}

export function validateModelInputEntry(entry, label = 'inputEntry') {
  assertPlainObject(entry, label)
  if (!INPUT_KIND_VALUES.has(entry.kind)) {
    throw new TypeError(`${label}.kind must be one of: ${[...INPUT_KIND_VALUES].join(', ')}`)
  }

  switch (entry.kind) {
    case MODEL_INPUT_KINDS.MESSAGE:
      assertAllowedKeys(entry, MESSAGE_ENTRY_KEYS, label)
      createMessageInput(entry)
      break
    case MODEL_INPUT_KINDS.LOCAL_TOOL_CALL:
      assertAllowedKeys(entry, TOOL_CALL_ENTRY_KEYS, label)
      createLocalToolCallInput(entry.call, { providerState: entry.providerState })
      break
    case MODEL_INPUT_KINDS.LOCAL_TOOL_RESULT:
      assertAllowedKeys(entry, TOOL_RESULT_ENTRY_KEYS, label)
      createLocalToolResultInput(entry.result)
      break
    case MODEL_INPUT_KINDS.PROVIDER_REPLAY:
      assertAllowedKeys(entry, PROVIDER_REPLAY_ENTRY_KEYS, label)
      createProviderReplayInput(entry.state)
      break
  }
  return true
}

function copyModelInputEntry(entry, index) {
  validateModelInputEntry(entry, `input[${index}]`)
  switch (entry.kind) {
    case MODEL_INPUT_KINDS.MESSAGE:
      return createMessageInput(entry)
    case MODEL_INPUT_KINDS.LOCAL_TOOL_CALL:
      return createLocalToolCallInput(entry.call, { providerState: entry.providerState })
    case MODEL_INPUT_KINDS.LOCAL_TOOL_RESULT:
      return createLocalToolResultInput(entry.result)
    case MODEL_INPUT_KINDS.PROVIDER_REPLAY:
      return createProviderReplayInput(entry.state)
  }
}

export function createLocalFunctionTool(tool = {}) {
  assertPlainObject(tool, 'localFunctionTool')
  // Accept Tool_Def only at this projection boundary; the returned object never
  // keeps `parameters`, `execute`, or the OpenAI `function` wrapper.
  const inputSchema = tool.inputSchema ?? tool.parameters
  assertNonEmptyString(tool.name, 'localFunctionTool.name')
  if (typeof tool.description !== 'string') {
    throw new TypeError('localFunctionTool.description must be a string')
  }
  assertPlainObject(inputSchema, 'localFunctionTool.inputSchema')
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: cloneJsonValue(inputSchema, 'localFunctionTool.inputSchema'),
  }
}

export function validateLocalFunctionTool(tool, label = 'localFunctionTool') {
  assertPlainObject(tool, label)
  assertAllowedKeys(tool, LOCAL_FUNCTION_TOOL_KEYS, label)
  createLocalFunctionTool(tool)
  return true
}

export function createGenerationHints(generation = {}) {
  assertPlainObject(generation, 'generation')
  assertAllowedKeys(generation, GENERATION_KEYS, 'generation')
  const out = {}

  if (generation.maxOutputTokens !== undefined) {
    if (!Number.isSafeInteger(generation.maxOutputTokens) || generation.maxOutputTokens < 1) {
      throw new TypeError('generation.maxOutputTokens must be a positive safe integer')
    }
    out.maxOutputTokens = generation.maxOutputTokens
  }
  if (generation.temperature !== undefined) {
    if (typeof generation.temperature !== 'number' || !Number.isFinite(generation.temperature)) {
      throw new TypeError('generation.temperature must be a finite number')
    }
    out.temperature = generation.temperature
  }
  if (generation.reasoningEffort !== undefined) {
    assertNonEmptyString(generation.reasoningEffort, 'generation.reasoningEffort')
    out.reasoningEffort = generation.reasoningEffort
  }
  if (generation.stopSequences !== undefined) {
    assertArray(generation.stopSequences, 'generation.stopSequences')
    out.stopSequences = generation.stopSequences.map((sequence, index) => {
      if (typeof sequence !== 'string') {
        throw new TypeError(`generation.stopSequences[${index}] must be a string`)
      }
      return sequence
    })
  }
  if (generation.toolChoice !== undefined) {
    if (!['auto', 'required', 'none'].includes(generation.toolChoice)) {
      throw new TypeError('generation.toolChoice must be one of: auto, required, none')
    }
    out.toolChoice = generation.toolChoice
  }
  return out
}

export function validateGenerationHints(generation, label = 'generation') {
  assertPlainObject(generation, label)
  // Keep the public label in diagnostics while reusing the normalizer.
  for (const key of Object.keys(generation)) {
    if (!GENERATION_KEYS.has(key)) {
      throw new TypeError(`${label} contains unsupported field ${JSON.stringify(key)}`)
    }
  }
  createGenerationHints(generation)
  return true
}

function copyTargetSnapshot(target) {
  assertPlainObject(target, 'target')
  assertAllowedKeys(target, TARGET_KEYS, 'target')
  assertNonEmptyString(target.protocol, 'target.protocol')
  const protocolOptions = target.protocolOptions ?? {}
  assertPlainObject(protocolOptions, 'target.protocolOptions')
  return {
    protocol: target.protocol,
    protocolOptions: cloneJsonValue(protocolOptions, 'target.protocolOptions'),
  }
}

function canonicalToolCall(call, messageIndex, callIndex) {
  const label = `messages[${messageIndex}].tool_calls[${callIndex}]`
  assertPlainObject(call, label)
  assertNonEmptyString(call.id, `${label}.id`)
  assertPlainObject(call.function, `${label}.function`)
  assertNonEmptyString(call.function.name, `${label}.function.name`)

  return createNormalizedToolCall({
    id: call.id,
    name: call.function.name,
    arguments: call.function.arguments,
  })
}

/**
 * Converts Canonical_Message history into ordered protocol-neutral entries.
 * Leading system/developer messages become conversation instructions. A later
 * system message remains at its original position as a message input.
 *
 * ProviderState is authoritative for its assistant turn, so that turn becomes
 * one provider_replay entry rather than a lossy reconstruction from text/tool
 * compatibility fields.
 */
export function buildOrderedModelInput(messages, { resolveAdapter } = {}) {
  assertArray(messages, 'messages')
  const instructions = []
  const input = []
  let inLeadingInstructionEnvelope = true

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    const label = `messages[${index}]`
    assertPlainObject(message, label)
    const role = message.role

    if (inLeadingInstructionEnvelope && (role === 'system' || role === 'developer')) {
      instructions.push(createModelInstruction({
        scope: MODEL_INSTRUCTION_SCOPES.CONVERSATION,
        role,
        content: cloneModelContent(message.content, `${label}.content`, { canonical: true }),
      }))
      continue
    }
    inLeadingInstructionEnvelope = false

    if (role === 'system') {
      input.push(createMessageInput({
        role: MODEL_MESSAGE_ROLES.SYSTEM,
        content: cloneModelContent(message.content, `${label}.content`, { canonical: true }),
      }))
      continue
    }
    if (role === 'developer') {
      throw new TypeError(`${label}.role developer is only supported in the leading instruction envelope`)
    }
    if (role === 'user') {
      input.push(createMessageInput({
        role: MODEL_MESSAGE_ROLES.USER,
        content: cloneModelContent(message.content, `${label}.content`, { canonical: true }),
      }))
      continue
    }
    if (role === 'tool') {
      input.push(createLocalToolResultInput({
        callId: message.tool_call_id,
        ...(message.name !== undefined ? { name: message.name } : {}),
        content: cloneModelContent(message.content, `${label}.content`, { canonical: true }),
        ...(message.isError !== undefined ? { isError: message.isError } : {}),
      }))
      continue
    }
    if (role !== 'assistant') {
      throw new TypeError(`${label}.role is unsupported`)
    }

    if (message.provider_state !== undefined && message.provider_state !== null) {
      if (Object.hasOwn(message, 'provider_content')) {
        if (typeof resolveAdapter !== 'function') {
          throw new TypeError(
            `${label} requires adapter resolution to validate provider_content`,
          )
        }
        // Compatibility content is validation-only. The selected adapter owns
        // its shape and checks it against authoritative ProviderState; common
        // request construction never opens either opaque payload.
        projectProviderStateToCanonicalEntry({
          entry: message,
          providerState: message.provider_state,
          resolveAdapter,
          // This pass validates a public compatibility view before the wire
          // adapter receives its own replay projector. Opaque replay states
          // remain representable here and are still validated by that projector
          // before dispatch.
          validationOnly: true,
        })
      }
      input.push(createProviderReplayInput(message.provider_state))
      continue
    }

    const toolCalls = message.tool_calls
    if (toolCalls !== undefined) assertArray(toolCalls, `${label}.tool_calls`)
    if (message.content !== null && message.content !== undefined) {
      input.push(createMessageInput({
        role: MODEL_MESSAGE_ROLES.ASSISTANT,
        content: cloneModelContent(message.content, `${label}.content`, { canonical: true }),
      }))
    } else if (!toolCalls?.length) {
      input.push(createMessageInput({ role: MODEL_MESSAGE_ROLES.ASSISTANT, content: '' }))
    }
    for (let callIndex = 0; callIndex < (toolCalls?.length ?? 0); callIndex++) {
      input.push(createLocalToolCallInput(canonicalToolCall(toolCalls[callIndex], index, callIndex)))
    }
  }

  return { instructions, input }
}

/**
 * Constructs a credential-free ModelRequest. Unknown root fields are rejected
 * rather than silently retaining a supplier wire envelope or endpoint secret.
 */
export function createModelRequest(options = {}) {
  assertPlainObject(options, 'ModelRequest options')
  assertAllowedKeys(options, MODEL_REQUEST_KEYS, 'ModelRequest options')
  assertNonEmptyString(options.model, 'ModelRequest.model')

  const instructions = options.instructions ?? []
  const input = options.input ?? []
  const tools = options.tools ?? []
  assertArray(instructions, 'ModelRequest.instructions')
  assertArray(input, 'ModelRequest.input')
  assertArray(tools, 'ModelRequest.tools')

  const request = {
    model: options.model,
    instructions: instructions.map((instruction, index) => {
      validateModelInstruction(instruction, `instructions[${index}]`)
      return createModelInstruction(instruction)
    }),
    input: input.map(copyModelInputEntry),
    tools: tools.map((tool, index) => {
      validateLocalFunctionTool(tool, `tools[${index}]`)
      return createLocalFunctionTool(tool)
    }),
    generation: createGenerationHints(options.generation ?? {}),
  }
  if (options.target !== undefined) request.target = copyTargetSnapshot(options.target)
  return request
}

export function createModelRequestFromMessages({
  messages,
  resolveAdapter,
  ...options
} = {}) {
  const { instructions, input } = buildOrderedModelInput(messages, { resolveAdapter })
  if (options.instructions !== undefined || options.input !== undefined) {
    throw new TypeError('createModelRequestFromMessages does not accept instructions or input overrides')
  }
  return createModelRequest({ ...options, instructions, input })
}

export function validateModelRequest(request) {
  createModelRequest(request)
  return true
}
