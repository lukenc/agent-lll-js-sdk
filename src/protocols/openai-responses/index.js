import { defineAdapterHooks } from '../adapter.js'
import { OPENAI_RESPONSES_CAPABILITIES } from '../capabilities.js'
import {
  extractOpenAIResponsesErrorHeaderFields,
  openAIResponsesRequestIdFromHeaders,
  parseOpenAIResponsesHttpErrorResponse,
} from './errors.js'
import {
  deriveOpenAIResponsesProtocolOptions,
  normalizeOpenAIResponsesProtocolOptions,
} from './config.js'
import { prepareOpenAIResponsesModelRequest } from './request.js'
import {
  decodeOpenAIResponsesResponse,
  describeOpenAIResponsesProviderBindings,
  openAIResponsesVisibleReasoning,
  projectOpenAIResponsesModelResultToLegacy,
  projectOpenAIResponsesProviderReplay,
  projectOpenAIResponsesTurnToCanonicalMemory,
  validateOpenAIResponsesProviderReplay,
} from './response.js'
import {
  createOpenAIResponsesStreamAccumulator,
  parseOpenAIResponsesSseFrame,
} from './stream.js'

const PROTOCOL = 'openai-responses'

/** Decode one successful OpenAI Responses JSON response. */
async function parseOpenAIResponsesModelResponse({ response, headers }) {
  const raw = await response.json()
  return decodeOpenAIResponsesResponse(raw, {
    requestId: openAIResponsesRequestIdFromHeaders(headers),
  })
}

/**
 * Bridge transport-decoded named SSE frames to the strict Responses semantic
 * accumulator. The shared client remains unaware of supplier event names.
 */
function createOpenAIResponsesHttpStreamAccumulator({ headers } = {}) {
  const errorHeaderFields = extractOpenAIResponsesErrorHeaderFields(headers)
  const accumulator = createOpenAIResponsesStreamAccumulator({
    requestId: openAIResponsesRequestIdFromHeaders(headers),
    errorHeaderFields,
  })
  return {
    accept(frame) {
      const parsed = parseOpenAIResponsesSseFrame(frame)
      return parsed === null ? [] : accumulator.accept(parsed)
    },
    finish() {
      return accumulator.finish()
    },
  }
}

/** Parse a non-2xx Responses response through the bounded safe error codec. */
async function parseOpenAIResponsesHttpError({ response }) {
  return parseOpenAIResponsesHttpErrorResponse(response)
}

function openAIResponsesTelemetryFinishReasons(result) {
  const kind = result?.termination?.kind
  return typeof kind === 'string' ? [kind] : []
}

/** Build the frozen OpenAI Responses adapter with common provider-state dispatch. */
export function createOpenAIResponsesAdapter({ validateProviderReplay }) {
  if (typeof validateProviderReplay !== 'function') {
    throw new TypeError('validateProviderReplay must be a function')
  }

  const hooks = defineAdapterHooks({
    prepareRequest: options => prepareOpenAIResponsesModelRequest({
      ...options,
      projectProviderReplay: projectOpenAIResponsesProviderReplay,
      validateProviderReplay,
    }),
    parseResponse: parseOpenAIResponsesModelResponse,
    createStreamAccumulator: createOpenAIResponsesHttpStreamAccumulator,
    projections: {
      toLegacyResponse: projectOpenAIResponsesModelResultToLegacy,
      // Public low-level protocol stream projection remains unavailable while
      // the legacy facade is restricted to OpenAI Chat Completions.
      toLegacyStreamEvent: () => undefined,
      toCanonicalMemoryEntry: projectOpenAIResponsesTurnToCanonicalMemory,
      visibleReasoning: openAIResponsesVisibleReasoning,
    },
    parseHttpError: parseOpenAIResponsesHttpError,
    retention: {
      describeBindings: describeOpenAIResponsesProviderBindings,
      validateReplay: validateOpenAIResponsesProviderReplay,
    },
  })

  return Object.freeze({
    protocol: PROTOCOL,
    telemetrySystem: () => 'openai',
    telemetryFinishReasons: openAIResponsesTelemetryFinishReasons,
    capabilities: OPENAI_RESPONSES_CAPABILITIES,
    normalizeProtocolOptions: normalizeOpenAIResponsesProtocolOptions,
    deriveProtocolOptions: deriveOpenAIResponsesProtocolOptions,
    ...hooks,
  })
}
