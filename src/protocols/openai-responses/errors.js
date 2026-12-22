import { LlmApiError } from '../openai-chat-completions.js'

const PROTOCOL = 'openai-responses'
const MAX_ERROR_MESSAGE_CHARS = 512
const MAX_ERROR_BODY_CHARS = 2048
const MAX_HEADER_VALUE_CHARS = 256
const MAX_REQUEST_ID_CHARS = 200
const MAX_SANITIZE_INPUT_CHARS = 8192
const SAFE_ERROR_TYPE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/
const SAFE_ERROR_PARAM_RE = /^[A-Za-z0-9_.\-[\]]{1,128}$/
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/
const SAFE_HEADER_VALUE_RE = /^[\x20-\x7e]{1,256}$/

const PLACEHOLDERS = Object.freeze({
  credential: '[REDACTED_CREDENTIAL]',
  base64: '[REDACTED_BASE64]',
  encrypted: '[REDACTED_ENCRYPTED_CONTENT]',
  signature: '[REDACTED_SIGNATURE]',
  redactedData: '[REDACTED_PROTECTED_DATA]',
  protected: '[REDACTED_PROTECTED_VALUE]',
})

/**
 * Every retained response header has a dedicated scalar constructor field.
 * Raw header objects never cross the OpenAI Responses error boundary.
 */
