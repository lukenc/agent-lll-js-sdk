import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import test from 'node:test'
import fc from 'fast-check'

import {
  createLocalToolCallInput,
  createLocalToolResultInput,
  createMessageInput,
  createModelRequest,
  createProviderReplayInput,
} from '../../model-io/model-request.js'
import { createProviderState } from '../../model-io/provider-state.js'
import {
  invokeModel,
  iterateModel,
  LlmApiError,
} from '../../llm-client.js'
import { LlmProtocolAdaptationError } from '../errors.js'
import {
  AnthropicApiError,
  parseAnthropicHttpErrorResponse,
} from './errors.js'
import {
  encodeAnthropicEntries,
  encodeAnthropicRequest,
} from './request.js'

const PROPERTY_SEED = 806130703
const PROPERTY_RUNS = 100
const PROTOCOL = 'anthropic-messages'
const ORIGINAL_FETCH = globalThis.fetch
const SAFE_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789']

const suffixArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 8, maxLength: 16 })
  .map(characters => characters.join(''))

function protectedValues(suffix) {
  const values = {
    apiKey: `sk-ant-property8-secret-api-key-${suffix}`,
    bearer: `property8-secret-bearer-${suffix}`,
    header: `property8-secret-header-${suffix}`,
    urlQuery: `property8-secret-url-query-${suffix}`,
    imageBase64: Buffer.from(`property8-secret-base64-image-${suffix}`).toString('base64'),
    toolArguments: `property8-secret-tool-arguments-${suffix}`,
    toolResults: `property8-secret-tool-results-${suffix}`,
    thinkingSignature: `property8-secret-thinking-signature-${suffix}`,
    redactedData: `property8-secret-redacted-data-${suffix}`,
    providerBlock: `property8-secret-provider-block-${suffix}`,
    providerState: `property8-secret-provider-state-${suffix}`,
    rawOptions: `property8-secret-raw-options-${suffix}`,
    requestBody: `property8-secret-request-body-${suffix}`,
    httpJson: `property8-secret-http-json-${suffix}`,
    httpText: `property8-secret-http-text-${suffix}`,
    httpHeader: `property8-secret-http-header-${suffix}`,
    streamEvent: `property8-secret-stream-event-${suffix}`,
  }
  assert.equal(new Set(Object.values(values)).size, Object.keys(values).length)
  return values
}

function target(secrets) {
  return {
    protocol: PROTOCOL,
    protocolOptions: {
      version: '2026-10-21',
      rawOptions: {
        diagnostic: secrets.rawOptions,
        requestBody: secrets.requestBody,
      },
    },
  }
}

function providerState(secrets) {
  return createProviderState({
    protocol: PROTOCOL,
    replay: {
      stateSecret: secrets.providerState,
      blocks: [
        {
          type: 'thinking',
          thinking: '',
          signature: secrets.thinkingSignature,
          private_extension: secrets.providerBlock,
        },
        {
          type: 'redacted_thinking',
          data: secrets.redactedData,
        },
        {
          type: 'future_private_block',
          payload: secrets.providerBlock,
        },
      ],
    },
  })
}

function sensitiveInput(secrets, { includeReplay = false, includeInvalidImage = false } = {}) {
  const input = [
    createMessageInput({
      role: 'user',
      content: [
        { kind: 'text', text: secrets.requestBody },
        {
          kind: 'image',
          url: `data:image/png;base64,${secrets.imageBase64}`,
        },
      ],
    }),
    createLocalToolCallInput({
      id: 'call_property8',
      name: 'property8_tool',
      arguments: {
        protectedArgument: secrets.toolArguments,
        requestBody: secrets.requestBody,
      },
    }),
    createLocalToolResultInput({
      callId: 'call_property8',
      name: 'property8_tool',
      content: secrets.toolResults,
      isError: true,
    }),
  ]

  if (includeReplay) input.push(createProviderReplayInput(providerState(secrets)))
  if (includeInvalidImage) {
    input.push(createMessageInput({
      role: 'user',
      content: [{
        kind: 'image',
        url: `ftp://invalid.invalid/image.png?token=${secrets.urlQuery}`,
      }],
    }))
  }
  return input
}

