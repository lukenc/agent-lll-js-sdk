import { LlmApiError } from '../openai-chat-completions.js'

const PROTOCOL = 'anthropic-messages'
const MAX_ERROR_MESSAGE_CHARS = 512
const MAX_ERROR_BODY_CHARS = 2048
const MAX_HEADER_VALUE_CHARS = 256
const MAX_REQUEST_ID_CHARS = 200
const MAX_SANITIZE_INPUT_CHARS = 8192
const SAFE_ERROR_TYPE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/
const SAFE_HEADER_VALUE_RE = /^[\x20-\x7e]{1,256}$/

const PLACEHOLDERS = Object.freeze({
  credential: '[REDACTED_CREDENTIAL]',
  base64: '[REDACTED_BASE64]',
  signature: '[REDACTED_THINKING_SIGNATURE]',
  redactedData: '[REDACTED_THINKING_DATA]',
  protected: '[REDACTED_PROTECTED_VALUE]',
})

/**
 * Every retained response header has a dedicated scalar constructor field.
 * Adding a header requires an explicit entry here; raw header objects never
 * cross the Anthropic error-construction boundary.
 */
const SAFE_HEADER_FIELDS = Object.freeze([
  ['contentType', 'content-type'],
  ['requestIdHeader', 'request-id'],
  ['xRequestIdHeader', 'x-request-id'],
  ['oneApiRequestIdHeader', 'x-oneapi-request-id'],
  ['shouldRetry', 'x-should-retry'],
  ['retryAfter', 'retry-after'],
  ['retryAfterMs', 'retry-after-ms'],
  ['rateLimitRequestsLimit', 'anthropic-ratelimit-requests-limit'],
  ['rateLimitRequestsRemaining', 'anthropic-ratelimit-requests-remaining'],
  ['rateLimitRequestsReset', 'anthropic-ratelimit-requests-reset'],
  ['rateLimitTokensLimit', 'anthropic-ratelimit-tokens-limit'],
  ['rateLimitTokensRemaining', 'anthropic-ratelimit-tokens-remaining'],
  ['rateLimitTokensReset', 'anthropic-ratelimit-tokens-reset'],
  ['rateLimitInputTokensLimit', 'anthropic-ratelimit-input-tokens-limit'],
  ['rateLimitInputTokensRemaining', 'anthropic-ratelimit-input-tokens-remaining'],
  ['rateLimitInputTokensReset', 'anthropic-ratelimit-input-tokens-reset'],
  ['rateLimitOutputTokensLimit', 'anthropic-ratelimit-output-tokens-limit'],
  ['rateLimitOutputTokensRemaining', 'anthropic-ratelimit-output-tokens-remaining'],
  ['rateLimitOutputTokensReset', 'anthropic-ratelimit-output-tokens-reset'],
])

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function bounded(value, maxChars) {
  const source = String(value ?? '')
  if (source.length <= maxChars) return source
  return `${source.slice(0, Math.max(0, maxChars - 1))}…`
}

/**
 * Scrub provider-controlled diagnostic text before it can become an exposed
 * error field, log line, stack message, or telemetry attribute. This is
 * intentionally more aggressive than request/response codecs: diagnostics do
 * not need lossless payload fidelity.
 */
