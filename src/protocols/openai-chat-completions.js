import { toWireMessages } from '../content/projection.js'
import {
  createModelTurnResult,
  createNormalizedToolCall,
  toLegacyFinishReason,
} from '../model-io/model-result.js'
import {
  createItemDeltaEvent,
  createItemDoneEvent,
  createItemStartEvent,
  createResultEvent,
  createUsageEvent,
} from '../model-io/stream-events.js'
import { fillReasoningEcho, REASONING_FIELDS } from '../reasoning-fields.js'
import { extractUsage } from '../telemetry.js'
import {
  OPENAI_NOOP_RETENTION_HOOKS,
  defineAdapterHooks,
  openAIVisibleReasoning,
} from './adapter.js'
import { OPENAI_CHAT_COMPLETIONS_CAPABILITIES } from './capabilities.js'

const PROTOCOL = 'openai-chat-completions'

/**
 * Preserve the existing URL-derived telemetry identity for OpenAI-compatible
 * endpoints. Protocol selection must not affect this legacy mapping.
 */
export function openAIChatTelemetrySystem(url) {
  if (typeof url !== 'string' || url.length === 0) return 'unknown'
  const value = url.toLowerCase()
  if (value.includes('api.openai.com')) return 'openai'
  if (value.includes('api.deepseek.com')) return 'deepseek'
  if (value.includes('api.anthropic.com')) return 'anthropic'
  if (value.includes('dashscope.aliyuncs.com')) return 'qwen'
  if (value.includes('api.x.ai')) return 'x-grok'
  if (value.includes('api.moonshot.cn')) return 'moonshot'
  if (value.includes('open.bigmodel.cn')) return 'zhipu'
  if (value.includes('api.xiaomimimo.com')) return 'xiaomi'
  return 'unknown'
}

/**
 * Final OpenAI Chat message projection. Tool-result images are split before
 * reasoning echo fields are filled. Both helpers preserve the input when no
 * projection is needed and never mutate canonical memory.
 */
export function projectOpenAIChatMessages(messages) {
  return fillReasoningEcho(toWireMessages(messages))
}

function projectBodyMessages(body) {
  const messages = projectOpenAIChatMessages(body.messages)
  return messages === body.messages ? body : { ...body, messages }
}

/**
 * Build the exact legacy request envelope. `projectMessages:false` is used by
 * the existing low-level facade because its body is already a wire body; the
 * adapter hook keeps projection enabled for the future internal invocation.
 */
export function prepareOpenAIChatRequest({
  apiKey,
  body,
  stream,
  projectMessages = true,
}) {
  const source = projectMessages ? projectBodyMessages(body) : body
  let wireBody

  if (stream) {
    const streamOptions = { ...(source.stream_options || {}) }
    if (streamOptions.include_usage == null) streamOptions.include_usage = true
    wireBody = { ...source, stream: true, stream_options: streamOptions }
  } else {
    wireBody = { ...source, stream: false }
  }

  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    wireBody,
    requestContext: null,
  }
}

/** Parse the existing non-stream JSON response without reshaping it. */
export async function parseOpenAIChatResponse(response) {
  return response.json()
}

/**
 * Existing public HTTP error shape. The message is bounded to 200 response
 * characters while status, body, and lowercase response headers remain
 * available for compatibility and retry handling.
 */
export class LlmApiError extends Error {
  constructor(status, body, headers = null) {
    super(`LLM API error ${status}: ${body.slice(0, 200)}`)
    this.status = status
    this.body = body
    this.headers = headers
  }
}

export async function parseOpenAIChatHttpError(response) {
  const body = await response.text().catch(() => '')
  return new LlmApiError(
    response.status,
    body,
    Object.fromEntries(response.headers.entries()),
  )
}

/**
 * Cross-package stream-completeness contract. Keep `.name` stable because
 * downstream consumers can have two module identities in linked installs.
 */
export class LlmStreamIncompleteError extends Error {
  constructor({ chunkCount, partialContentLength }) {
    super(
      chunkCount === 0
        ? 'LLM stream ended without sending any chunks'
        : `LLM stream ended prematurely: no finish_reason received after ${chunkCount} chunk(s), ` +
          `${partialContentLength} char(s) of partial content. The connection was likely cut by ` +
          'the server or a proxy — retry the request. If your provider legitimately omits ' +
          'finish_reason, pass { validateStreamCompletion: false } to the Agent (or ' +
          'validateCompletion: false to streamChatIter).',
    )
    this.name = 'LlmStreamIncompleteError'
    this.chunkCount = chunkCount
    this.partialContentLength = partialContentLength
  }
}

