const CAPABILITY_KEYS = new Set([
  'historyModes',
  'continuationIds',
  'tools',
  'inputModalities',
  'toolResultModalities',
  'providerState',
  'stream',
])
const TOOL_CAPABILITY_KEYS = new Set(['localFunction', 'server'])
const PROVIDER_STATE_CAPABILITY_KEYS = new Set(['opaqueReplay', 'retentionHook'])
const STREAM_CAPABILITY_KEYS = new Set([
  'itemLifecycle',
  'textDelta',
  'reasoningDelta',
  'localToolArgumentsDelta',
])
const PREFLIGHT_OPTION_KEYS = new Set([
  'historyMode',
  'continuationIds',
  'serverTools',
  'stream',
])

export const ADAPTER_HISTORY_MODES = Object.freeze([
  'full-history',
  'provider-managed',
])
export const OPAQUE_REPLAY_MODES = Object.freeze([
  'none',
  'message-bound',
  'turn-bound',
])

const HISTORY_MODE_SET = new Set(ADAPTER_HISTORY_MODES)
const OPAQUE_REPLAY_MODE_SET = new Set(OPAQUE_REPLAY_MODES)
const REPLAY_MODE_RANK = Object.freeze({
  none: 0,
  'message-bound': 1,
  'turn-bound': 2,
})

/**
 * Defines the runtime semantics an adapter can preserve. This is deliberately
 * separate from provider metadata: capabilities describe implemented SDK
 * behavior, not features inferred from a provider, model, URL, or response.
 */
export function defineAdapterCapabilities(value) {
  assertPlainObject(value, 'adapter capabilities')
  assertAllowedKeys(value, CAPABILITY_KEYS, 'adapter capabilities')

  const historyModes = copyUniqueStringArray(
    value.historyModes,
    'adapter capabilities.historyModes',
    HISTORY_MODE_SET
  )
  if (historyModes.length === 0) {
    throw new TypeError('adapter capabilities.historyModes must not be empty')
  }

  assertBoolean(value.continuationIds, 'adapter capabilities.continuationIds')

  assertPlainObject(value.tools, 'adapter capabilities.tools')
  assertAllowedKeys(value.tools, TOOL_CAPABILITY_KEYS, 'adapter capabilities.tools')
  assertBoolean(value.tools.localFunction, 'adapter capabilities.tools.localFunction')
  assertBoolean(value.tools.server, 'adapter capabilities.tools.server')

  const inputModalities = copyUniqueStringArray(
    value.inputModalities,
    'adapter capabilities.inputModalities'
  )
  const toolResultModalities = copyUniqueStringArray(
    value.toolResultModalities,
    'adapter capabilities.toolResultModalities'
  )

  assertPlainObject(value.providerState, 'adapter capabilities.providerState')
  assertAllowedKeys(
    value.providerState,
    PROVIDER_STATE_CAPABILITY_KEYS,
    'adapter capabilities.providerState'
  )
  if (!OPAQUE_REPLAY_MODE_SET.has(value.providerState.opaqueReplay)) {
    throw new TypeError(
      `adapter capabilities.providerState.opaqueReplay must be one of: ${OPAQUE_REPLAY_MODES.join(', ')}`
    )
  }
  assertBoolean(
    value.providerState.retentionHook,
    'adapter capabilities.providerState.retentionHook'
  )

  assertPlainObject(value.stream, 'adapter capabilities.stream')
  assertAllowedKeys(value.stream, STREAM_CAPABILITY_KEYS, 'adapter capabilities.stream')
  for (const key of STREAM_CAPABILITY_KEYS) {
    assertBoolean(value.stream[key], `adapter capabilities.stream.${key}`)
  }

  return Object.freeze({
    historyModes: Object.freeze(historyModes),
    continuationIds: value.continuationIds,
    tools: Object.freeze({
      localFunction: value.tools.localFunction,
      server: value.tools.server,
    }),
    inputModalities: Object.freeze(inputModalities),
    toolResultModalities: Object.freeze(toolResultModalities),
    providerState: Object.freeze({
      opaqueReplay: value.providerState.opaqueReplay,
      retentionHook: value.providerState.retentionHook,
    }),
    stream: Object.freeze({
      itemLifecycle: value.stream.itemLifecycle,
      textDelta: value.stream.textDelta,
      reasoningDelta: value.stream.reasoningDelta,
      localToolArgumentsDelta: value.stream.localToolArgumentsDelta,
    }),
  })
}