function modelRequest(secrets, options = {}) {
  return createModelRequest({
    model: 'claude-property-8',
    instructions: [],
    input: sensitiveInput(secrets, options),
    tools: [],
    generation: {},
    target: target(secrets),
  })
}

function endpoint(secrets) {
  return {
    url: `https://gateway.invalid/v1/messages?credential=${secrets.urlQuery}`,
    apiKey: secrets.apiKey,
  }
}

function diagnosticText(secrets, extra) {
  return [
    'unsafe provider diagnostic',
    `x-api-key=${secrets.apiKey}`,
    `Authorization: Bearer ${secrets.bearer}`,
    `header=${secrets.header}`,
    `url=https://gateway.invalid/?credential=${secrets.urlQuery}`,
    `data:image/png;base64,${secrets.imageBase64}`,
    `tool_arguments=${secrets.toolArguments}`,
    `tool_results=${secrets.toolResults}`,
    `signature=${secrets.thinkingSignature}`,
    `redacted_data=${secrets.redactedData}`,
    `provider_block=${secrets.providerBlock}`,
    `provider_state=${secrets.providerState}`,
    `raw_options=${secrets.rawOptions}`,
    `request_body=${secrets.requestBody}`,
    extra,
  ].join('; ')
}

function captureSync(operation) {
  try {
    operation()
  } catch (error) {
    return error
  }
  assert.fail('expected operation to throw')
}

async function captureAsync(operation) {
  try {
    await operation()
  } catch (error) {
    return error
  }
  assert.fail('expected operation to reject')
}

async function captureStream(options) {
  return captureAsync(async () => {
    for await (const _event of iterateModel(options)) {
      // An error-only stream must not yield a result or public diagnostic.
    }
  })
}

function errorDiagnostics(error) {
  return {
    name: error?.name,
    message: error?.message,
    string: String(error),
    stack: error?.stack,
    enumerable: error && typeof error === 'object'
      ? Object.fromEntries(Object.entries(error))
      : error,
    json: JSON.stringify(error),
  }
}

function logArgument(value) {
  return value instanceof Error ? errorDiagnostics(value) : value
}

function assertNoProtectedValue(value, secrets, label) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  for (const [location, sentinel] of Object.entries(secrets)) {
    assert.equal(
      serialized.includes(sentinel),
      false,
      `${label} exposed the ${location} sentinel`,
    )
  }
}

function assertSafeError(error, secrets, label) {
  assertNoProtectedValue(errorDiagnostics(error), secrets, label)
}

function telemetryCapture(events) {
  return {
    ctx: {
      operationName: 'property8.unsafe-diagnostics',
      traceId: '8'.repeat(32),
      parentSpanId: null,
      bus: {
        emit(type, payload) {
          events.push({ type, payload })
        },
      },
    },
  }
}

function jsonHttpErrorResponse(secrets, requestId) {
  return new Response(JSON.stringify({
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: diagnosticText(secrets, `http_json=${secrets.httpJson}`),
      signature: secrets.thinkingSignature,
      data: secrets.redactedData,
      provider_block: secrets.providerBlock,
    },
    request_id: `body_${requestId}`,
    raw_options: { secret: secrets.rawOptions },
    raw_request: {
      body: secrets.requestBody,
      tool_arguments: secrets.toolArguments,
      tool_results: secrets.toolResults,
    },
  }), {
    status: 400,
    headers: {
      'content-type': 'application/json',
      'request-id': requestId,
      'x-should-retry': 'false',
      'retry-after': secrets.httpHeader,
      'anthropic-ratelimit-requests-limit': secrets.header,
      'authorization': `Bearer ${secrets.bearer}`,
      'x-api-key': secrets.apiKey,
      'x-private-diagnostic': secrets.httpJson,
    },
  })
}