/**
 * Parse one legacy data-only SSE line. Invalid JSON and non-data lines retain
 * the existing tolerant behavior. A wrapper distinguishes JSON `null` from an
 * ignored line so malformed provider payload behavior is not silently changed.
 */
export function parseOpenAIChatSseLine(line) {
  if (!line.startsWith('data:')) return null
  const data = line.slice(5).trim()
  if (data === '[DONE]' || !data) return null
  try {
    return { value: JSON.parse(data) }
  } catch {
    return null
  }
}

/** Reconstruct the exact public non-stream equivalent of a completed stream. */
export function reconstructOpenAIChatResponse(collected) {
  const message = {}
  if (collected.content) message.content = collected.content
  for (const [field, text] of collected.reasoning) message[field] = text
  if (collected.toolCalls.size > 0) {
    message.tool_calls = [...collected.toolCalls.values()].map(toolCall => ({
      id: toolCall.id,
      type: toolCall.type,
      function: { name: toolCall.name, arguments: toolCall.arguments },
    }))
  }

  const usage = collected.usage ?? {
    input_tokens: null,
    output_tokens: null,
    cached_tokens: null,
    reasoning_tokens: null,
  }
  return {
    choices: [{
      message,
      finish_reason: collected.finishReason ?? null,
    }],
    usage,
  }
}

/**
 * Stateful collector for OpenAI-compatible chat completion chunks. Transport
 * framing remains in llm-client; all chunk semantics live here.
 */
export class OpenAIChatStreamAccumulator {
  constructor() {
    this.content = ''
    this.reasoning = new Map()
    this.toolCalls = new Map()
    this.finishReason = null
    this.usage = null
    this.responseModel = null
    this.parsedChunkCount = 0
    this.usageYielded = false
  }

  accept(json) {
    this.parsedChunkCount++
    const events = []

    if (this.responseModel == null && typeof json.model === 'string') {
      this.responseModel = json.model
    }

    if (json.usage && !this.usageYielded) {
      const usage = extractUsage(json)
      this.usage = usage
      this.usageYielded = true
      events.push({ type: 'usage', usage })
    }

    const choice = json.choices?.[0]
    if (choice?.finish_reason) this.finishReason = choice.finish_reason

    const delta = choice?.delta
    if (!delta) return events

    let reasoningDelta = ''
    for (const field of REASONING_FIELDS) {
      const piece = delta[field]
      if (typeof piece !== 'string') continue
      this.reasoning.set(field, (this.reasoning.get(field) ?? '') + piece)
      if (!reasoningDelta) reasoningDelta = piece
    }
    if (reasoningDelta) events.push({ type: 'reasoning', content: reasoningDelta })

    if (delta.content) {
      this.content += delta.content
      events.push({ type: 'delta', content: delta.content })
    }

    if (delta.tool_calls) {
      for (const toolCall of delta.tool_calls) {
        const index = toolCall.index ?? 0
        if (!this.toolCalls.has(index)) {
          this.toolCalls.set(index, {
            id: '',
            type: 'function',
            name: '',
            arguments: '',
          })
        }
        const accumulated = this.toolCalls.get(index)
        if (toolCall.id) accumulated.id = toolCall.id
        if (toolCall.type) accumulated.type = toolCall.type
        if (toolCall.function?.name) accumulated.name = toolCall.function.name
        if (toolCall.function?.arguments) {
          accumulated.arguments += toolCall.function.arguments
        }
        events.push({
          type: 'tool_call',
          index,
          toolCall: { ...accumulated },
        })
      }
    }

    return events
  }

  finish({ validateCompletion = true } = {}) {
    if (this.parsedChunkCount === 0) {
      throw new LlmStreamIncompleteError({
        chunkCount: 0,
        partialContentLength: 0,
      })
    }
    if (validateCompletion && this.finishReason == null) {
      throw new LlmStreamIncompleteError({
        chunkCount: this.parsedChunkCount,
        partialContentLength: this.content.length,
      })
    }
    return reconstructOpenAIChatResponse(this)
  }
}

