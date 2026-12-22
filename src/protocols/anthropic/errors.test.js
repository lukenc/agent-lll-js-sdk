import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { LlmApiError } from '../openai-chat-completions.js'
import {
  anthropicRequestIdFromHeaders,
  AnthropicApiError,
  createAnthropicStreamApiError,
  parseAnthropicHttpErrorResponse,
} from './errors.js'

// Validates: Requirements 10.1-10.4, 10.11, 10.12, 13.7, 15.3

const SECRET = 'task-11-2-secret-signature-redacted-data'
const API_KEY = 'sk-ant-task-11-2-api-key-secret'
const BEARER = 'eyJhbGciOiJIUzI1NiJ9.random-provider-token-value'
const BASE64 = 'A'.repeat(240)

function assertSafe(error) {
  const exposed = [
    error.message,
    error.body,
    JSON.stringify(error),
    error.stack,
  ].join('\n')
  for (const protectedValue of [SECRET, API_KEY, BEARER, BASE64]) {
    assert.equal(exposed.includes(protectedValue), false, protectedValue)
  }
}

describe('Anthropic request ID headers', () => {
  it('accepts safe gateway request IDs with standard-header precedence', () => {
    assert.equal(
      anthropicRequestIdFromHeaders(new Headers({
        'x-oneapi-request-id': 'req_gateway_only',
      })),
      'req_gateway_only',
    )
    assert.equal(
      anthropicRequestIdFromHeaders(new Headers({
        'x-request-id': 'req_x_request',
        'x-oneapi-request-id': 'req_gateway',
      })),
      'req_x_request',
    )
    assert.equal(
      anthropicRequestIdFromHeaders(new Headers({
        'request-id': 'req_standard',
        'x-request-id': 'req_x_request',
        'x-oneapi-request-id': 'req_gateway',
      })),
      'req_standard',
    )
    assert.equal(
      anthropicRequestIdFromHeaders(new Headers({
        'x-oneapi-request-id': API_KEY,
      })),
      undefined,
    )
  })
})

describe('Anthropic sanitized HTTP errors', () => {
  it('preserves only bounded JSON diagnostics and allow-listed response headers', async () => {
    const response = new Response(JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message:
          `Invalid request; Authorization: Bearer ${BEARER}; ` +
          `x-api-key=${API_KEY}; data:image/png;base64,${BASE64}; ` +
          `signature=${SECRET}; redacted_data=${SECRET}`,
        signature: SECRET,
        data: SECRET,
        nested: { raw_request: SECRET },
      },
      request_id: 'req_body_fallback',
      raw_request: { api_key: API_KEY, content: SECRET },
    }), {
      status: 400,
      headers: {
        'content-type': 'application/json',
        'request-id': 'req_header_safe',
        'x-should-retry': 'false',
        'retry-after': '3',
        'anthropic-ratelimit-requests-limit': '50',
        'authorization': `Bearer ${API_KEY}`,
        'x-api-key': API_KEY,
        'set-cookie': `session=${SECRET}`,
        'x-private-diagnostic': SECRET,
      },
    })

    const error = await parseAnthropicHttpErrorResponse(response)

    assert.ok(error instanceof AnthropicApiError)
    assert.ok(error instanceof LlmApiError)
    assert.equal(error.status, 400)
    assert.equal(error.type, 'invalid_request_error')
    assert.equal(error.requestId, 'req_header_safe')
    assert.equal(error.protocol, 'anthropic-messages')
    assert.deepEqual(error.headers, {
      'content-type': 'application/json',
      'request-id': 'req_header_safe',
      'x-should-retry': 'false',
      'retry-after': '3',
      'anthropic-ratelimit-requests-limit': '50',
    })

    const body = JSON.parse(error.body)
    assert.deepEqual(Object.keys(body), ['type', 'error', 'request_id'])
    assert.deepEqual(Object.keys(body.error), ['type', 'message'])
    assert.equal(body.error.type, 'invalid_request_error')
    assert.match(body.error.message, /^Invalid request/)
    assert.ok(error.body.length <= 2048)
    assertSafe(error)
  })

  it('turns non-JSON and oversized bodies into a short sanitized safe body', async () => {
    const raw = [
      'upstream gateway failed',
      `Authorization: Bearer ${API_KEY}`,
      `signature=${SECRET}`,
      `data:image/jpeg;base64,${BASE64}`,
      'x'.repeat(20_000),
    ].join('\n')
    const response = new Response(raw, {
      status: 422,
      headers: {
        'content-type': 'text/html',
        'request-id': 'req_non_json',
        'x-secret-header': SECRET,
      },
    })

    const error = await parseAnthropicHttpErrorResponse(response)
    const body = JSON.parse(error.body)

    assert.equal(error.status, 422)
    assert.equal(error.type, 'unknown_error')
    assert.equal(error.requestId, 'req_non_json')
    assert.deepEqual(error.headers, {
      'content-type': 'text/html',
      'request-id': 'req_non_json',
    })
    assert.match(body.error.message, /^upstream gateway failed/)
    assert.ok(body.error.message.length <= 512)
    assert.ok(error.body.length <= 2048)
    assertSafe(error)
  })
})

describe('Anthropic safe error construction', () => {
  it('ignores raw response/request/options/header objects and non-scalar known fields', () => {
    const error = new AnthropicApiError({
      status: 401,
      message: `authentication failed ${SECRET}`,
      type: 'authentication_error',
      requestId: 'req_constructor',
      contentType: 'application/json',
      response: { body: SECRET },
      request: { apiKey: API_KEY, content: SECRET },
      options: { apiKey: API_KEY },
      headers: { authorization: `Bearer ${API_KEY}` },
      apiKey: API_KEY,
      shouldRetry: { unsafe: SECRET },
    })

    assert.equal(error.status, 401)
    assert.equal(error.type, 'authentication_error')
    assert.equal(error.requestId, 'req_constructor')
    assert.equal(error.protocol, 'anthropic-messages')
    assert.deepEqual(error.headers, { 'content-type': 'application/json' })
    assert.deepEqual(
      Object.keys(error).sort(),
      ['body', 'headers', 'protocol', 'requestId', 'status', 'type'].sort(),
    )
    assertSafe(error)
  })

  it('uses the same safe shape for named-SSE error events', () => {
    const error = createAnthropicStreamApiError({
      type: 'error',
      error: {
        type: 'overloaded_error',
        message: `temporary failure ${SECRET} Bearer ${API_KEY}`,
        signature: SECRET,
        data: SECRET,
      },
    }, {
      requestId: 'req_stream_safe',
      contentType: 'text/event-stream',
      shouldRetry: 'true',
      authorization: `Bearer ${API_KEY}`,
    })

    assert.ok(error instanceof LlmApiError)
    assert.equal(error.status, 200)
    assert.equal(error.type, 'overloaded_error')
    assert.equal(error.requestId, 'req_stream_safe')
    assert.equal(error.protocol, 'anthropic-messages')
    assert.deepEqual(error.headers, {
      'content-type': 'text/event-stream',
      'x-should-retry': 'true',
    })
    assertSafe(error)
  })
})
