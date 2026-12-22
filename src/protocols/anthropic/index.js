import { defineAdapterHooks } from '../adapter.js'
import { ANTHROPIC_MESSAGES_CAPABILITIES } from '../capabilities.js'
import {
  anthropicRequestIdFromHeaders,
  extractAnthropicErrorHeaderFields,
  parseAnthropicHttpErrorResponse,
} from './errors.js'
import {
  deriveAnthropicProtocolOptions,
  normalizeAnthropicProtocolOptions,
} from './config.js'
import { prepareAnthropicModelRequest } from './request.js'
import {
  anthropicVisibleReasoning,
  decodeAnthropicResponse,
  describeAnthropicProviderBindings,
  projectAnthropicModelResultToLegacy,
  projectAnthropicProviderReplay,
  projectAnthropicTurnToCanonicalMemory,
  validateAnthropicProviderReplay,
} from './response.js'
import {
  createAnthropicStreamAccumulator,
  parseAnthropicSseFrame,
} from './stream.js'

const PROTOCOL = 'anthropic-messages'

/** Decode one successful Anthropic Messages JSON response. */
async function parseAnthropicModelResponse({ response, headers, requestContext }) {
  const raw = await response.json()
  return decodeAnthropicResponse(raw, {
    requestId: anthropicRequestIdFromHeaders(headers),
    prefixDigest: requestContext?.prefixDigest,
  })
}

/**
 * Bridge transport-decoded named SSE frames to the strict Anthropic semantic
 * accumulator. The shared client remains unaware of supplier event names.
 */
function createAnthropicHttpStreamAccumulator({ headers, requestContext } = {}) {
  const errorHeaderFields = extractAnthropicErrorHeaderFields(headers)
  const accumulator = createAnthropicStreamAccumulator({
    requestId: anthropicRequestIdFromHeaders(headers),
    prefixDigest: requestContext?.prefixDigest,
    errorHeaderFields,
  })
  return {
    accept(frame) {
      const parsed = parseAnthropicSseFrame(frame)
      return parsed === null ? [] : accumulator.accept(parsed)
    },
    finish() {
      return accumulator.finish()
    },
  }
}

/** Parse a non-2xx Anthropic response through the bounded safe error codec. */
async function parseAnthropicHttpError({ response }) {
  return parseAnthropicHttpErrorResponse(response)
}

function anthropicTelemetryFinishReasons(result) {
  const kind = result?.termination?.kind
  return typeof kind === 'string' ? [kind] : []
}

/** Build the frozen Anthropic adapter with common provider-state dispatch. */
export function createAnthropicMessagesAdapter({ validateProviderReplay }) {
  if (typeof validateProviderReplay !== 'function') {
    throw new TypeError('validateProviderReplay must be a function')
  }

  const hooks = defineAdapterHooks({
    prepareRequest: options => prepareAnthropicModelRequest({
      ...options,
      projectProviderReplay: projectAnthropicProviderReplay,
      validateProviderReplay,
    }),
    parseResponse: parseAnthropicModelResponse,
    createStreamAccumulator: createAnthropicHttpStreamAccumulator,
    projections: {
      toLegacyResponse: projectAnthropicModelResultToLegacy,
      // Public low-level Anthropic stream projection remains intentionally
      // unavailable until its dedicated compatibility-facade task.
      toLegacyStreamEvent: () => undefined,
      toCanonicalMemoryEntry: projectAnthropicTurnToCanonicalMemory,
      visibleReasoning: anthropicVisibleReasoning,
    },
    parseHttpError: parseAnthropicHttpError,
    retention: {
      describeBindings: describeAnthropicProviderBindings,
      validateReplay: validateAnthropicProviderReplay,
    },
  })

  return Object.freeze({
    protocol: PROTOCOL,
    telemetrySystem: () => 'anthropic',
    telemetryFinishReasons: anthropicTelemetryFinishReasons,
    capabilities: ANTHROPIC_MESSAGES_CAPABILITIES,
    normalizeProtocolOptions: normalizeAnthropicProtocolOptions,
    deriveProtocolOptions: deriveAnthropicProtocolOptions,
    ...hooks,
  })
}