export function createOpenAIChatStreamAccumulator() {
  return new OpenAIChatStreamAccumulator()
}

function modelContentToOpenAI(content) {
  if (typeof content === 'string') return content
  return content.map(part => {
    if (part.kind === 'text') return { type: 'text', text: part.text }
    if (part.kind === 'image') {
      return { type: 'image_url', image_url: { url: part.url } }
    }
    throw new TypeError(`Unsupported ModelContent kind ${JSON.stringify(part.kind)}`)
  })
}

function openAIContentToModelContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => {
    if (part?.type === 'text' && typeof part.text === 'string') {
      return { kind: 'text', text: part.text }
    }
    if (part?.type === 'image_url' && typeof part.image_url?.url === 'string') {
      return { kind: 'image', url: part.image_url.url }
    }
    throw new TypeError(`Unsupported OpenAI response content part ${JSON.stringify(part?.type)}`)
  })
}

function openAIToolCall(call) {
  return {
    id: call.id,
    type: 'function',
    function: {
      name: call.name,
      arguments: call.argumentsJson,
    },
  }
}

/** Project a protocol-neutral request into the existing OpenAI Chat wire body. */
export function prepareOpenAIModelRequest({ apiKey, request, stream, runtime }) {
  // Agent keeps Canonical_Message as its public memory shape. While streaming
  // callers are migrated separately, the sync path supplies the exact
  // canonical projection source here so existing reasoning field names, image
  // detail hints, and tool-image splitting remain byte-compatible. Direct
  // invokeModel callers omit it and use the pure ModelRequest reconstruction.
  const messages = Array.isArray(runtime?.canonicalMessages)
    ? projectOpenAIChatMessages(runtime.canonicalMessages)
    : request.instructions.map(instruction => ({
        role: instruction.role,
        content: modelContentToOpenAI(instruction.content),
      }))

  if (!Array.isArray(runtime?.canonicalMessages)) {
    for (const entry of request.input) {
      if (entry.kind === 'message') {
        messages.push({
          role: entry.role,
          content: modelContentToOpenAI(entry.content),
        })
        continue
      }

      if (entry.kind === 'local_tool_call') {
        let assistant = messages.at(-1)
        if (assistant?.role !== 'assistant') {
          assistant = { role: 'assistant', content: null }
          messages.push(assistant)
        }
        const toolCalls = assistant.tool_calls ?? []
        assistant.tool_calls = [...toolCalls, openAIToolCall(entry.call)]
        continue
      }

      if (entry.kind === 'local_tool_result') {
        messages.push({
          role: 'tool',
          tool_call_id: entry.result.callId,
          ...(entry.result.name !== undefined ? { name: entry.result.name } : {}),
          content: modelContentToOpenAI(entry.result.content),
        })
        continue
      }

      throw new TypeError(`OpenAI Chat adapter cannot encode ModelInputEntry kind ${JSON.stringify(entry.kind)}`)
    }
  }

  const outputTokenField = runtime?.outputTokenField === 'max_completion_tokens'
    ? 'max_completion_tokens'
    : 'max_tokens'
  const tools = request.tools.length > 0
    ? request.tools.map(tool => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }))
    : undefined
  // MCP sampling historically placed max_tokens before temperature/stop.
  // Keep that exact OpenAI request order while all field selection remains in
  // the adapter rather than the sampling control flow.
  const body = runtime?.mcpSampling === true
    ? {
        model: request.model,
        messages,
        ...(request.generation.maxOutputTokens !== undefined
          ? { max_tokens: request.generation.maxOutputTokens }
          : {}),
        ...(request.generation.temperature !== undefined
          ? { temperature: request.generation.temperature }
          : {}),
        ...(request.generation.stopSequences !== undefined
          ? { stop: request.generation.stopSequences }
          : {}),
        ...(request.generation.reasoningEffort !== undefined
          ? { reasoning_effort: request.generation.reasoningEffort }
          : {}),
        ...(tools ? { tools } : {}),
        ...(tools && request.generation.toolChoice !== undefined
          ? { tool_choice: request.generation.toolChoice }
          : {}),
      }
    : runtime?.compatibilityOrder === 'tools-before-generation'
      ? {
          model: request.model,
          messages,
          ...(request.generation.temperature !== undefined
            ? { temperature: request.generation.temperature }
            : {}),
          ...(tools ? { tools } : {}),
          ...(request.generation.maxOutputTokens !== undefined
            ? { [outputTokenField]: request.generation.maxOutputTokens }
            : {}),
          ...(request.generation.reasoningEffort !== undefined
            ? { reasoning_effort: request.generation.reasoningEffort }
            : {}),
          ...(request.generation.stopSequences !== undefined
            ? { stop: request.generation.stopSequences }
            : {}),
          ...(tools && request.generation.toolChoice !== undefined
            ? { tool_choice: request.generation.toolChoice }
            : {}),
        }
      : {
          model: request.model,
          messages,
          ...(request.generation.temperature !== undefined
            ? { temperature: request.generation.temperature }
            : {}),
          ...(request.generation.maxOutputTokens !== undefined
            ? { [outputTokenField]: request.generation.maxOutputTokens }
            : {}),
          ...(request.generation.reasoningEffort !== undefined
            ? { reasoning_effort: request.generation.reasoningEffort }
            : {}),
          ...(request.generation.stopSequences !== undefined
            ? { stop: request.generation.stopSequences }
            : {}),
          ...(tools ? { tools } : {}),
          ...(tools && request.generation.toolChoice !== undefined
            ? { tool_choice: request.generation.toolChoice }
            : {}),
        }

  const prepared = prepareOpenAIChatRequest({ apiKey, body, stream })
  return {
    ...prepared,
    requestContext: Object.freeze({ modelRequest: true }),
  }
}