const COMMON_CURRENT_CAPABILITIES = Object.freeze({
  historyModes: Object.freeze(['full-history']),
  continuationIds: false,
  tools: Object.freeze({
    localFunction: true,
    server: false,
  }),
  inputModalities: Object.freeze(['text', 'image']),
  toolResultModalities: Object.freeze(['text', 'image']),
  stream: Object.freeze({
    itemLifecycle: true,
    textDelta: true,
    reasoningDelta: true,
    localToolArgumentsDelta: true,
  }),
})

export const OPENAI_CHAT_COMPLETIONS_CAPABILITIES = defineAdapterCapabilities({
  ...COMMON_CURRENT_CAPABILITIES,
  providerState: {
    opaqueReplay: 'none',
    retentionHook: false,
  },
})

export const ANTHROPIC_MESSAGES_CAPABILITIES = defineAdapterCapabilities({
  ...COMMON_CURRENT_CAPABILITIES,
  providerState: {
    opaqueReplay: 'turn-bound',
    retentionHook: true,
  },
})

export const OPENAI_RESPONSES_CAPABILITIES = defineAdapterCapabilities({
  ...COMMON_CURRENT_CAPABILITIES,
  providerState: {
    opaqueReplay: 'turn-bound',
    retentionHook: true,
  },
})

/**
 * Extracts only capability-relevant semantics from a ModelRequest. Opaque
 * ProviderState payloads are not inspected; only their common routing fields
 * and the presence of replay/continuation attachments are observed.
 */
