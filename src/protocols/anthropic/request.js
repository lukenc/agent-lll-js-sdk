import { UnsupportedContentError } from '../../content/errors.js'
import { parseDataUrl, SUPPORTED_IMAGE_TYPES } from '../../content/image-meta.js'
import {
  MODEL_CONTENT_KINDS,
  MODEL_INPUT_KINDS,
  MODEL_MESSAGE_ROLES,
} from '../../model-io/model-request.js'
import {
  cloneProviderState,
  getProviderStateRouting,
} from '../../model-io/provider-state.js'
import { LlmProtocolAdaptationError } from '../errors.js'
import { stableJsonSha256 } from '../stable-json.js'
import {
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  createAnthropicHeaders,
  normalizeAnthropicProtocolOptions,
} from './config.js'

const PROTOCOL = 'anthropic-messages'
const DIRECT_BROWSER_HEADER = 'anthropic-dangerous-direct-browser-access'
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/
const SAFE_DIAGNOSTIC_VALUE = /^[A-Za-z0-9_.:/+-]{1,128}$/

const ADAPTATION_MESSAGES = Object.freeze({
  unsupported_role: 'Anthropic Messages cannot encode this message role.',
  unsupported_content: 'Anthropic Messages cannot safely encode this content.',
  invalid_tool_arguments: 'Anthropic Messages cannot encode invalid local tool arguments.',
  anthropic_thinking_prefix_mismatch: 'Anthropic replay prefix validation failed because its recorded system, tools, or earlier messages are unavailable or changed. Start a new conversation or restore the original prefix.',
})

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

function safeDiagnosticString(value) {
  return typeof value === 'string' && SAFE_DIAGNOSTIC_VALUE.test(value)
    ? value
    : undefined
}

function adaptationError(code, {
  role,
  contentType,
  messageIndex,
  toolCallId,
} = {}) {
  return new LlmProtocolAdaptationError(
    ADAPTATION_MESSAGES[code] ?? 'Anthropic Messages request adaptation failed.',
    {
      protocol: PROTOCOL,
      code,
      ...(safeDiagnosticString(role) !== undefined
        ? { role: safeDiagnosticString(role) }
        : {}),
      ...(safeDiagnosticString(contentType) !== undefined
        ? { contentType: safeDiagnosticString(contentType) }
        : {}),
      ...(Number.isSafeInteger(messageIndex) && messageIndex >= 0
        ? { messageIndex }
        : {}),
      ...(safeDiagnosticString(toolCallId) !== undefined
        ? { toolCallId: safeDiagnosticString(toolCallId) }
        : {}),
    },
  )
}

function cloneWireValue(value, label) {
  try {
    return structuredClone(value)
  } catch {
    throw new TypeError(`${label} must be structured-cloneable`)
  }
}

function textBlock(text) {
  if (typeof text !== 'string') throw new TypeError('text content must be a string')
  return { type: 'text', text }
}

function imageBlock(url, { role, messageIndex } = {}) {
  if (role === MODEL_MESSAGE_ROLES.ASSISTANT || role === MODEL_MESSAGE_ROLES.SYSTEM) {
    throw new UnsupportedContentError({ code: 'image_in_role', role })
  }
  if (typeof url !== 'string') {
    throw adaptationError('unsupported_content', {
      role,
      contentType: 'image-url',
      messageIndex,
    })
  }

  if (/^https?:\/\//i.test(url)) {
    return {
      type: 'image',
      source: { type: 'url', url },
    }
  }

  const parsed = parseDataUrl(url)
  if (
    parsed === null
    || !SUPPORTED_IMAGE_TYPES.includes(parsed.mediaType)
    || parsed.base64.length === 0
    || parsed.base64.length % 4 !== 0
    || !BASE64_RE.test(parsed.base64)
  ) {
    throw adaptationError('unsupported_content', {
      role,
      contentType: 'image-url',
      messageIndex,
    })
  }

  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: parsed.mediaType,
      data: parsed.base64,
    },
  }
}

function contentToBlocks(content, { role, messageIndex } = {}) {
  if (typeof content === 'string') return [textBlock(content)]
  if (!Array.isArray(content)) {
    throw adaptationError('unsupported_content', {
      role,
      contentType: 'model-content',
      messageIndex,
    })
  }
  if (content.length === 0) return [textBlock('')]

  return content.map(part => {
    if (!isPlainObject(part)) {
      throw adaptationError('unsupported_content', {
        role,
        contentType: 'content-part',
        messageIndex,
      })
    }
    if (part.kind === MODEL_CONTENT_KINDS.TEXT) return textBlock(part.text)
    if (part.kind === MODEL_CONTENT_KINDS.IMAGE) {
      return imageBlock(part.url, { role, messageIndex })
    }
    throw adaptationError('unsupported_content', {
      role,
      contentType: 'content-part',
      messageIndex,
    })
  })
}