function textHttpErrorResponse(secrets, requestId) {
  return new Response(
    diagnosticText(
      secrets,
      `http_text=${secrets.httpText}; http_header=${secrets.httpHeader}`,
    ),
    {
      status: 422,
      headers: {
        'content-type': 'text/plain',
        'request-id': requestId,
        'x-should-retry': 'false',
        'retry-after': secrets.httpHeader,
        'authorization': `Bearer ${secrets.bearer}`,
        'x-secret-header': secrets.header,
      },
    },
  )
}

function streamErrorResponse(secrets, requestId) {
  const event = {
    type: 'error',
    error: {
      type: 'overloaded_error',
      message: diagnosticText(secrets, `stream_event=${secrets.streamEvent}`),
      signature: secrets.thinkingSignature,
      data: secrets.redactedData,
      provider_state: secrets.providerState,
      provider_block: secrets.providerBlock,
    },
    raw_options: { secret: secrets.rawOptions },
    raw_request_body: secrets.requestBody,
  }
  const source = `event: error\ndata: ${JSON.stringify(event)}\n\n`
  return new Response(source, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'request-id': requestId,
      'x-should-retry': 'false',
      'retry-after': secrets.httpHeader,
      'authorization': `Bearer ${secrets.bearer}`,
      'x-api-key': secrets.apiKey,
    },
  })
}

function assertSensitiveRequestWasDispatched(call, secrets) {
  assert.equal(call.url.includes(secrets.urlQuery), true)
  assert.equal(call.init.headers['x-api-key'], secrets.apiKey)
  assert.equal(call.init.body.includes(secrets.imageBase64), true)
  assert.equal(call.init.body.includes(secrets.toolArguments), true)
  assert.equal(call.init.body.includes(secrets.toolResults), true)
  assert.equal(call.init.body.includes(secrets.requestBody), true)
}