function normalizeOpenAITermination(finishReason) {
  switch (finishReason) {
    case 'stop':
      return { kind: 'stop', providerReason: finishReason }
    case 'length':
      return { kind: 'length', providerReason: finishReason }
    case 'tool_calls':
    case 'function_call':
      return { kind: 'local_tool_calls', providerReason: finishReason }
    case 'content_filter':
      return { kind: 'refusal', providerReason: finishReason }
    default:
      return {
        kind: 'unknown',
        ...(typeof finishReason === 'string' ? { providerReason: finishReason } : {}),
      }
  }
}

/** Decode one OpenAI Chat response into the protocol-neutral turn result. */
export function openAIChatResponseToModelTurnResult(raw, { responseModel } = {}) {
  const choice = raw?.choices?.[0] ?? {}
  const message = choice.message ?? {}
  const items = []

  let visibleReasoning
  let reasoningField
  const reasoningFields = {}
  for (const field of REASONING_FIELDS) {
    if (typeof message[field] !== 'string') continue
    reasoningFields[field] = message[field]
    if (reasoningField === undefined) {
      visibleReasoning = message[field]
      reasoningField = field
      items.push({ kind: 'reasoning', text: visibleReasoning })
    }
  }

  if (message.content !== undefined && message.content !== null) {
    items.push({
      kind: 'message',
      role: 'assistant',
      content: openAIContentToModelContent(message.content),
    })
  }

  const canonicalToolCalls = []
  for (let index = 0; index < (message.tool_calls?.length ?? 0); index++) {
    const toolCall = message.tool_calls[index]
    canonicalToolCalls.push(structuredClone(toolCall))
    if (toolCall?.type !== undefined && toolCall.type !== 'function') {
      items.push({
        kind: 'opaque',
        protocol: PROTOCOL,
        reference: `choice:0:tool_call:${index}`,
      })
      continue
    }
    const normalized = createNormalizedToolCall({
      id: toolCall.id,
      name: toolCall.function?.name,
      argumentsJson: toolCall.function?.arguments ?? '{}',
    })
    items.push({
      kind: 'local_tool_call',
      call: choice.finish_reason === 'length' && normalized.executable === false
        ? createNormalizedToolCall({
            id: normalized.id,
            name: normalized.name,
            arguments: normalized.arguments,
            errorCode: 'truncated_arguments',
          })
        : normalized,
    })
  }

  const canonicalMemoryEntry = {
    content: canonicalToolCalls.length > 0
      ? ((message.content ?? '') || null)
      : (message.content ?? ''),
    ...(canonicalToolCalls.length > 0 ? { tool_calls: canonicalToolCalls } : {}),
    ...reasoningFields,
  }

  const normalizedTermination = normalizeOpenAITermination(choice.finish_reason)
  const hasNormalizedLocalCalls = items.some(item => item.kind === 'local_tool_call')
  const termination = hasNormalizedLocalCalls &&
    (choice.finish_reason == null || choice.finish_reason === 'length')
    ? {
        kind: 'local_tool_calls',
        ...(choice.finish_reason !== undefined
          ? { providerReason: choice.finish_reason }
          : {}),
      }
    : normalizedTermination

  return createModelTurnResult({
    items,
    text: typeof message.content === 'string' ? message.content : undefined,
    ...(visibleReasoning !== undefined ? { reasoningText: visibleReasoning } : {}),
    termination,
    usage: raw?.usage && Object.hasOwn(raw.usage, 'input_tokens')
      ? raw.usage
      : extractUsage(raw),
    model: raw?.model ?? responseModel ?? null,
    ...(typeof raw?.id === 'string' ? { responseId: raw.id } : {}),
    providerMetadata: {
      ...(reasoningField !== undefined ? { reasoningField } : {}),
      canonicalMemoryEntry,
    },
  })
}

