import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

import {
  ANTHROPIC_MESSAGES_PROTOCOL,
  LLM_PROTOCOLS,
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  OPENAI_RESPONSES_PROTOCOL,
  normalizeProtocol,
} from './index.js'
import { registerProvider, resolveProviderUrl } from '../providers.js'

const PROPERTY_SEED = 35100101
const PROPERTY_RUNS = 200
const UNDECLARED_PROTOCOL = 'openai-responses-preview'
const DECLARED_PROTOCOLS = Object.freeze([
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  ANTHROPIC_MESSAGES_PROTOCOL,
  OPENAI_RESPONSES_PROTOCOL,
])

const urlArbitrary = fc.record({
  host: fc.constantFrom(
    'api.anthropic.com',
    'api.openai.com',
    'responses.openai.com',
    'gateway.example.test',
  ),
  path: fc.constantFrom(
    '/v1/messages',
    '/v1/chat/completions',
    '/v1/responses',
    '/redirect/final',
  ),
  queryId: fc.nat({ max: 1_000_000 }),
}).map(({ host, path, queryId }) => `https://${host}${path}?case=${queryId}`)

const environmentArbitrary = fc.record({
  providerId: fc.nat({ max: 1_000_000_000 }),
  registeredUrl: urlArbitrary,
  customUrl: fc.option(urlArbitrary, { nil: undefined }),
  model: fc.constantFrom(
    'gpt-4o-mini',
    'claude-sonnet-4-6',
    'openai-responses-looking-model',
    'custom-model',
  ),
  redirects: fc.array(urlArbitrary, { minLength: 1, maxLength: 4 }),
  registrationProtocolHint: fc.constantFrom(
    OPENAI_CHAT_COMPLETIONS_PROTOCOL,
    ANTHROPIC_MESSAGES_PROTOCOL,
    OPENAI_RESPONSES_PROTOCOL,
  ),
  selectedProtocol: fc.constantFrom(
    undefined,
    null,
    OPENAI_CHAT_COMPLETIONS_PROTOCOL,
    ANTHROPIC_MESSAGES_PROTOCOL,
    OPENAI_RESPONSES_PROTOCOL,
  ),
})

// Feature: anthropic-messages-protocol, Property 1: Protocol selection is explicit, closed, and independent
// **Validates: Requirements 1.1, 1.2, 1.4, 1.5, 1.6, 1.7, 1.9, 1.10, 1.11, 20.1, 20.2, 21.7, 21.8**
test(`Property 1: protocol selection is explicit, closed, and independent (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(environmentArbitrary, environment => {
      const providerName = `property-provider-${environment.providerId}`
      registerProvider(providerName, {
        url: environment.registeredUrl,
        protocol: environment.registrationProtocolHint,
        model: environment.model,
      })

      const expectedProtocol = environment.selectedProtocol == null
        ? OPENAI_CHAT_COMPLETIONS_PROTOCOL
        : environment.selectedProtocol
      const selectedBeforeResolution = normalizeProtocol(environment.selectedProtocol)

      assert.equal(selectedBeforeResolution, expectedProtocol)
      assert.deepEqual(LLM_PROTOCOLS, DECLARED_PROTOCOLS)
      assert.equal(
        resolveProviderUrl(providerName, environment.customUrl),
        environment.customUrl ?? environment.registeredUrl,
      )

      for (const redirectUrl of environment.redirects) {
        assert.equal(resolveProviderUrl(providerName, redirectUrl), redirectUrl)
        assert.equal(normalizeProtocol(environment.selectedProtocol), selectedBeforeResolution)
        assert.deepEqual(LLM_PROTOCOLS, DECLARED_PROTOCOLS)
      }

      let dispatchCount = 0
      assert.throws(
        () => {
          const protocol = normalizeProtocol(UNDECLARED_PROTOCOL)
          dispatchCount += 1
          return { protocol, environment }
        },
        error => {
          assert.equal(error instanceof TypeError, true)
          assert.match(error.message, /openai-responses-preview/)
          assert.match(error.message, /openai-chat-completions/)
          assert.match(error.message, /anthropic-messages/)
          assert.match(error.message, /openai-responses/)
          return true
        },
      )
      assert.equal(dispatchCount, 0)
      assert.deepEqual(LLM_PROTOCOLS, DECLARED_PROTOCOLS)
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