export function sanitizeAnthropicErrorText(value, maxChars = MAX_ERROR_MESSAGE_CHARS) {
  const source = String(value ?? '').slice(0, MAX_SANITIZE_INPUT_CHARS)
  let safe = source
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(
      /data:[^;,\s]+;base64,[A-Za-z0-9+/_=-]+/gi,
      PLACEHOLDERS.base64,
    )
    .replace(/\bBearer\s+[^\s,;}\]]+/gi, `Bearer ${PLACEHOLDERS.credential}`)
    .replace(
      /(["']?(?:authorization|x-api-key|api[_-]?key|access[_-]?token|client[_-]?secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      (_, prefix) => `${prefix}${PLACEHOLDERS.credential}`,
    )
    .replace(
      /(["']?signature["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      (_, prefix) => `${prefix}${PLACEHOLDERS.signature}`,
    )
    .replace(
      /(["']?(?:redacted[_-]?(?:thinking[_-]?)?data|redacted[_-]?thinking|data)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      (_, prefix) => `${prefix}${PLACEHOLDERS.redactedData}`,
    )
    .replace(/\bsk-(?:ant|proj)-[A-Za-z0-9._-]+\b/gi, PLACEHOLDERS.credential)
    .replace(/\b[A-Za-z0-9+/_=-]{80,}\b/g, PLACEHOLDERS.base64)
    .replace(
      /\b[A-Za-z0-9._-]*(?:secret|credential|signature|redacted(?:[_-]?thinking)?(?:[_-]?data)?|api[_-]?key|bearer|base64)[A-Za-z0-9._-]*\b/gi,
      token => token.startsWith('REDACTED_') ? token : PLACEHOLDERS.protected,
    )

  safe = safe.replace(/\s+/g, ' ').trim()
  return bounded(safe, maxChars)
}

export function sanitizeAnthropicErrorType(value) {
  return typeof value === 'string' && SAFE_ERROR_TYPE_RE.test(value)
    ? value
    : 'unknown_error'
}

function sanitizeRequestId(value) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || /^sk-/i.test(value)
  ) return undefined
  const boundedValue = bounded(value, MAX_REQUEST_ID_CHARS)
  if (!SAFE_REQUEST_ID_RE.test(boundedValue)) return undefined
  const scrubbed = sanitizeAnthropicErrorText(boundedValue, MAX_REQUEST_ID_CHARS)
  return scrubbed === boundedValue ? boundedValue : undefined
}

function sanitizeHeaderValue(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const boundedValue = bounded(value, MAX_HEADER_VALUE_CHARS)
  if (!SAFE_HEADER_VALUE_RE.test(boundedValue)) return undefined
  const scrubbed = sanitizeAnthropicErrorText(boundedValue, MAX_HEADER_VALUE_CHARS)
  return scrubbed === boundedValue ? boundedValue : undefined
}

function readHeader(headers, name) {
  if (headers === null || headers === undefined) return undefined
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return value === null ? undefined : value
  }
  if (!isPlainObject(headers)) return undefined
  const direct = headers[name]
  if (direct !== undefined) return direct
  const key = Object.keys(headers).find(candidate => candidate.toLowerCase() === name)
  return key === undefined ? undefined : headers[key]
}

const REQUEST_ID_HEADER_FIELDS = new Set([
  'requestIdHeader',
  'xRequestIdHeader',
  'oneApiRequestIdHeader',
])

function requestIdFromScalarFields(fields) {
  const source = isPlainObject(fields) ? fields : {}
  for (const field of REQUEST_ID_HEADER_FIELDS) {
    const value = sanitizeRequestId(source[field])
    if (value !== undefined) return value
  }
  return undefined
}

/** Extract only explicitly allowed response headers into scalar fields. */
export function extractAnthropicErrorHeaderFields(headers) {
  const fields = {}
  for (const [field, headerName] of SAFE_HEADER_FIELDS) {
    const raw = readHeader(headers, headerName)
    const value = REQUEST_ID_HEADER_FIELDS.has(field)
      ? sanitizeRequestId(raw)
      : sanitizeHeaderValue(raw)
    if (value !== undefined) fields[field] = value
  }
  return fields
}

/** Return a safe request id for successful response metadata or errors. */
export function anthropicRequestIdFromHeaders(headers) {
  return requestIdFromScalarFields(extractAnthropicErrorHeaderFields(headers))
}

function safeProviderMessage(value, fallback) {
  if (typeof value !== 'string') return fallback
  const safe = sanitizeAnthropicErrorText(value, MAX_ERROR_MESSAGE_CHARS)
  return safe.length > 0 ? safe : fallback
}

function safeBody({ type, message, requestId }) {
  const body = JSON.stringify({
    type: 'error',
    error: { type, message },
    ...(requestId !== undefined ? { request_id: requestId } : {}),
  })
  return bounded(body, MAX_ERROR_BODY_CHARS)
}

function parsedHttpPayload(text, headerRequestId) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }

  const error = isPlainObject(parsed?.error) ? parsed.error : null
  const type = sanitizeAnthropicErrorType(error?.type)
  const requestId = headerRequestId ?? sanitizeRequestId(parsed?.request_id)
  const fallback = parsed === null
    ? 'Anthropic API returned a non-JSON error response'
    : 'Anthropic API request failed'
  const message = error === null
    ? safeProviderMessage(parsed === null ? text : undefined, fallback)
    : safeProviderMessage(error.message, fallback)

  return {
    type,
    requestId,
    message,
  }
}