function appendMessage(messages, role, blocks) {
  const content = blocks.length === 0 ? [textBlock('')] : cloneWireValue(blocks, 'message blocks')
  const previous = messages.at(-1)
  if (previous?.role === role) {
    previous.content.push(...content)
    return
  }
  messages.push({ role, content })
}

function instructionBlocks(instructions) {
  const blocks = []
  for (let index = 0; index < instructions.length; index++) {
    const instruction = instructions[index]
    assertPlainObject(instruction, `instructions[${index}]`)
    if (instruction.role !== 'system' && instruction.role !== 'developer') {
      throw adaptationError('unsupported_role', {
        role: instruction.role,
        messageIndex: index,
      })
    }
    blocks.push(...contentToBlocks(instruction.content, {
      role: MODEL_MESSAGE_ROLES.SYSTEM,
      messageIndex: index,
    }))
  }
  return blocks
}

function toolUseBlock(call, messageIndex) {
  assertPlainObject(call, `input[${messageIndex}].call`)
  assertNonEmptyString(call.id, `input[${messageIndex}].call.id`)
  assertNonEmptyString(call.name, `input[${messageIndex}].call.name`)
  if (!isPlainObject(call.arguments)) {
    throw adaptationError('invalid_tool_arguments', {
      messageIndex,
      toolCallId: call.id,
    })
  }
  return {
    type: 'tool_use',
    id: call.id,
    name: call.name,
    input: cloneWireValue(call.arguments, 'local tool arguments'),
  }
}

function toolResultBlock(result, messageIndex) {
  assertPlainObject(result, `input[${messageIndex}].result`)
  assertNonEmptyString(result.callId, `input[${messageIndex}].result.callId`)
  if (result.isError !== undefined && typeof result.isError !== 'boolean') {
    throw new TypeError(`input[${messageIndex}].result.isError must be a boolean`)
  }

  const content = typeof result.content === 'string'
    ? result.content
    : contentToBlocks(result.content, {
        role: 'tool',
        messageIndex,
      })
  return {
    type: 'tool_result',
    tool_use_id: result.callId,
    content,
    ...(result.isError === true ? { is_error: true } : {}),
  }
}

function projectedReplayBlocks(entry, messageIndex, projectProviderReplay) {
  const routing = getProviderStateRouting(entry.state)
  if (routing.protocol !== PROTOCOL || typeof projectProviderReplay !== 'function') {
    throw adaptationError('unsupported_content', {
      contentType: 'provider-replay',
      messageIndex,
    })
  }

  let blocks
  try {
    blocks = projectProviderReplay({
      providerState: cloneProviderState(entry.state),
      messageIndex,
    })
  } catch (error) {
    if (error instanceof LlmProtocolAdaptationError) throw error
    throw adaptationError('unsupported_content', {
      contentType: 'provider-replay',
      messageIndex,
    })
  }
  if (!Array.isArray(blocks)) {
    throw adaptationError('unsupported_content', {
      contentType: 'provider-replay',
      messageIndex,
    })
  }
  return cloneWireValue(blocks, 'projected provider replay blocks')
}

function captureReplayPrefix(capture, entry, messageIndex, messages) {
  if (capture === undefined) return
  if (typeof capture !== 'function') {
    throw new TypeError('captureReplayPrefix must be a function')
  }
  const state = entry.state ?? entry.providerState
  capture({
    messageIndex,
    providerState: cloneProviderState(state),
    messages: cloneWireValue(messages, 'Anthropic replay prefix messages'),
  })
}

/**
 * Encode protocol-neutral instructions and ordered input entries as Anthropic
 * top-level system blocks plus ordered system/user/assistant messages. Provider replay stays
 * opaque: only the owning adapter callback may turn it into wire blocks.
 */
