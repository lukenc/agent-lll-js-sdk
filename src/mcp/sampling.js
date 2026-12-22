/*
 * Use the configured model to answer MCP `sampling/createMessage` requests.
 *
 * This module owns only the MCP ↔ canonical/runtime semantic conversion:
 * text and images become canonical content, MCP tool use/results become local
 * calls/results, and normalized model results become MCP content blocks. The
 * selected protocol adapter owns every final HTTP request and response shape.
 */

import { invokeModel } from '../llm-client.js'
import { createModelRequestFromMessages } from '../model-io/model-request.js'
import { OPENAI_CHAT_COMPLETIONS_PROTOCOL } from '../protocols/index.js'

const REJECTED_CODE = -1
const TOOL_CHOICE_MODES = new Set(['auto', 'required', 'none'])
const DEFAULT_TARGET = Object.freeze({
  protocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  protocolOptions: Object.freeze({}),
})

/**
 * @param {{
 *   url: string,
 *   apiKey?: string,
 *   model: string,
 *   target?: { protocol: string, protocolOptions: object },
 *   temperature?: number,
 *   approve?: (params: object, ctx: object) => boolean | Promise<boolean>,
 *   maxTokensCap?: number,
 *   telemetry?: object | ((params: object, ctx: object) => object|undefined),
 *   invoke?: typeof invokeModel,
 * }} config
 * @returns {((params: object, ctx?: { signal?: AbortSignal }) => Promise<object>) & { supportsTools: true }}
 */
export function createLlmSamplingHandler(config) {
  const invoke = config.invoke ?? invokeModel
  const cap = typeof config.maxTokensCap === 'number' && config.maxTokensCap > 0
    ? config.maxTokensCap
    : 4096
  const target = config.target ?? DEFAULT_TARGET

  async function handler(params, ctx = {}) {
    if (typeof config.approve === 'function') {
      const ok = await config.approve(params, ctx)
      if (ok === false) {
        const err = new Error('User rejected sampling request')
        err.code = REJECTED_CODE
        throw err
      }
    }

    const request = mcpSamplingToModelRequest(params, {
      model: config.model,
      target,
      temperature: config.temperature,
      maxTokensCap: cap,
    })
    const telemetry = typeof config.telemetry === 'function'
      ? config.telemetry(params, ctx)
      : config.telemetry
    const result = await invoke({
      endpoint: { url: config.url, apiKey: config.apiKey },
      target,
      request,
      signal: ctx.signal,
      telemetry,
      runtime: { mcpSampling: true },
    })
    return modelTurnResultToMcpSamplingResult(result, config.model)
  }

  handler.supportsTools = true
  return handler
}

/**
 * Convert an MCP sampling request into canonical messages, local tools, and
 * protocol-neutral generation hints. This intermediate representation contains
 * no endpoint credentials or provider request fields.
 *
 * @param {object} params
 * @param {{ temperature?: number, maxTokensCap?: number }} opts
 */
