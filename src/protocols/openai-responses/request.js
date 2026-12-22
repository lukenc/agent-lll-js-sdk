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
import {
  createOpenAIResponsesHeaders,
  normalizeOpenAIResponsesProtocolOptions,
} from './config.js'

const PROTOCOL = 'openai-responses'
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/
const SAFE_DIAGNOSTIC_VALUE = /^[A-Za-z0-9_.:/+-]{1,128}$/

const ADAPTATION_MESSAGES = Object.freeze({
  unsupported_role: 'OpenAI Responses cannot encode this message role.',
  unsupported_content: 'OpenAI Responses cannot safely encode this content.',
  invalid_tool_arguments: 'OpenAI Responses cannot encode invalid local tool arguments.',
  openai_responses_invalid_provider_replay: 'OpenAI Responses provider replay state is invalid.',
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
    ADAPTATION_MESSAGES[code] ?? 'OpenAI Responses request adaptation failed.',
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

function inputImagePart(url, { role, messageIndex } = {}) {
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
    return { type: 'input_image', image_url: url }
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
    type: 'input_image',
    image_url: url,
  }
}

function contentToParts(content, { role, messageIndex } = {}) {
  const textType = role === MODEL_MESSAGE_ROLES.ASSISTANT ? 'output_text' : 'input_text'
  if (typeof content === 'string') {
    return [{ type: textType, text: content }]
  }
  if (!Array.isArray(content)) {
    throw adaptationError('unsupported_content', {
      role,
      contentType: 'model-content',
      messageIndex,
    })
  }
  if (content.length === 0) return [{ type: textType, text: '' }]

  return content.map(part => {
    if (!isPlainObject(part)) {
      throw adaptationError('unsupported_content', {
        role,
        contentType: 'content-part',
        messageIndex,
      })
    }
    if (part.kind === MODEL_CONTENT_KINDS.TEXT) {
      return { type: textType, text: part.text }
    }
    if (part.kind === MODEL_CONTENT_KINDS.IMAGE) {
      if (role === MODEL_MESSAGE_ROLES.ASSISTANT) {
        throw new UnsupportedContentError({ code: 'image_in_role', role })
      }
      return inputImagePart(part.url, { role, messageIndex })
    }
    throw adaptationError('unsupported_content', {
      role,
      contentType: 'content-part',
      messageIndex,
    })
  })
}

function encodeInstructions(instructions) {
  const encoded = []
  for (let index = 0; index < instructions.length; index++) {
    const instruction = instructions[index]
    assertPlainObject(instruction, `instructions[${index}]`)
    if (instruction.role !== 'system' && instruction.role !== 'developer') {
      throw adaptationError('unsupported_role', {
        role: instruction.role,
        messageIndex: index,
      })
    }
    const content = instruction.content
    if (typeof content === 'string') {
      encoded.push(content)
      continue
    }
    if (!Array.isArray(content)) {
      throw adaptationError('unsupported_content', {
        role: instruction.role,
        contentType: 'model-content',
        messageIndex: index,
      })
    }
    const pieces = []
    for (const part of content) {
      if (!isPlainObject(part)) {
        throw adaptationError('unsupported_content', {
          role: instruction.role,
          contentType: 'content-part',
          messageIndex: index,
        })
      }
      if (part.kind === MODEL_CONTENT_KINDS.TEXT) {
        pieces.push(part.text)
        continue
      }
      if (part.kind === MODEL_CONTENT_KINDS.IMAGE) {
        throw new UnsupportedContentError({ code: 'image_in_role', role: 'system' })
      }
      throw adaptationError('unsupported_content', {
        role: instruction.role,
        contentType: 'content-part',
        messageIndex: index,
      })
    }
    encoded.push(pieces.join('\n'))
  }
  if (encoded.length === 0) return undefined
  return encoded.join('\n\n')
}

function toolCallItem(call, messageIndex) {
  assertPlainObject(call, `input[${messageIndex}].call`)
  assertNonEmptyString(call.id, `input[${messageIndex}].call.id`)
  assertNonEmptyString(call.name, `input[${messageIndex}].call.name`)
  if (typeof call.argumentsJson !== 'string') {
    throw adaptationError('invalid_tool_arguments', {
      messageIndex,
      toolCallId: call.id,
    })
  }
  return {
    type: 'function_call',
    call_id: call.id,
    name: call.name,
    arguments: call.argumentsJson,
  }
}

function toolResultOutput(result, messageIndex) {
  assertPlainObject(result, `input[${messageIndex}].result`)
  assertNonEmptyString(result.callId, `input[${messageIndex}].result.callId`)
  if (result.isError !== undefined && typeof result.isError !== 'boolean') {
    throw new TypeError(`input[${messageIndex}].result.isError must be a boolean`)
  }

  if (typeof result.content === 'string') return result.content
  if (!Array.isArray(result.content)) {
    throw adaptationError('unsupported_content', {
      role: 'tool',
      contentType: 'model-content',
      messageIndex,
    })
  }

  const parts = []
  for (const part of result.content) {
    if (!isPlainObject(part)) {
      throw adaptationError('unsupported_content', {
        role: 'tool',
        contentType: 'content-part',
        messageIndex,
      })
    }
    if (part.kind === MODEL_CONTENT_KINDS.TEXT) {
      parts.push({ type: 'input_text', text: part.text })
      continue
    }
    if (part.kind === MODEL_CONTENT_KINDS.IMAGE) {
      parts.push(inputImagePart(part.url, { role: 'tool', messageIndex }))
      continue
    }
    throw adaptationError('unsupported_content', {
      role: 'tool',
      contentType: 'content-part',
      messageIndex,
    })
  }

  if (parts.length === 0) return ''
  if (parts.every(part => part.type === 'input_text')) {
    return parts.map(part => part.text).join('\n')
  }
  return parts
}

function captureReplay(capture, entry, messageIndex, state) {
  if (capture === undefined) return
  if (typeof capture !== 'function') {
    throw new TypeError('captureReplayPrefix must be a function')
  }
  capture({
    messageIndex,
    providerState: cloneProviderState(state),
  })
}

function projectedReplayItems(entry, messageIndex, projectProviderReplay) {
  const state = entry.state ?? entry.providerState
  const routing = getProviderStateRouting(state)
  if (routing.protocol !== PROTOCOL || typeof projectProviderReplay !== 'function') {
    throw adaptationError('unsupported_content', {
      contentType: 'provider-replay',
      messageIndex,
    })
  }

  let items
  try {
    items = projectProviderReplay({
      providerState: cloneProviderState(state),
      messageIndex,
    })
  } catch (error) {
    if (error instanceof LlmProtocolAdaptationError) throw error
    throw adaptationError('unsupported_content', {
      contentType: 'provider-replay',
      messageIndex,
    })
  }
  if (!Array.isArray(items)) {
    throw adaptationError('unsupported_content', {
      contentType: 'provider-replay',
      messageIndex,
    })
  }
  return cloneWireValue(items, 'projected provider replay items')
}

/**
 * Encode protocol-neutral instructions and ordered input entries as the
 * Responses `instructions` string plus ordered input items. Provider replay
 * stays opaque: only the owning adapter callback may open it.
 */
export function encodeOpenAIResponsesEntries(entries, {
  instructions = [],
  projectProviderReplay,
  captureReplayPrefix: replayPrefixCapture,
} = {}) {
  assertArray(entries, 'entries')
  assertArray(instructions, 'instructions')

  const encodedInstructions = encodeInstructions(instructions)
  const input = []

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

      if (entry.providerState !== undefined) {
        if (role !== MODEL_MESSAGE_ROLES.ASSISTANT) {
          throw adaptationError('unsupported_content', {
            role,
            contentType: 'provider-replay',
            messageIndex: index,
          })
        }
        captureReplay(replayPrefixCapture, entry, index, entry.providerState)
        input.push(...projectedReplayItems(
          { state: entry.providerState },
          index,
          projectProviderReplay,
        ))
        continue
      }

      input.push({
        type: 'message',
        role,
        content: contentToParts(entry.content, { role, messageIndex: index }),
      })
      continue
    }

    if (entry.kind === MODEL_INPUT_KINDS.LOCAL_TOOL_CALL) {
      input.push(toolCallItem(entry.call, index))
      continue
    }

    if (entry.kind === MODEL_INPUT_KINDS.LOCAL_TOOL_RESULT) {
      input.push({
        type: 'function_call_output',
        call_id: entry.result.callId,
        output: toolResultOutput(entry.result, index),
      })
      continue
    }

    if (entry.kind === MODEL_INPUT_KINDS.PROVIDER_REPLAY) {
      captureReplay(replayPrefixCapture, entry, index, entry.state)
      input.push(...projectedReplayItems(entry, index, projectProviderReplay))
      continue
    }

    throw adaptationError('unsupported_content', {
      contentType: 'input-entry',
      messageIndex: index,
    })
  }

  return {
    ...(encodedInstructions !== undefined ? { instructions: encodedInstructions } : {}),
    input: cloneWireValue(input, 'OpenAI Responses input'),
  }
}