export function describeModelRequestRequirements(request, options = {}) {
  assertPlainObject(request, 'ModelRequest')
  assertPlainObject(options, 'preflight options')
  assertAllowedKeys(options, PREFLIGHT_OPTION_KEYS, 'preflight options')

  const input = request.input ?? []
  const instructions = request.instructions ?? []
  const tools = request.tools ?? []
  assertArray(input, 'ModelRequest.input')
  assertArray(instructions, 'ModelRequest.instructions')
  assertArray(tools, 'ModelRequest.tools')

  let historyMode = options.historyMode
  if (historyMode !== undefined) {
    assertHistoryMode(historyMode, 'preflight options.historyMode')
  }

  let continuationIds = options.continuationIds ?? false
  let localFunctionTools = false
  let serverTools = options.serverTools ?? false
  assertBoolean(continuationIds, 'preflight options.continuationIds')
  assertBoolean(serverTools, 'preflight options.serverTools')

  const inputModalities = new Set()
  const toolResultModalities = new Set()
  let opaqueReplay = 'none'

  for (let index = 0; index < instructions.length; index++) {
    const instruction = instructions[index]
    assertPlainObject(instruction, `ModelRequest.instructions[${index}]`)
    collectContentModalities(
      instruction.content,
      inputModalities,
      `ModelRequest.instructions[${index}].content`
    )
  }

  for (let index = 0; index < tools.length; index++) {
    const tool = tools[index]
    assertPlainObject(tool, `ModelRequest.tools[${index}]`)
    if (tool.kind === 'server' || tool.type === 'server') {
      serverTools = true
    } else {
      localFunctionTools = true
    }
  }

  for (let index = 0; index < input.length; index++) {
    const entry = input[index]
    assertPlainObject(entry, `ModelRequest.input[${index}]`)

    switch (entry.kind) {
      case 'message':
        collectContentModalities(
          entry.content,
          inputModalities,
          `ModelRequest.input[${index}].content`
        )
        if (entry.providerState !== undefined) {
          const stateRequirement = describeProviderStateRequirement(
            entry.providerState,
            'message-bound',
            `ModelRequest.input[${index}].providerState`
          )
          historyMode = mergeHistoryMode(historyMode, stateRequirement.historyMode)
          continuationIds ||= stateRequirement.continuationIds
          opaqueReplay = strongerReplayMode(opaqueReplay, stateRequirement.opaqueReplay)
        }
        break

      case 'local_tool_call':
        localFunctionTools = true
        if (entry.providerState !== undefined) {
          const stateRequirement = describeProviderStateRequirement(
            entry.providerState,
            'message-bound',
            `ModelRequest.input[${index}].providerState`
          )
          historyMode = mergeHistoryMode(historyMode, stateRequirement.historyMode)
          continuationIds ||= stateRequirement.continuationIds
          opaqueReplay = strongerReplayMode(opaqueReplay, stateRequirement.opaqueReplay)
        }
        break

      case 'local_tool_result':
        localFunctionTools = true
        assertPlainObject(entry.result, `ModelRequest.input[${index}].result`)
        collectContentModalities(
          entry.result.content,
          toolResultModalities,
          `ModelRequest.input[${index}].result.content`
        )
        break

      case 'provider_replay': {
        const stateRequirement = describeProviderStateRequirement(
          entry.state,
          'turn-bound',
          `ModelRequest.input[${index}].state`
        )
        historyMode = mergeHistoryMode(historyMode, stateRequirement.historyMode)
        continuationIds ||= stateRequirement.continuationIds
        opaqueReplay = strongerReplayMode(opaqueReplay, stateRequirement.opaqueReplay)
        break
      }

      case 'server_tool_call':
      case 'server_tool_result':
        serverTools = true
        break

      default:
        throw new TypeError(`ModelRequest.input[${index}].kind is unsupported`)
    }
  }

  const stream = normalizeStreamRequirements(options.stream)

  return Object.freeze({
    historyMode: historyMode ?? 'full-history',
    continuationIds,
    tools: Object.freeze({
      localFunction: localFunctionTools,
      server: serverTools,
    }),
    inputModalities: Object.freeze([...inputModalities]),
    toolResultModalities: Object.freeze([...toolResultModalities]),
    providerState: Object.freeze({ opaqueReplay }),
    stream: Object.freeze(stream),
  })
}

/**
 * Rejects request semantics that the selected adapter has not declared. The
 * decision has exactly two inputs: a capability declaration and request
 * semantics. Endpoint/provider/model/response metadata is neither accepted as
 * an option nor read from ModelRequest.
 */
export function preflightAdapterCapabilities(capabilities, request, options = {}) {
  const supported = defineAdapterCapabilities(capabilities)
  const required = describeModelRequestRequirements(request, options)

  if (!supported.historyModes.includes(required.historyMode)) {
    throw unsupportedCapability('history mode', required.historyMode)
  }
  if (required.continuationIds && !supported.continuationIds) {
    throw unsupportedCapability('continuation IDs', true)
  }
  if (required.tools.localFunction && !supported.tools.localFunction) {
    throw unsupportedCapability('local function tools', true)
  }
  if (required.tools.server && !supported.tools.server) {
    throw unsupportedCapability('server tools', true)
  }

  assertSupportedModalities(
    required.inputModalities,
    supported.inputModalities,
    'input modality'
  )
  assertSupportedModalities(
    required.toolResultModalities,
    supported.toolResultModalities,
    'tool-result modality'
  )

  if (
    REPLAY_MODE_RANK[required.providerState.opaqueReplay] >
    REPLAY_MODE_RANK[supported.providerState.opaqueReplay]
  ) {
    throw unsupportedCapability('opaque replay', required.providerState.opaqueReplay)
  }

  for (const key of STREAM_CAPABILITY_KEYS) {
    if (required.stream[key] && !supported.stream[key]) {
      throw unsupportedCapability(`stream.${key}`, true)
    }
  }

  return required
}