function copySafeHeaderFields(source) {
  const copied = {}
  const fields = isPlainObject(source) ? source : {}
  for (const [field] of SAFE_HEADER_FIELDS) {
    const value = REQUEST_ID_HEADER_FIELDS.has(field)
      ? sanitizeRequestId(fields[field])
      : sanitizeHeaderValue(fields[field])
    if (value !== undefined) copied[field] = value
  }
  return copied
}

function headersFromScalarFields(fields) {
  const headers = {}
  for (const [field, headerName] of SAFE_HEADER_FIELDS) {
    const value = REQUEST_ID_HEADER_FIELDS.has(field)
      ? sanitizeRequestId(fields[field])
      : sanitizeHeaderValue(fields[field])
    if (value !== undefined) headers[headerName] = value
  }
  return Object.keys(headers).length > 0 ? headers : null
}

/**
 * Anthropic API error with a scalar-only constructor contract. Unknown fields,
 * raw responses, raw headers, requests, options, and credentials are ignored.
 * The inherited status/body/headers fields remain compatible with LlmApiError.
 */
export class AnthropicApiError extends LlmApiError {
  constructor(fields = {}) {
    const source = isPlainObject(fields) ? fields : {}
    const status = Number.isSafeInteger(source.status) && source.status >= 100 && source.status <= 599
      ? source.status
      : 500
    const type = sanitizeAnthropicErrorType(source.type)
    const requestId = sanitizeRequestId(source.requestId)
    const message = safeProviderMessage(
      source.message,
      'Anthropic API request failed',
    )
    const body = safeBody({ type, message, requestId })
    const headers = headersFromScalarFields(source)

    super(status, body, headers)
    this.type = type
    if (requestId !== undefined) this.requestId = requestId
    this.protocol = PROTOCOL
  }
}

/** Parse and sanitize one non-2xx Anthropic HTTP response. */
export async function parseAnthropicHttpErrorResponse(response) {
  const headerFields = extractAnthropicErrorHeaderFields(response?.headers)
  const rawBody = await response?.text?.().catch(() => '') ?? ''
  const parsed = parsedHttpPayload(rawBody, requestIdFromScalarFields(headerFields))
  return new AnthropicApiError({
    status: response?.status,
    message: parsed.message,
    type: parsed.type,
    requestId: parsed.requestId,
    ...headerFields,
  })
}

/** Build the same safe error shape for an Anthropic named-SSE error event. */
export function createAnthropicStreamApiError(data, fields = {}) {
  const source = isPlainObject(data) ? data : {}
  const providerError = isPlainObject(source.error) ? source.error : null
  const headerFields = copySafeHeaderFields(fields)
  const type = sanitizeAnthropicErrorType(providerError?.type)
  const requestId = sanitizeRequestId(fields?.requestId)
    ?? requestIdFromScalarFields(headerFields)
    ?? sanitizeRequestId(source.request_id)
  const message = safeProviderMessage(
    providerError?.message,
    'Anthropic stream reported an API error',
  )

  return new AnthropicApiError({
    status: 200,
    message,
    type,
    requestId,
    ...headerFields,
  })
}