export function mcpSamplingToCanonical(params, opts = {}) {
  const messages = []
  if (typeof params.systemPrompt === 'string' && params.systemPrompt.length > 0) {
    messages.push({ role: 'system', content: params.systemPrompt })
  }

  for (const message of Array.isArray(params.messages) ? params.messages : []) {
    const blocks = Array.isArray(message.content) ? message.content : [message.content]
    if (message.role === 'assistant') {
      const text = []
      const toolCalls = []
      for (const block of blocks) {
        if (block?.type === 'tool_use') {
          toolCalls.push({
            id: String(block.id),
            type: 'function',
            function: {
              name: String(block.name),
              arguments: JSON.stringify(block.input ?? {}),
            },
          })
        } else {
          text.push(blockToText(block))
        }
      }
      const canonical = {
        role: 'assistant',
        content: text.filter(Boolean).join('\n') || null,
      }
      if (toolCalls.length > 0) canonical.tool_calls = toolCalls
      messages.push(canonical)
      continue
    }

    // MCP user tool_result blocks become paired canonical tool messages. Any
    // remaining user blocks stay together as one canonical user message.
    const parts = []
    for (const block of blocks) {
      if (block?.type === 'tool_result') {
        const inner = Array.isArray(block.content) ? block.content : []
        const resultParts = []
        let hasImage = false
        for (const item of inner) {
          if (item?.type === 'image' && typeof item.data === 'string') {
            hasImage = true
            resultParts.push({
              type: 'image_url',
              image_url: {
                url: `data:${item.mimeType ?? 'image/png'};base64,${item.data}`,
              },
            })
            continue
          }
          const text = blockToText(item)
          if (text) resultParts.push({ type: 'text', text })
        }

        let content
        if (hasImage) {
          content = resultParts
          if (block.isError) content = [{ type: 'text', text: 'Error: ' }, ...content]
        } else {
          let text = resultParts.map(part => part.text).join('\n')
          if (!text && block.structuredContent !== undefined) {
            text = JSON.stringify(block.structuredContent)
          }
          content = (block.isError ? 'Error: ' : '') + (text || '')
        }
        messages.push({
          role: 'tool',
          tool_call_id: String(block.toolUseId),
          content,
        })
      } else if (block?.type === 'image' && typeof block.data === 'string') {
        parts.push({
          type: 'image_url',
          image_url: {
            url: `data:${block.mimeType ?? 'image/png'};base64,${block.data}`,
          },
        })
      } else {
        const text = blockToText(block)
        if (text) parts.push({ type: 'text', text })
      }
    }
    if (parts.length > 0) {
      const onlyText = parts.every(part => part.type === 'text')
      messages.push({
        role: 'user',
        content: onlyText ? parts.map(part => part.text).join('\n') : parts,
      })
    }
  }

  const maxTokensCap = opts.maxTokensCap ?? 4096
  const generation = {
    maxOutputTokens: Math.min(Number(params.maxTokens) || maxTokensCap, maxTokensCap),
  }
  const temperature = typeof params.temperature === 'number'
    ? params.temperature
    : opts.temperature
  if (typeof temperature === 'number') generation.temperature = temperature
  if (Array.isArray(params.stopSequences) && params.stopSequences.length > 0) {
    generation.stopSequences = params.stopSequences.slice(0, 4)
  }

  const tools = Array.isArray(params.tools) && params.tools.length > 0
    ? params.tools.map(tool => ({
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
      }))
    : []
  const mode = params.toolChoice?.mode
  if (tools.length > 0 && TOOL_CHOICE_MODES.has(mode)) generation.toolChoice = mode

  return { messages, tools, generation }
}

/**
 * MCP CreateMessageRequest.params → protocol-neutral ModelRequest.
 *
 * @param {object} params
 * @param {{
 *   model: string,
 *   target?: { protocol: string, protocolOptions: object },
 *   temperature?: number,
 *   maxTokensCap?: number,
 * }} opts
 */
export function mcpSamplingToModelRequest(params, opts) {
  const canonical = mcpSamplingToCanonical(params, opts)
  return createModelRequestFromMessages({
    model: opts.model,
    messages: canonical.messages,
    tools: canonical.tools,
    generation: canonical.generation,
    target: opts.target ?? DEFAULT_TARGET,
  })
}

/**
 * Protocol-neutral ModelTurnResult → MCP CreateMessageResult.
 * Opaque provider state is intentionally neither inspected nor returned.
 */
export function modelTurnResultToMcpSamplingResult(result, fallbackModel) {
  const model = typeof result?.model === 'string' && result.model
    ? result.model
    : fallbackModel
  const toolCalls = Array.isArray(result?.toolCalls) ? result.toolCalls : []

  if (toolCalls.length > 0) {
    const content = []
    if (typeof result.text === 'string' && result.text.trim()) {
      content.push({ type: 'text', text: result.text })
    }
    for (const call of toolCalls) {
      content.push({
        type: 'tool_use',
        id: String(call.id),
        name: String(call.name),
        input: structuredClone(call.arguments ?? {}),
      })
    }
    return { role: 'assistant', model, content, stopReason: 'toolUse' }
  }

  const kind = result?.termination?.kind
  const providerReason = result?.termination?.providerReason
  const stopReason = kind === 'length'
    ? 'maxTokens'
    : kind === 'stop'
      ? (providerReason === 'stop_sequence' ? 'stopSequence' : 'endTurn')
      : (providerReason ?? 'endTurn')
  return {
    role: 'assistant',
    model,
    content: { type: 'text', text: typeof result?.text === 'string' ? result.text : '' },
    stopReason,
  }
}

function blockToText(block) {
  if (!block || typeof block !== 'object') return ''
  switch (block.type) {
    case 'text': return typeof block.text === 'string' ? block.text : ''
    case 'audio': return `[audio ${block.mimeType ?? ''}]`
    case 'image': return `[image ${block.mimeType ?? ''}]`
    case 'resource': return typeof block.resource?.text === 'string'
      ? block.resource.text
      : `[resource ${block.resource?.uri ?? ''}]`
    case 'resource_link': return `[resource_link ${block.uri ?? ''}]`
    default: return ''
  }
}