function describeProviderStateRequirement(state, replayBinding, label) {
  assertPlainObject(state, label)
  assertHistoryMode(state.mode, `${label}.mode`)
  const hasReplay = Object.hasOwn(state, 'replay') && state.replay !== undefined
  return {
    historyMode: state.mode,
    continuationIds: Object.hasOwn(state, 'continuation') && state.continuation !== undefined,
    opaqueReplay: hasReplay ? replayBinding : 'none',
  }
}

function collectContentModalities(content, target, label) {
  if (typeof content === 'string') {
    target.add('text')
    return
  }
  assertArray(content, label)
  for (let index = 0; index < content.length; index++) {
    const part = content[index]
    assertPlainObject(part, `${label}[${index}]`)
    if (typeof part.kind !== 'string' || part.kind.length === 0) {
      throw new TypeError(`${label}[${index}].kind must be a non-empty string`)
    }
    target.add(part.kind)
  }
}

function normalizeStreamRequirements(value) {
  const empty = {
    itemLifecycle: false,
    textDelta: false,
    reasoningDelta: false,
    localToolArgumentsDelta: false,
  }
  if (value === undefined || value === false) return empty
  if (value === true) {
    return {
      ...empty,
      itemLifecycle: true,
      textDelta: true,
    }
  }

  assertPlainObject(value, 'preflight options.stream')
  assertAllowedKeys(value, STREAM_CAPABILITY_KEYS, 'preflight options.stream')
  const normalized = { ...empty }
  for (const key of STREAM_CAPABILITY_KEYS) {
    if (value[key] !== undefined) {
      assertBoolean(value[key], `preflight options.stream.${key}`)
      normalized[key] = value[key]
    }
  }
  return normalized
}

function mergeHistoryMode(current, next) {
  if (current === undefined) return next
  if (current !== next) {
    throw new TypeError(`ModelRequest contains conflicting history modes: ${current}, ${next}`)
  }
  return current
}

function strongerReplayMode(left, right) {
  return REPLAY_MODE_RANK[right] > REPLAY_MODE_RANK[left] ? right : left
}

function assertSupportedModalities(required, supported, label) {
  const supportedSet = new Set(supported)
  for (const modality of required) {
    if (!supportedSet.has(modality)) throw unsupportedCapability(label, modality)
  }
}

function unsupportedCapability(capability, requested) {
  const error = new TypeError(
    `Adapter does not support requested ${capability}: ${JSON.stringify(requested)}`
  )
  error.code = 'unsupported_adapter_capability'
  error.capability = capability
  return error
}

function copyUniqueStringArray(value, label, allowed) {
  assertArray(value, label)
  const seen = new Set()
  const copy = []
  for (let index = 0; index < value.length; index++) {
    const item = value[index]
    if (typeof item !== 'string' || item.length === 0) {
      throw new TypeError(`${label}[${index}] must be a non-empty string`)
    }
    if (allowed && !allowed.has(item)) {
      throw new TypeError(`${label}[${index}] is unsupported`)
    }
    if (seen.has(item)) throw new TypeError(`${label} must not contain duplicates`)
    seen.add(item)
    copy.push(item)
  }
  return copy
}

function assertHistoryMode(value, label) {
  if (!HISTORY_MODE_SET.has(value)) {
    throw new TypeError(`${label} must be one of: ${ADAPTER_HISTORY_MODES.join(', ')}`)
  }
}

function assertAllowedKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`${label} contains unsupported field ${JSON.stringify(key)}`)
  }
}

function assertBoolean(value, label) {
  if (typeof value !== 'boolean') throw new TypeError(`${label} must be a boolean`)
}

function assertArray(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`)
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label} must be a plain object`)
  }
}