const SAFE_HEADER_FIELDS = Object.freeze([
  ['contentType', 'content-type'],
  ['requestIdHeader', 'request-id'],
  ['xRequestIdHeader', 'x-request-id'],
  ['oneApiRequestIdHeader', 'x-oneapi-request-id'],
  ['shouldRetry', 'x-should-retry'],
  ['retryAfter', 'retry-after'],
  ['retryAfterMs', 'retry-after-ms'],
  ['rateLimitRequestsLimit', 'x-ratelimit-limit-requests'],
  ['rateLimitRequestsRemaining', 'x-ratelimit-remaining-requests'],
  ['rateLimitRequestsReset', 'x-ratelimit-reset-requests'],
  ['rateLimitTokensLimit', 'x-ratelimit-limit-tokens'],
  ['rateLimitTokensRemaining', 'x-ratelimit-remaining-tokens'],
  ['rateLimitTokensReset', 'x-ratelimit-reset-tokens'],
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
 * error field, log line, stack message, or telemetry attribute.
 */
export function sanitizeOpenAIResponsesErrorText(
  value,
  maxChars = MAX_ERROR_MESSAGE_CHARS,
) {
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
      /(["']?(?:encrypted[_-]?content|encrypted[_-]?reasoning)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      (_, prefix) => `${prefix}${PLACEHOLDERS.encrypted}`,
    )
    .replace(
      /(["']?signature["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      (_, prefix) => `${prefix}${PLACEHOLDERS.signature}`,
    )
    .replace(
      /(["']?(?:redacted[_-]?(?:thinking[_-]?)?data|redacted[_-]?thinking|data)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      (_, prefix) => `${prefix}${PLACEHOLDERS.redactedData}`,
    )
    .replace(/\bsk-(?:ant|proj|svcacct)?-?[A-Za-z0-9._-]{8,}\b/gi, PLACEHOLDERS.credential)
    .replace(/\bgAAAA[A-Za-z0-9+/_=-]{16,}\b/g, PLACEHOLDERS.encrypted)
    .replace(/\b[A-Za-z0-9+/_=-]{80,}\b/g, PLACEHOLDERS.base64)
    .replace(
      /\b[A-Za-z0-9._-]*(?:secret|credential|signature|encrypted[_-]?content|redacted(?:[_-]?thinking)?(?:[_-]?data)?|api[_-]?key|bearer|base64)[A-Za-z0-9._-]*\b/gi,
      token => token.startsWith('REDACTED_') ? token : PLACEHOLDERS.protected,
    )

  safe = safe.replace(/\s+/g, ' ').trim()
  return bounded(safe, maxChars)
}

export function sanitizeOpenAIResponsesErrorType(value) {
  return typeof value === 'string' && SAFE_ERROR_TYPE_RE.test(value)
    ? value
    : 'unknown_error'
}

export function sanitizeOpenAIResponsesErrorCode(value) {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return typeof value === 'string' && SAFE_ERROR_CODE_RE.test(value)
    ? value
    : undefined
}

export function sanitizeOpenAIResponsesErrorParam(value) {
  return typeof value === 'string' && SAFE_ERROR_PARAM_RE.test(value)
    ? value
    : undefined
}

function sanitizeRequestId(value) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || /^sk-/i.test(value)
  ) return undefined
  const boundedValue = bounded(value, MAX_REQUEST_ID_CHARS)
  if (!SAFE_REQUEST_ID_RE.test(boundedValue)) return undefined
  const scrubbed = sanitizeOpenAIResponsesErrorText(boundedValue, MAX_REQUEST_ID_CHARS)
  return scrubbed === boundedValue ? boundedValue : undefined
}

function sanitizeHeaderValue(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const boundedValue = bounded(value, MAX_HEADER_VALUE_CHARS)
  if (!SAFE_HEADER_VALUE_RE.test(boundedValue)) return undefined
  const scrubbed = sanitizeOpenAIResponsesErrorText(boundedValue, MAX_HEADER_VALUE_CHARS)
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
export function extractOpenAIResponsesErrorHeaderFields(headers) {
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
export function openAIResponsesRequestIdFromHeaders(headers) {
  return requestIdFromScalarFields(extractOpenAIResponsesErrorHeaderFields(headers))
}

function safeProviderMessage(value, fallback) {
  if (typeof value !== 'string') return fallback
  const safe = sanitizeOpenAIResponsesErrorText(value, MAX_ERROR_MESSAGE_CHARS)
  return safe.length > 0 ? safe : fallback
}

function safeBody({ type, code, param, message, requestId }) {
  const body = JSON.stringify({
    error: {
      type,
      message,
      ...(code !== undefined ? { code } : {}),
      ...(param !== undefined ? { param } : {}),
    },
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
  const type = sanitizeOpenAIResponsesErrorType(error?.type)
  const code = sanitizeOpenAIResponsesErrorCode(error?.code)
  const param = sanitizeOpenAIResponsesErrorParam(error?.param)
  const requestId = headerRequestId
    ?? sanitizeRequestId(parsed?.request_id)
    ?? sanitizeRequestId(error?.request_id)
  const fallback = parsed === null
    ? 'OpenAI Responses API returned a non-JSON error response'
    : 'OpenAI Responses API request failed'
  const message = error === null
    ? safeProviderMessage(
        parsed === null
          ? text
          : (typeof parsed?.message === 'string' ? parsed.message : undefined),
        fallback,
      )
    : safeProviderMessage(error.message, fallback)

  return {
    type,
    code,
    param,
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
 * OpenAI Responses API error with a scalar-only constructor contract. Unknown
 * fields, raw responses, raw headers, requests, options, and credentials are
 * ignored.
 */
export class OpenAIResponsesApiError extends LlmApiError {
  constructor(fields = {}) {
    const source = isPlainObject(fields) ? fields : {}
    const status = Number.isSafeInteger(source.status) && source.status >= 100 && source.status <= 599
      ? source.status
      : 500
    const type = sanitizeOpenAIResponsesErrorType(source.type)
    const code = sanitizeOpenAIResponsesErrorCode(source.code)
    const param = sanitizeOpenAIResponsesErrorParam(source.param)
    const requestId = sanitizeRequestId(source.requestId)
    const message = safeProviderMessage(
      source.message,
      'OpenAI Responses API request failed',
    )
    const body = safeBody({ type, code, param, message, requestId })
    const headers = headersFromScalarFields(source)

    super(status, body, headers)
    this.type = type
    if (code !== undefined) this.code = code
    if (param !== undefined) this.param = param
    if (requestId !== undefined) this.requestId = requestId
    this.protocol = PROTOCOL
  }
}

/** Parse and sanitize one non-2xx OpenAI Responses HTTP response. */
export async function parseOpenAIResponsesHttpErrorResponse(response) {
  const headerFields = extractOpenAIResponsesErrorHeaderFields(response?.headers)
  const rawBody = await response?.text?.().catch(() => '') ?? ''
  const parsed = parsedHttpPayload(rawBody, requestIdFromScalarFields(headerFields))
  return new OpenAIResponsesApiError({
    status: response?.status,
    message: parsed.message,
    type: parsed.type,
    code: parsed.code,
    param: parsed.param,
    requestId: parsed.requestId,
    ...headerFields,
  })
}

/** Build the same safe error shape for an OpenAI Responses SSE error event. */
export function createOpenAIResponsesStreamApiError(data, fields = {}) {
  const source = isPlainObject(data) ? data : {}
  const hasNestedError = isPlainObject(source.error)
  const providerError = hasNestedError ? source.error : source
  const headerFields = copySafeHeaderFields(fields)
  const rawType = hasNestedError
    ? providerError?.type
    : (providerError?.type && providerError.type !== 'error'
        ? providerError.type
        : 'api_error')
  const type = sanitizeOpenAIResponsesErrorType(rawType)
  const code = sanitizeOpenAIResponsesErrorCode(providerError?.code)
  const param = sanitizeOpenAIResponsesErrorParam(providerError?.param)
  const requestId = sanitizeRequestId(fields?.requestId)
    ?? requestIdFromScalarFields(headerFields)
    ?? sanitizeRequestId(source.request_id)
  const message = safeProviderMessage(
    providerError?.message,
    'OpenAI Responses stream reported an API error',
  )

  return new OpenAIResponsesApiError({
    status: 200,
    message,
    type,
    code,
    param,
    requestId,
    ...headerFields,
  })
}