export function encodeAnthropicEntries(entries, {
  instructions = [],
  projectProviderReplay,
  captureReplayPrefix: replayPrefixCapture,
} = {}) {
  assertArray(entries, 'entries')
  assertArray(instructions, 'instructions')

  const system = instructionBlocks(instructions)
  const messages = []
  let leadingSystem = true

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    assertPlainObject(entry, `input[${index}]`)

    if (entry.kind === MODEL_INPUT_KINDS.MESSAGE) {
      const role = entry.role
      if (![
        MODEL_MESSAGE_ROLES.SYSTEM,
        MODEL_MESSAGE_ROLES.USER,
        MODEL_MESSAGE_ROLES.ASSISTANT,
      ].includes(role)) {
        throw adaptationError('unsupported_role', { role, messageIndex: index })
      }

      if (role === MODEL_MESSAGE_ROLES.SYSTEM && leadingSystem) {
        system.push(...contentToBlocks(entry.content, { role, messageIndex: index }))
        continue
      }
      leadingSystem = false

      if (entry.providerState !== undefined) {
        if (role !== MODEL_MESSAGE_ROLES.ASSISTANT) {
          throw adaptationError('unsupported_content', {
            role,
            contentType: 'provider-replay',
            messageIndex: index,
          })
        }
        const replayBlocks = projectedReplayBlocks(
          { state: entry.providerState },
          index,
          projectProviderReplay,
        )
        captureReplayPrefix(replayPrefixCapture, entry, index, messages)
        appendMessage(
          messages,
          MODEL_MESSAGE_ROLES.ASSISTANT,
          replayBlocks,
        )
        continue
      }

      appendMessage(
        messages,
        role,
        contentToBlocks(entry.content, { role, messageIndex: index }),
      )
      continue
    }

    leadingSystem = false

    if (entry.kind === MODEL_INPUT_KINDS.LOCAL_TOOL_CALL) {
      appendMessage(
        messages,
        MODEL_MESSAGE_ROLES.ASSISTANT,
        [toolUseBlock(entry.call, index)],
      )
      continue
    }

    if (entry.kind === MODEL_INPUT_KINDS.LOCAL_TOOL_RESULT) {
      appendMessage(
        messages,
        MODEL_MESSAGE_ROLES.USER,
        [toolResultBlock(entry.result, index)],
      )
      continue
    }

    if (entry.kind === MODEL_INPUT_KINDS.PROVIDER_REPLAY) {
      const replayBlocks = projectedReplayBlocks(entry, index, projectProviderReplay)
      captureReplayPrefix(replayPrefixCapture, entry, index, messages)
      appendMessage(
        messages,
        MODEL_MESSAGE_ROLES.ASSISTANT,
        replayBlocks,
      )
      continue
    }

    throw adaptationError('unsupported_content', {
      contentType: 'input-entry',
      messageIndex: index,
    })
  }

  return {
    system: cloneWireValue(system, 'Anthropic system blocks'),
    messages: cloneWireValue(messages, 'Anthropic messages'),
  }
}

/** Map LocalFunctionTool values without retaining input schema references. */
export function encodeAnthropicTools(tools) {
  assertArray(tools, 'tools')
  return tools.map((tool, index) => {
    assertPlainObject(tool, `tools[${index}]`)
    assertNonEmptyString(tool.name, `tools[${index}].name`)
    if (typeof tool.description !== 'string') {
      throw new TypeError(`tools[${index}].description must be a string`)
    }
    assertPlainObject(tool.inputSchema, `tools[${index}].inputSchema`)
    return {
      name: tool.name,
      description: tool.description,
      input_schema: cloneWireValue(tool.inputSchema, `tools[${index}].inputSchema`),
    }
  })
}

function effectiveProtocolOptions(request, target) {
  const selected = target ?? request.target
  if (selected === undefined) return {}
  assertPlainObject(selected, 'target')
  if (selected.protocol !== undefined && selected.protocol !== PROTOCOL) {
    throw adaptationError('unsupported_content', { contentType: 'protocol-target' })
  }
  const options = selected.protocolOptions ?? {}
  assertPlainObject(options, 'target.protocolOptions')
  return options
}

function browserRequestHasOrigin(runtime) {
  if (runtime === 'node') return false
  if (runtime === 'browser') return true
  if (isPlainObject(runtime)) {
    if (runtime.browserRequestHasOrigin !== undefined) {
      if (typeof runtime.browserRequestHasOrigin !== 'boolean') {
        throw new TypeError('runtime.browserRequestHasOrigin must be a boolean')
      }
      return runtime.browserRequestHasOrigin
    }
    if (runtime.kind === 'node') return false
    if (runtime.kind === 'browser') return runtime.origin !== false
  }
  return (
    typeof window !== 'undefined'
    && typeof window.location?.origin === 'string'
    && window.location.origin.length > 0
    && window.location.origin !== 'null'
  )
}

/**
 * Project a ModelRequest to the Anthropic Messages POST envelope. This function
 * performs no fetch and never mutates the request, target, tools, or state.
 */
