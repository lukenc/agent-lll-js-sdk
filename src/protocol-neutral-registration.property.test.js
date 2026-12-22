import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

import { defineTool } from './tool.js'
import { registerProvider, resolveProviderUrl } from './providers.js'
import { syncChat } from './llm-client.js'
import {
  ANTHROPIC_MESSAGES_PROTOCOL,
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  normalizeProtocol,
} from './protocols/index.js'
import {
  GOLDEN_API_KEY,
  GOLDEN_HEADERS,
  OPENAI_SYNC_GOLDENS,
} from './__fixtures__/openai-chat-golden.js'

const PROPERTY_SEED = 2001140707
const PROPERTY_RUNS = 100
const ORIGINAL_FETCH = globalThis.fetch

const SAFE_CHARS = [...'abcdefghijklmnopqrstuvwxyz0123456789_']
const safeTokenArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARS), { minLength: 1, maxLength: 20 })
  .map(chars => chars.join(''))

const schemaPropertyArbitrary = fc.record({
  type: fc.constantFrom('string', 'number', 'integer', 'boolean'),
  description: fc.string({ maxLength: 40 }),
})

const parametersArbitrary = fc
  .dictionary(safeTokenArbitrary, schemaPropertyArbitrary, { maxKeys: 5 })
  .map(properties => ({
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  }))

const toolDefinitionArbitrary = fc.record({
  name: safeTokenArbitrary.map(value => `property20_tool_${value}`),
  description: fc.string({ minLength: 1, maxLength: 80 }),
  parameters: parametersArbitrary,
})

const providerRegistrationArbitrary = fc.record({
  name: safeTokenArbitrary.map(value => `property20-provider-${value}`),
  host: safeTokenArbitrary,
  path: safeTokenArbitrary,
}).map(({ name, host, path }) => ({
  name,
  url: `https://${host}.property20.test/v1/${path}`,
}))

function clone(value) {
  return structuredClone(value)
}

// Feature: anthropic-messages-protocol, Property 20: Tool_Def and provider registration remain protocol-neutral
// **Validates: Requirements 1.6, 1.7, 14.4, 14.7**
test('Property 20: Tool_Def and provider registration remain protocol-neutral', async (t) => {
  t.after(() => {
    globalThis.fetch = ORIGINAL_FETCH
  })

  await fc.assert(
    fc.asyncProperty(
      toolDefinitionArbitrary,
      providerRegistrationArbitrary,
      async (generatedTool, registration) => {
        const execute = async params => params
        const tool = defineTool({ ...generatedTool, execute })

        assert.deepStrictEqual(Object.keys(tool), [
          'name',
          'description',
          'parameters',
          'execute',
        ])
        assert.deepStrictEqual(tool, { ...generatedTool, execute })
        assert.strictEqual(tool.parameters, generatedTool.parameters)
        assert.strictEqual(tool.execute, execute)
        assert.equal('protocol' in tool, false)
        assert.equal('input_schema' in tool, false)

        const protocolBeforeRegistration = normalizeProtocol()
        const openAiUrlBeforeRegistration = resolveProviderUrl('openai')
        const anthropicUrlBeforeRegistration = resolveProviderUrl('anthropic')

        registerProvider(registration.name, { url: registration.url })

        assert.equal(resolveProviderUrl(registration.name), registration.url)
        assert.equal(resolveProviderUrl(registration.name.toUpperCase()), registration.url)
        assert.equal(resolveProviderUrl('openai'), openAiUrlBeforeRegistration)
        assert.equal(resolveProviderUrl('anthropic'), anthropicUrlBeforeRegistration)
        assert.equal(normalizeProtocol(), protocolBeforeRegistration)
        assert.equal(normalizeProtocol(), OPENAI_CHAT_COMPLETIONS_PROTOCOL)
        assert.equal(
          normalizeProtocol(ANTHROPIC_MESSAGES_PROTOCOL),
          ANTHROPIC_MESSAGES_PROTOCOL,
        )
        assert.throws(() => normalizeProtocol(registration.name), TypeError)

        const fixture = OPENAI_SYNC_GOLDENS.tools
        const inputBody = clone(fixture.inputBody)
        const inputSnapshot = clone(inputBody)
        const requests = []
        globalThis.fetch = async (url, init) => {
          requests.push({
            url,
            method: init.method,
            headers: { ...init.headers },
            body: init.body,
          })
          return new Response(JSON.stringify(fixture.providerResponse), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }

        const response = await syncChat({
          url: resolveProviderUrl(registration.name),
          apiKey: GOLDEN_API_KEY,
          body: inputBody,
        })

        assert.deepStrictEqual(inputBody, inputSnapshot)
        assert.deepStrictEqual(response, fixture.providerResponse)
        assert.deepStrictEqual(requests, [{
          url: registration.url,
          method: 'POST',
          headers: GOLDEN_HEADERS,
          body: fixture.expectedRequestBytes,
        }])

        const outboundBody = JSON.parse(requests[0].body)
        assert.equal('protocol' in outboundBody, false)
        assert.equal('protocolOptions' in outboundBody, false)
        assert.equal('input_schema' in outboundBody.tools[0], false)
        assert.equal('anthropic_version' in outboundBody, false)
      },
    ),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
