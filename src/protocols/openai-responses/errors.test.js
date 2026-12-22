import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { LlmApiError } from '../openai-chat-completions.js'
import {
  OpenAIResponsesApiError,
  createOpenAIResponsesStreamApiError,
  extractOpenAIResponsesErrorHeaderFields,
  openAIResponsesRequestIdFromHeaders,
  parseOpenAIResponsesHttpErrorResponse,
  sanitizeOpenAIResponsesErrorText,
} from './errors.js'

function jsonResponse(body, { status = 400, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

describe('OpenAI Responses error codec', () => {
  it('scrubs credentials, data URLs, encrypted content, and long tokens', () => {
    const raw = [
      'Authorization: Bearer secret-token',
      'api_key=secret-api-key',
      'data:image/png;base64,AAAA////',
      'encrypted_content="gAAAAsecretencryptedvalue"',
      'sk-proj-1234567890abcdef',
      'sk-1234567890abcdefgh',
      'A'.repeat(100),
      'bad\u0000line',
    ].join(' ')

    const safe = sanitizeOpenAIResponsesErrorText(raw, 1000)

    for (const secret of [
      'secret-token',
      'secret-api-key',
      'AAAA////',
      'gAAAAsecretencryptedvalue',
      'sk-proj-1234567890abcdef',
      'A'.repeat(100),
    ]) {
      assert.equal(safe.includes(secret), false, secret)
    }
    assert.match(safe, /\[REDACTED_CREDENTIAL\]/)
    assert.match(safe, /\[REDACTED_BASE64\]/)
    assert.doesNotMatch(safe, /\u0000/)
    assert.ok(safe.length <= 1000)
  })

  it('retains only whitelisted scalar fields on the error class', () => {
    const error = new OpenAIResponsesApiError({
      status: 429,
      type: 'rate_limit_error',
      code: 'rate_limit_exceeded',
      param: 'input[0].content',
      message: 'slow down sk-proj-1234567890abcdef',
      requestId: 'req_abc-123',
      contentType: 'application/json',
      shouldRetry: 'false',
      apiKey: 'must-not-leak',
      rawHeaders: { authorization: 'secret' },
      cause: new Error('secret cause'),
    })

    assert.equal(error instanceof LlmApiError, true)
    assert.equal(error.status, 429)
    assert.equal(error.type, 'rate_limit_error')
    assert.equal(error.code, 'rate_limit_exceeded')
    assert.equal(error.param, 'input[0].content')
    assert.equal(error.requestId, 'req_abc-123')
    assert.equal(error.protocol, 'openai-responses')
    assert.equal(error.headers['x-should-retry'], 'false')
    assert.equal(error.message.includes('sk-proj-1234567890abcdef'), false)
    assert.equal(JSON.stringify(error.body).includes('must-not-leak'), false)
    assert.equal('apiKey' in error, false)
    assert.equal('rawHeaders' in error, false)
    assert.equal('cause' in error, false)
  })

  it('defaults unsafe scalar values without throwing', () => {
    const error = new OpenAIResponsesApiError({
      status: 99,
      type: { nested: 'bad' },
      code: ['bad'],
      param: 'not a param!',
      message: { secret: 'x' },
      requestId: 'sk-proj-1234567890abcdef',
    })
    assert.equal(error.status, 500)
    assert.equal(error.type, 'unknown_error')
    assert.equal('code' in error, false)
    assert.equal('param' in error, false)
    assert.equal('requestId' in error, false)
  })

  it('parses HTTP error bodies and picks the request id from safe headers', async () => {
    const response = jsonResponse({
      error: {
        message: 'Invalid max_output_tokens with key sk-proj-1234567890abcdef',
        type: 'invalid_request_error',
        param: 'max_output_tokens',
        code: 'integer_below_min_value',
      },
    }, {
      status: 400,
      headers: {
        'x-oneapi-request-id': 'oneapi-req-1',
        'x-request-id': 'x-req-2',
        'x-should-retry': 'false',
        'x-ratelimit-limit-requests': '100',
        'x-unlisted-header': 'must-not-be-kept',
      },
    })

    const error = await parseOpenAIResponsesHttpErrorResponse(response)

    assert.equal(error.status, 400)
    assert.equal(error.type, 'invalid_request_error')
    assert.equal(error.code, 'integer_below_min_value')
    assert.equal(error.param, 'max_output_tokens')
    assert.equal(error.requestId, 'x-req-2')
    assert.equal(error.headers['x-oneapi-request-id'], 'oneapi-req-1')
    assert.equal(error.headers['x-should-retry'], 'false')
    assert.equal(error.headers['x-ratelimit-limit-requests'], '100')
    assert.equal(error.headers['x-unlisted-header'], undefined)
    assert.match(error.message, /Invalid max_output_tokens/)
    assert.equal(error.message.includes('sk-proj-1234567890abcdef'), false)
  })

  it('handles non-JSON HTTP error bodies safely', async () => {
    const response = new Response('not json Bearer secret-token', {
      status: 502,
      headers: { 'content-type': 'text/plain' },
    })
    const error = await parseOpenAIResponsesHttpErrorResponse(response)
    assert.equal(error.status, 502)
    assert.equal(error.type, 'unknown_error')
    assert.match(error.message, /not json/)
    assert.equal(error.message.includes('secret-token'), false)
  })

  it('extracts request ids with request-id > x-request-id > x-oneapi-request-id precedence', () => {
    assert.equal(openAIResponsesRequestIdFromHeaders({
      'request-id': 'req-1',
      'x-request-id': 'req-2',
      'x-oneapi-request-id': 'req-3',
    }), 'req-1')
    assert.equal(openAIResponsesRequestIdFromHeaders({
      'x-request-id': 'req-2',
      'x-oneapi-request-id': 'req-3',
    }), 'req-2')
    assert.equal(openAIResponsesRequestIdFromHeaders({
      'x-oneapi-request-id': 'req-3',
    }), 'req-3')
    assert.equal(openAIResponsesRequestIdFromHeaders({
      'request-id': 'bad id with spaces',
    }), undefined)
    assert.deepEqual(extractOpenAIResponsesErrorHeaderFields(new Headers({
      'content-type': 'application/json',
      'x-oneapi-request-id': 'req-headers',
    })), {
      contentType: 'application/json',
      oneApiRequestIdHeader: 'req-headers',
    })
  })

  it('builds sanitized stream error events from both payload shapes', () => {
    const topLevel = createOpenAIResponsesStreamApiError({
      type: 'error',
      code: 'rate_limit_exceeded',
      message: 'quota exceeded for sk-1234567890abcdefgh',
      param: null,
      request_id: 'req-stream-1',
    }, {
      contentType: 'text/event-stream',
      oneApiRequestIdHeader: 'req-header-1',
    })
    assert.equal(topLevel.status, 200)
    assert.equal(topLevel.protocol, 'openai-responses')
    assert.equal(topLevel.type, 'api_error')
    assert.equal(topLevel.code, 'rate_limit_exceeded')
    assert.equal(topLevel.requestId, 'req-header-1')
    assert.equal(topLevel.message.includes('sk-1234567890abcdefgh'), false)

    const bodyRequestId = createOpenAIResponsesStreamApiError({
      type: 'error',
      code: 'rate_limit_exceeded',
      message: 'quota exceeded',
      request_id: 'req-stream-1',
    })
    assert.equal(bodyRequestId.requestId, 'req-stream-1')

    const nested = createOpenAIResponsesStreamApiError({
      type: 'error',
      error: {
        type: 'server_error',
        code: 'server_error',
        message: 'upstream failed',
      },
    }, { requestId: 'req-stream-2' })
    assert.equal(nested.type, 'server_error')
    assert.equal(nested.code, 'server_error')
    assert.equal(nested.requestId, 'req-stream-2')
  })
})