// Feature: anthropic-messages-protocol, Property 8: Unsafe adaptation diagnostics never reveal protected content
// **Validates: Requirements 3.9, 10.4, 10.11, 10.12, 13.7, 15.3**
test(`Property 8: Unsafe adaptation diagnostics never reveal protected content (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, async () => {
  await fc.assert(
    fc.asyncProperty(suffixArbitrary, async suffix => {
      const secrets = protectedValues(suffix)
      const requestId = `req_property8_${suffix}`
      const telemetryEvents = []
      const logs = []
      const originalWarn = console.warn
      const originalError = console.error

      console.warn = (...args) => logs.push({
        level: 'warn',
        arguments: args.map(logArgument),
      })
      console.error = (...args) => logs.push({
        level: 'error',
        arguments: args.map(logArgument),
      })

      try {
        const constructionError = captureSync(() => createModelRequest({
          model: 'claude-property-8',
          instructions: [],
          input: [],
          tools: [],
          generation: {},
          rawOptions: {
            secret: secrets.rawOptions,
            apiKey: secrets.apiKey,
            requestBody: secrets.requestBody,
          },
        }))
        assert.equal(constructionError instanceof TypeError, true)
        assert.match(constructionError.message, /unsupported field/)
        assertSafeError(constructionError, secrets, 'ModelRequest construction failure')

        const scalarConstructionError = new LlmProtocolAdaptationError(
          'Anthropic adaptation construction failed safely.',
          {
            protocol: PROTOCOL,
            code: 'unsafe_diagnostic',
            contentType: 'request',
            apiKey: secrets.apiKey,
            options: { secret: secrets.rawOptions },
            request: { body: secrets.requestBody },
            headers: { authorization: `Bearer ${secrets.bearer}` },
          },
        )
        assert.equal(scalarConstructionError.protocol, PROTOCOL)
        assert.equal(scalarConstructionError.code, 'unsafe_diagnostic')
        assert.equal(scalarConstructionError.contentType, 'request')
        assert.deepEqual(
          Object.keys(scalarConstructionError).sort(),
          ['code', 'contentType', 'name', 'protocol'].sort(),
        )
        assertSafeError(
          scalarConstructionError,
          secrets,
          'scalar-only adaptation error construction',
        )

        const apiConstructionError = new AnthropicApiError({
          status: 401,
          type: 'authentication_error',
          requestId,
          message: diagnosticText(secrets, `http_json=${secrets.httpJson}`),
          contentType: 'application/json',
          apiKey: secrets.apiKey,
          options: { secret: secrets.rawOptions },
          request: {
            body: secrets.requestBody,
            toolArguments: secrets.toolArguments,
            toolResults: secrets.toolResults,
          },
          wireBody: { image: secrets.imageBase64 },
          headers: {
            authorization: `Bearer ${secrets.bearer}`,
            private: secrets.header,
          },
        })
        assert.ok(apiConstructionError instanceof LlmApiError)
        assert.equal(apiConstructionError.status, 401)
        assert.equal(apiConstructionError.type, 'authentication_error')
        assert.equal(apiConstructionError.requestId, requestId)
        assert.equal(apiConstructionError.protocol, PROTOCOL)
        assert.deepEqual(
          Object.keys(apiConstructionError).sort(),
          ['body', 'headers', 'protocol', 'requestId', 'status', 'type'].sort(),
        )
        assertSafeError(apiConstructionError, secrets, 'Anthropic API error construction')

        let projectedState
        const unsafeRequest = modelRequest(secrets, {
          includeReplay: true,
          includeInvalidImage: true,
        })
        const adaptationError = captureSync(() => encodeAnthropicRequest({
          apiKey: secrets.apiKey,
          request: unsafeRequest,
          target: unsafeRequest.target,
          runtime: 'node',
          projectProviderReplay({ providerState: state }) {
            projectedState = state
            return state.replay.blocks
          },
        }))
        assert.equal(projectedState.replay.stateSecret, secrets.providerState)
        assert.equal(
          projectedState.replay.blocks[0].signature,
          secrets.thinkingSignature,
        )
        assert.equal(projectedState.replay.blocks[1].data, secrets.redactedData)
        assert.equal(adaptationError instanceof LlmProtocolAdaptationError, true)
        assert.equal(adaptationError.protocol, PROTOCOL)
        assert.equal(adaptationError.code, 'unsupported_content')
        assert.equal(adaptationError.contentType, 'image-url')
        assertSafeError(adaptationError, secrets, 'request adaptation failure')

        const invalidArgumentsError = captureSync(() => encodeAnthropicEntries([{
          kind: 'local_tool_call',
          call: {
            id: 'call_property8_invalid',
            name: 'property8_tool',
            arguments: secrets.toolArguments,
          },
        }]))
        assert.equal(invalidArgumentsError instanceof LlmProtocolAdaptationError, true)
        assert.equal(invalidArgumentsError.protocol, PROTOCOL)
        assert.equal(invalidArgumentsError.code, 'invalid_tool_arguments')
        assert.equal(invalidArgumentsError.messageIndex, 0)
        assert.equal(invalidArgumentsError.toolCallId, 'call_property8_invalid')
        assertSafeError(invalidArgumentsError, secrets, 'invalid tool arguments adaptation')

        const replayProjectionError = captureSync(() => encodeAnthropicEntries([
          createProviderReplayInput(providerState(secrets)),
        ], {
          projectProviderReplay({ providerState: state }) {
            throw new Error(JSON.stringify(state))
          },
        }))
        assert.equal(replayProjectionError instanceof LlmProtocolAdaptationError, true)
        assert.equal(replayProjectionError.protocol, PROTOCOL)
        assert.equal(replayProjectionError.code, 'unsupported_content')
        assert.equal(replayProjectionError.contentType, 'provider-replay')
        assertSafeError(replayProjectionError, secrets, 'provider replay adaptation')

        const textError = await parseAnthropicHttpErrorResponse(
          textHttpErrorResponse(secrets, `${requestId}_text`),
        )
        assert.ok(textError instanceof LlmApiError)
        assert.equal(textError.status, 422)
        assert.equal(textError.type, 'unknown_error')
        assert.equal(textError.requestId, `${requestId}_text`)
        assert.equal(textError.protocol, PROTOCOL)
        assert.deepEqual(textError.headers, {
          'content-type': 'text/plain',
          'request-id': `${requestId}_text`,
          'x-should-retry': 'false',
        })
        assertSafeError(textError, secrets, 'non-JSON HTTP error')

        const transportRequest = modelRequest(secrets)
        assert.equal(
          transportRequest.target.protocolOptions.rawOptions.diagnostic,
          secrets.rawOptions,
        )
        const httpCalls = []
        globalThis.fetch = async (url, init) => {
          httpCalls.push({ url, init })
          return jsonHttpErrorResponse(secrets, `${requestId}_json`)
        }
        const httpError = await captureAsync(() => invokeModel({
          endpoint: endpoint(secrets),
          target: transportRequest.target,
          request: transportRequest,
          runtime: 'node',
          telemetry: telemetryCapture(telemetryEvents),
        }))
        assert.equal(httpCalls.length, 1)
        assertSensitiveRequestWasDispatched(httpCalls[0], secrets)
        assert.ok(httpError instanceof LlmApiError)
        assert.equal(httpError.status, 400)
        assert.equal(httpError.type, 'invalid_request_error')
        assert.equal(httpError.requestId, `${requestId}_json`)
        assert.equal(httpError.protocol, PROTOCOL)
        assert.deepEqual(httpError.headers, {
          'content-type': 'application/json',
          'request-id': `${requestId}_json`,
          'x-should-retry': 'false',
        })
        assertSafeError(httpError, secrets, 'JSON HTTP error')

        const streamCalls = []
        globalThis.fetch = async (url, init) => {
          streamCalls.push({ url, init })
          return streamErrorResponse(secrets, `${requestId}_stream`)
        }
        const streamError = await captureStream({
          endpoint: endpoint(secrets),
          target: transportRequest.target,
          request: transportRequest,
          runtime: 'node',
          telemetry: telemetryCapture(telemetryEvents),
        })
        assert.equal(streamCalls.length, 1)
        assertSensitiveRequestWasDispatched(streamCalls[0], secrets)
        assert.ok(streamError instanceof LlmApiError)
        assert.equal(streamError.status, 200)
        assert.equal(streamError.type, 'overloaded_error')
        assert.equal(streamError.requestId, `${requestId}_stream`)
        assert.equal(streamError.protocol, PROTOCOL)
        assert.deepEqual(streamError.headers, {
          'content-type': 'text/event-stream',
          'request-id': `${requestId}_stream`,
          'x-should-retry': 'false',
        })
        assertSafeError(streamError, secrets, 'named-SSE stream error')

        assert.equal(telemetryEvents.length, 2)
        for (const event of telemetryEvents) {
          assert.equal(event.type, 'llm.call')
          assert.equal(event.payload.ok, false)
          assert.equal(event.payload['gen_ai.system'], 'anthropic')
          assert.equal(event.payload.error.type, 'api_error')
        }
        assert.equal(
          telemetryEvents[0].payload['gen_ai.response.request_id'],
          `${requestId}_json`,
        )
        assertNoProtectedValue(
          telemetryEvents,
          secrets,
          'telemetry-visible failure diagnostics',
        )
        assertNoProtectedValue(logs, secrets, 'console-visible failure diagnostics')
      } finally {
        globalThis.fetch = ORIGINAL_FETCH
        console.warn = originalWarn
        console.error = originalError
      }
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