/** Map LocalFunctionTool values and configured server tools to the flat tool list. */
export function encodeOpenAIResponsesTools(tools, serverTools = []) {
  assertArray(tools, 'tools')
  assertArray(serverTools, 'serverTools')

  const local = tools.map((tool, index) => {
    assertPlainObject(tool, `tools[${index}]`)
    assertNonEmptyString(tool.name, `tools[${index}].name`)
    if (typeof tool.description !== 'string') {
      throw new TypeError(`tools[${index}].description must be a string`)
    }
    assertPlainObject(tool.inputSchema, `tools[${index}].inputSchema`)
    return {
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: cloneWireValue(tool.inputSchema, `tools[${index}].inputSchema`),
    }
  })

  return [
    ...local,
    ...serverTools.map((tool, index) =>
      cloneWireValue(tool, `protocolOptions.serverTools[${index}]`)),
  ]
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

function buildReasoningConfig(generation, protocolOptions) {
  const effort = generation.reasoningEffort
  const summary = protocolOptions.reasoningSummary
  if (effort === undefined && summary === undefined) return undefined
  return {
    ...(effort !== undefined ? { effort } : {}),
    ...(summary !== undefined ? { summary } : {}),
  }
}

/**
 * Project a ModelRequest to the OpenAI Responses POST envelope. This function
 * performs no fetch and never mutates the request, target, tools, or state.
 */
export function encodeOpenAIResponsesRequest({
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

  const protocolOptions = normalizeOpenAIResponsesProtocolOptions({
    protocolOptions: effectiveProtocolOptions(request, target),
  })
  const encoded = encodeOpenAIResponsesEntries(request.input, {
    instructions: request.instructions,
    projectProviderReplay,
    captureReplayPrefix,
  })
  const tools = encodeOpenAIResponsesTools(request.tools, protocolOptions.serverTools ?? [])
  const hasTools = tools.length > 0
  const reasoning = buildReasoningConfig(request.generation, protocolOptions)

  const wireBody = {
    model: request.model,
    ...(encoded.instructions !== undefined ? { instructions: encoded.instructions } : {}),
    input: encoded.input,
    ...(hasTools ? { tools } : {}),
    ...(stream ? { stream: true } : {}),
    ...(hasTools && request.generation.toolChoice !== undefined
      ? { tool_choice: request.generation.toolChoice }
      : {}),
    ...(hasTools && protocolOptions.parallelToolCalls !== undefined
      ? { parallel_tool_calls: protocolOptions.parallelToolCalls }
      : {}),
    ...(request.generation.maxOutputTokens !== undefined
      ? { max_output_tokens: request.generation.maxOutputTokens }
      : {}),
    ...(request.generation.temperature !== undefined
      ? { temperature: request.generation.temperature }
      : {}),
    ...(protocolOptions.topP !== undefined ? { top_p: protocolOptions.topP } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(protocolOptions.text !== undefined
      ? { text: cloneWireValue(protocolOptions.text, 'OpenAI Responses text config') }
      : {}),
    ...(protocolOptions.store !== undefined ? { store: protocolOptions.store } : {}),
    ...(protocolOptions.include !== undefined
      ? { include: cloneWireValue(protocolOptions.include, 'OpenAI Responses include') }
      : {}),
    ...(protocolOptions.truncation !== undefined
      ? { truncation: protocolOptions.truncation }
      : {}),
    ...(protocolOptions.maxToolCalls !== undefined
      ? { max_tool_calls: protocolOptions.maxToolCalls }
      : {}),
    ...(protocolOptions.serviceTier !== undefined
      ? { service_tier: protocolOptions.serviceTier }
      : {}),
    ...(protocolOptions.metadata !== undefined
      ? { metadata: cloneWireValue(protocolOptions.metadata, 'OpenAI Responses metadata') }
      : {}),
    ...(protocolOptions.promptCacheKey !== undefined
      ? { prompt_cache_key: protocolOptions.promptCacheKey }
      : {}),
    ...(protocolOptions.safetyIdentifier !== undefined
      ? { safety_identifier: protocolOptions.safetyIdentifier }
      : {}),
    ...(protocolOptions.user !== undefined ? { user: protocolOptions.user } : {}),
  }

  return {
    method: 'POST',
    headers: createOpenAIResponsesHeaders({ apiKey }),
    wireBody,
    requestContext: Object.freeze({
      protocol: PROTOCOL,
      model: request.model,
    }),
  }
}

/**
 * Full adapter preparation validates every opaque replay state before this
 * promise resolves, which keeps fetch strictly after validation in llm-client.
 */
export async function prepareOpenAIResponsesModelRequest({
  validateProviderReplay,
  ...options
} = {}) {
  const replayStates = []
  const prepared = encodeOpenAIResponsesRequest({
    ...options,
    captureReplayPrefix(state) {
      replayStates.push(state)
    },
  })

  if (replayStates.length > 0 && typeof validateProviderReplay !== 'function') {
    throw adaptationError('openai_responses_invalid_provider_replay', {
      contentType: 'provider-replay',
      messageIndex: replayStates[0].messageIndex,
    })
  }
  for (const replay of replayStates) {
    await validateProviderReplay({
      request: options.request,
      providerState: replay.providerState,
      requestContext: prepared.requestContext,
      messageIndex: replay.messageIndex,
    })
  }

  return prepared
}