export function encodeAnthropicRequest({
  apiKey,
  request,
  target,
  stream = false,
  runtime,
  projectProviderReplay,
  captureReplayPrefix,
} = {}) {
  assertPlainObject(request, 'request')
  assertNonEmptyString(request.model, 'request.model')
  assertArray(request.instructions, 'request.instructions')
  assertArray(request.input, 'request.input')
  assertArray(request.tools, 'request.tools')
  assertPlainObject(request.generation, 'request.generation')
  if (typeof stream !== 'boolean') throw new TypeError('stream must be a boolean')

  const maxTokens = request.generation.maxOutputTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
    throw new TypeError('request.generation.maxOutputTokens must be a positive safe integer')
  }
  const protocolOptions = normalizeAnthropicProtocolOptions({
    protocolOptions: effectiveProtocolOptions(request, target),
    maxTokens,
  })
  const encoded = encodeAnthropicEntries(request.input, {
    instructions: request.instructions,
    projectProviderReplay,
    captureReplayPrefix,
  })
  const tools = encodeAnthropicTools(request.tools)

  const headers = createAnthropicHeaders({ apiKey, protocolOptions, maxTokens })
  if (browserRequestHasOrigin(runtime)) headers[DIRECT_BROWSER_HEADER] = 'true'

  const wireBody = {
    model: request.model,
    max_tokens: maxTokens,
    messages: encoded.messages,
    ...(encoded.system.length > 0 ? { system: encoded.system } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(stream ? { stream: true } : {}),
    ...(request.generation.reasoningEffort !== undefined
      ? { output_config: { effort: request.generation.reasoningEffort } }
      : {}),
    ...(protocolOptions.thinking !== undefined
      ? { thinking: cloneWireValue(protocolOptions.thinking, 'Anthropic thinking config') }
      : {}),
  }

  return {
    method: 'POST',
    headers,
    wireBody,
    requestContext: Object.freeze({
      protocol: PROTOCOL,
      model: request.model,
    }),
  }
}

function projectedPrefixValue({ system, tools, messages }) {
  assertArray(messages, 'Anthropic prefix messages')
  if (system !== undefined) assertArray(system, 'Anthropic prefix system')
  if (tools !== undefined) assertArray(tools, 'Anthropic prefix tools')

  // Anthropic prefix integrity covers only the exact projected system, tools,
  // and messages preceding the assistant turn. Credentials, model, generation
  // controls, thinking configuration, stream flags, and response metadata are
  // deliberately excluded because they are not part of the preserved prefix.
  return {
    ...(system !== undefined ? { system } : {}),
    ...(tools !== undefined ? { tools } : {}),
    messages,
  }
}

/**
 * Hash one already-projected Anthropic prefix. The digest input contains no
 * credentials and is never retained after hashing.
 */
export function digestAnthropicProjectedPrefix({ system, tools, messages } = {}) {
  return stableJsonSha256(projectedPrefixValue({ system, tools, messages }))
}

/**
 * Full adapter preparation adds integrity metadata to the synchronous wire
 * codec. Every replay prefix is hashed and validated before this promise
 * resolves, which keeps fetch strictly after validation in llm-client.
 */
export async function prepareAnthropicModelRequest({
  validateProviderReplay,
  ...options
} = {}) {
  const replayPrefixes = []
  const prepared = encodeAnthropicRequest({
    ...options,
    captureReplayPrefix(prefix) {
      replayPrefixes.push(prefix)
    },
  })

  const system = prepared.wireBody.system
  const tools = prepared.wireBody.tools
  const replayPrefixDigests = await Promise.all(replayPrefixes.map(async prefix => Object.freeze({
    messageIndex: prefix.messageIndex,
    prefixDigest: await digestAnthropicProjectedPrefix({
      system,
      tools,
      messages: prefix.messages,
    }),
  })))
  const prefixDigest = await digestAnthropicProjectedPrefix({
    system,
    tools,
    messages: prepared.wireBody.messages,
  })
  const requestContext = Object.freeze({
    protocol: PROTOCOL,
    model: options.request.model,
    prefixDigest,
    replayPrefixDigests: Object.freeze(replayPrefixDigests),
  })

  if (replayPrefixes.length > 0 && typeof validateProviderReplay !== 'function') {
    throw adaptationError('anthropic_thinking_prefix_mismatch', {
      contentType: 'provider-replay-prefix',
      messageIndex: replayPrefixes[0].messageIndex,
    })
  }
  for (const prefix of replayPrefixes) {
    await validateProviderReplay({
      request: options.request,
      providerState: prefix.providerState,
      requestContext,
      messageIndex: prefix.messageIndex,
    })
  }

  return {
    ...prepared,
    requestContext,
  }
}