/** Project a normalized OpenAI turn back to the existing low-level response. */
export function projectOpenAIModelResultToLegacy(result) {
  const message = {}
  if (result.text) message.content = result.text
  if (result.reasoningText) {
    const field = result.providerMetadata?.reasoningField ?? 'reasoning_content'
    message[field] = result.reasoningText
  }
  if (result.toolCalls.length > 0) {
    message.tool_calls = result.toolCalls.map(openAIToolCall)
  }
  return {
    choices: [{
      message,
      finish_reason: toLegacyFinishReason(result.termination),
    }],
    usage: result.usage,
  }
}

function parseOpenAIModelSseFrame(frame) {
  const data = typeof frame === 'string' ? frame : frame?.data
  if (typeof data !== 'string') return null
  const trimmed = data.trim()
  if (!trimmed || trimmed === '[DONE]') return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

/**
 * Internal OpenAI stream accumulator. It wraps the exact legacy chunk
 * collector, but exposes protocol-neutral item lifecycle events and one final
 * result event.
 */
export class OpenAIModelStreamAccumulator {
  constructor() {
    this.legacy = createOpenAIChatStreamAccumulator()
    this.started = new Set()
    this.toolIndexes = new Map()
    this.argumentSnapshots = new Map()
    this.finished = false
  }

  _start(index, item) {
    if (this.started.has(index)) return []
    this.started.add(index)
    return [createItemStartEvent({ index, item })]
  }

  accept(frame) {
    if (this.finished) throw new TypeError('OpenAI model stream is already finished')
    const json = parseOpenAIModelSseFrame(frame)
    if (json == null) return []

    const events = []
    for (const event of this.legacy.accept(json)) {
      if (event.type === 'reasoning') {
        events.push(...this._start(1, { kind: 'reasoning' }))
        events.push(createItemDeltaEvent({
          index: 1,
          delta: { kind: 'reasoning', text: event.content },
        }))
        continue
      }
      if (event.type === 'delta') {
        events.push(...this._start(0, { kind: 'message', role: 'assistant' }))
        events.push(createItemDeltaEvent({
          index: 0,
          delta: { kind: 'text', text: event.content },
        }))
        continue
      }
      if (event.type === 'tool_call') {
        const index = 2 + event.index
        this.toolIndexes.set(event.index, index)
        events.push(...this._start(index, {
          kind: 'local_tool_call',
          call: {
            id: event.toolCall.id,
            name: event.toolCall.name,
            argumentsJson: '',
          },
        }))
        const previous = this.argumentSnapshots.get(event.index) ?? ''
        const accumulated = event.toolCall.arguments
        const delta = accumulated.startsWith(previous)
          ? accumulated.slice(previous.length)
          : accumulated
        this.argumentSnapshots.set(event.index, accumulated)
        if (delta) {
          events.push(createItemDeltaEvent({
            index,
            ...(event.toolCall.id ? { itemId: event.toolCall.id } : {}),
            delta: { kind: 'tool_arguments', text: delta },
          }))
        }
        continue
      }
      if (event.type === 'usage') events.push(createUsageEvent(event.usage))
    }
    return events
  }

  finish({ validateCompletion = true } = {}) {
    if (this.finished) throw new TypeError('OpenAI model stream is already finished')
    this.finished = true
    const raw = this.legacy.finish({ validateCompletion })
    const result = openAIChatResponseToModelTurnResult(raw, {
      responseModel: this.legacy.responseModel,
    })
    const events = []

    if (this.started.has(0)) {
      events.push(createItemDoneEvent({
        index: 0,
        item: { kind: 'message', role: 'assistant', content: this.legacy.content },
      }))
    }
    if (this.started.has(1)) {
      events.push(createItemDoneEvent({
        index: 1,
        item: { kind: 'reasoning', text: result.reasoningText ?? '' },
      }))
    }
    for (const [providerIndex, index] of this.toolIndexes) {
      const toolCall = this.legacy.toolCalls.get(providerIndex)
      events.push(createItemDoneEvent({
        index,
        item: {
          kind: 'local_tool_call',
          call: createNormalizedToolCall({
            id: toolCall.id,
            name: toolCall.name,
            argumentsJson: toolCall.arguments,
          }),
        },
      }))
    }
    events.push(createResultEvent(result))
    return events
  }
}

export function createOpenAIModelStreamAccumulator() {
  return new OpenAIModelStreamAccumulator()
}

const FOREIGN_CONVENIENCE_OPTION_KEYS = new Set([
  'openaiResponsesStore',
  'openaiResponsesInclude',
  'openaiResponsesReasoningSummary',
])

function assertNoOpenAIChatConvenienceOptions(convenienceOptions) {
  if (convenienceOptions === null || typeof convenienceOptions !== 'object') return
  for (const key of Object.keys(convenienceOptions)) {
    if (FOREIGN_CONVENIENCE_OPTION_KEYS.has(key)) {
      throw new TypeError('OpenAI Chat Completions convenience options contains unsupported fields')
    }
  }
}

function normalizeOpenAIProtocolOptions({ protocolOptions, convenienceOptions = {} }) {
  assertNoOpenAIChatConvenienceOptions(convenienceOptions)
  return protocolOptions
}

function deriveOpenAIProtocolOptions({ parentOptions, overrides, convenienceOptions = {} }) {
  assertNoOpenAIChatConvenienceOptions(convenienceOptions)
  return {
    ...(parentOptions ?? {}),
    ...(overrides ?? {}),
  }
}

function projectOpenAITurnToCanonicalMemory({ entry, result }) {
  const canonical = result?.providerMetadata?.canonicalMemoryEntry
  return canonical === undefined
    ? entry
    : { role: 'assistant', ...structuredClone(canonical) }
}

const hooks = defineAdapterHooks({
  // Task 4.2 introduces ModelRequest without breaking task 4.1's direct
  // legacy adapter fixtures. Presence of `request` selects the internal codec;
  // body-based calls retain the exact mechanical OpenAI path.
  prepareRequest: options => options?.request
    ? prepareOpenAIModelRequest(options)
    : prepareOpenAIChatRequest(options),
  parseResponse: async options => {
    const raw = await parseOpenAIChatResponse(options.response)
    return options?.request
      ? openAIChatResponseToModelTurnResult(raw)
      : raw
  },
  createStreamAccumulator: options => options?.request
    ? createOpenAIModelStreamAccumulator()
    : createOpenAIChatStreamAccumulator(),
  projections: {
    toLegacyResponse: projectOpenAIModelResultToLegacy,
    toLegacyStreamEvent: event => event,
    toCanonicalMemoryEntry: projectOpenAITurnToCanonicalMemory,
    visibleReasoning: openAIVisibleReasoning,
  },
  parseHttpError: ({ response }) => parseOpenAIChatHttpError(response),
  retention: OPENAI_NOOP_RETENTION_HOOKS,
})

function openAIChatTelemetryFinishReasons(result) {
  const reason = result?.termination?.providerReason ?? result?.termination?.kind
  return typeof reason === 'string' ? [reason] : []
}

/** Frozen built-in OpenAI Chat Completions protocol adapter. */
export const openAIChatCompletionsAdapter = Object.freeze({
  protocol: PROTOCOL,
  telemetrySystem: openAIChatTelemetrySystem,
  telemetryFinishReasons: openAIChatTelemetryFinishReasons,
  capabilities: OPENAI_CHAT_COMPLETIONS_CAPABILITIES,
  normalizeProtocolOptions: normalizeOpenAIProtocolOptions,
  deriveProtocolOptions: deriveOpenAIProtocolOptions,
  ...hooks,
})
