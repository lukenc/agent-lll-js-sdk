import { defineAdapterHooks } from '../protocols/adapter.js'
import { defineAdapterCapabilities } from '../protocols/capabilities.js'
import {
  createModelTurnResult,
  createNormalizedToolCall,
  toLegacyFinishReason,
} from '../model-io/model-result.js'
import { createProviderState } from '../model-io/provider-state.js'
import {
  createItemDeltaEvent,
  createItemDoneEvent,
  createItemStartEvent,
  createResultEvent,
  createUsageEvent,
} from '../model-io/stream-events.js'

export const EXTENSION_SEAM_PROTOCOL = 'extension-seam-fixture'

const EMPTY_BINDINGS = Object.freeze([])
const audit = []

export function resetExtensionSeamAudit() {
  audit.length = 0
}

export function getExtensionSeamAudit() {
  return structuredClone(audit)
}

const capabilities = defineAdapterCapabilities({
  historyModes: ['full-history'],
  continuationIds: false,
  tools: { localFunction: true, server: false },
  inputModalities: ['text', 'image'],
  toolResultModalities: ['text', 'image'],
  providerState: { opaqueReplay: 'turn-bound', retentionHook: true },
  stream: {
    itemLifecycle: true,
    textDelta: true,
    reasoningDelta: true,
    localToolArgumentsDelta: true,
  },
})

function packetToResult(packet = {}) {
  const calls = Array.isArray(packet.calls)
    ? packet.calls.map(call => createNormalizedToolCall({
        id: call.id,
        name: call.name,
        arguments: call.arguments ?? {},
        ...(call.errorCode !== undefined ? { errorCode: call.errorCode } : {}),
      }))
    : []
  const items = []
  if (typeof packet.reasoning === 'string') {
    items.push({ kind: 'reasoning', text: packet.reasoning })
  }
  if (Object.hasOwn(packet, 'text')) {
    items.push({ kind: 'message', role: 'assistant', content: String(packet.text ?? '') })
  }
  if (typeof packet.opaqueReference === 'string' && packet.opaqueReference) {
    items.push({
      kind: 'opaque',
      protocol: EXTENSION_SEAM_PROTOCOL,
      reference: packet.opaqueReference,
    })
  }
  for (const call of calls) items.push({ kind: 'local_tool_call', call })

  const statePayload = packet.state === undefined ? {} : structuredClone(packet.state)
  return createModelTurnResult({
    items,
    text: typeof packet.text === 'string' ? packet.text : '',
    ...(typeof packet.reasoning === 'string' ? { reasoningText: packet.reasoning } : {}),
    termination: {
      kind: packet.termination ?? (calls.length > 0 ? 'local_tool_calls' : 'stop'),
      providerReason: calls.length > 0 ? 'fixture_local_call' : 'fixture_stop',
    },
    usage: packet.usage,
    model: packet.model ?? 'fixture-model',
    providerState: createProviderState({
      protocol: EXTENSION_SEAM_PROTOCOL,
      replay: {
        kind: 'extension-seam-turn',
        payload: statePayload,
      },
    }),
    providerMetadata: {
      fixture: true,
      ...(packet.opaqueReference ? { opaqueReference: packet.opaqueReference } : {}),
    },
  })
}

function projectLegacyResult(result) {
  return {
    choices: [{
      message: {
        content: result.text,
        ...(result.toolCalls.length > 0
          ? {
              tool_calls: result.toolCalls.map(call => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: call.argumentsJson },
              })),
            }
          : {}),
      },
      finish_reason: toLegacyFinishReason(result.termination),
    }],
    model: result.model,
    usage: result.usage,
  }
}

class ExtensionSeamStreamAccumulator {
  constructor() {
    this.completed = false
    audit.push({ hook: 'createStreamAccumulator' })
  }

  accept(frame) {
    if (this.completed) throw new TypeError('extension fixture stream already completed')
    const packet = JSON.parse(frame.data)
    audit.push({ hook: 'stream.accept', kind: packet.kind })

    switch (packet.kind) {
      case 'item-start':
        return createItemStartEvent({ index: packet.index, item: packet.item })
      case 'text-delta':
        return createItemDeltaEvent({
          index: packet.index,
          delta: { kind: 'text', text: packet.text },
        })
      case 'reasoning-delta':
        return createItemDeltaEvent({
          index: packet.index,
          delta: { kind: 'reasoning', text: packet.text },
        })
      case 'arguments-delta':
        return createItemDeltaEvent({
          index: packet.index,
          itemId: packet.itemId,
          delta: { kind: 'tool_arguments', text: packet.text },
        })
      case 'opaque-delta':
        return createItemDeltaEvent({
          index: packet.index,
          delta: { kind: 'opaque', value: structuredClone(packet.value) },
        })
      case 'item-done':
        return createItemDoneEvent({ index: packet.index, item: packet.item })
      case 'usage':
        return createUsageEvent(packet.usage)
      case 'turn-complete':
        this.completed = true
        return createResultEvent(packetToResult(packet.turn))
      default:
        throw new TypeError(`unknown extension fixture stream packet ${JSON.stringify(packet.kind)}`)
    }
  }

  finish() {
    audit.push({ hook: 'stream.finish', completed: this.completed })
    if (!this.completed) throw new TypeError('extension fixture stream ended before turn completion')
    return []
  }
}

const hooks = defineAdapterHooks({
  prepareRequest({ apiKey, request, target, stream, runtime }) {
    audit.push({
      hook: 'prepareRequest',
      stream,
      model: request.model,
      inputKinds: request.input.map(entry => entry.kind),
      toolNames: request.tools.map(tool => tool.name),
    })
    return {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-extension-fixture-key': apiKey,
      },
      wireBody: {
        fixture_protocol: EXTENSION_SEAM_PROTOCOL,
        model: request.model,
        instructions: structuredClone(request.instructions),
        input: structuredClone(request.input),
        tools: structuredClone(request.tools),
        generation: structuredClone(request.generation),
        stream,
      },
      requestContext: {
        protocol: target.protocol,
        runtimeKeys: Object.keys(runtime ?? {}).sort(),
      },
    }
  },
  async parseResponse({ response }) {
    audit.push({ hook: 'parseResponse' })
    const body = await response.json()
    return packetToResult(body.fixture_turn)
  },
  createStreamAccumulator() {
    return new ExtensionSeamStreamAccumulator()
  },
  projections: {
    toLegacyResponse: projectLegacyResult,
    toLegacyStreamEvent() {
      return undefined
    },
    toCanonicalMemoryEntry({ entry }) {
      return entry
    },
    visibleReasoning() {
      return undefined
    },
  },
  async parseHttpError({ response }) {
    const body = await response.text().catch(() => '')
    const error = new Error(`extension fixture HTTP ${response.status}: ${body.slice(0, 80)}`)
    error.status = response.status
    return error
  },
  retention: {
    describeBindings() {
      return EMPTY_BINDINGS
    },
    validateReplay() {},
  },
})

export const extensionSeamAdapter = Object.freeze({
  protocol: EXTENSION_SEAM_PROTOCOL,
  telemetrySystem() {
    return 'extension-seam-fixture'
  },
  capabilities,
  normalizeProtocolOptions({ protocolOptions }) {
    return protocolOptions
  },
  deriveProtocolOptions({ parentOptions, overrides }) {
    return { ...(parentOptions ?? {}), ...(overrides ?? {}) }
  },
  ...hooks,
})
