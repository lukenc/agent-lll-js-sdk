import test from 'node:test'
import assert from 'node:assert/strict'

import * as protocols from './index.js'

const {
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  ANTHROPIC_MESSAGES_PROTOCOL,
  OPENAI_RESPONSES_PROTOCOL,
  LLM_PROTOCOLS,
  LlmProtocolAdaptationError,
  normalizeProtocol,
} = protocols

test('protocol registry exposes exactly the three built-in protocol values', () => {
  assert.equal(OPENAI_CHAT_COMPLETIONS_PROTOCOL, 'openai-chat-completions')
  assert.equal(ANTHROPIC_MESSAGES_PROTOCOL, 'anthropic-messages')
  assert.equal(OPENAI_RESPONSES_PROTOCOL, 'openai-responses')
  assert.deepEqual(LLM_PROTOCOLS, [
    'openai-chat-completions',
    'anthropic-messages',
    'openai-responses',
  ])
  assert.equal(Object.isFrozen(LLM_PROTOCOLS), true)
  assert.equal('registerProtocolAdapter' in protocols, false)
  assert.equal('registerProtocol' in protocols, false)
})

test('normalizeProtocol defaults missing values to OpenAI and preserves built-ins', () => {
  assert.equal(normalizeProtocol(), OPENAI_CHAT_COMPLETIONS_PROTOCOL)
  assert.equal(normalizeProtocol(null), OPENAI_CHAT_COMPLETIONS_PROTOCOL)
  assert.equal(
    normalizeProtocol(OPENAI_CHAT_COMPLETIONS_PROTOCOL),
    OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  )
  assert.equal(
    normalizeProtocol(ANTHROPIC_MESSAGES_PROTOCOL),
    ANTHROPIC_MESSAGES_PROTOCOL,
  )
  assert.equal(
    normalizeProtocol(OPENAI_RESPONSES_PROTOCOL),
    OPENAI_RESPONSES_PROTOCOL,
  )
})

test('normalizeProtocol synchronously rejects undeclared protocols with complete diagnostics', () => {
  let reachedDispatch = false

  assert.throws(
    () => {
      normalizeProtocol('openai-responses-preview')
      reachedDispatch = true
    },
    (error) => {
      assert.equal(error instanceof TypeError, true)
      assert.match(error.message, /openai-responses-preview/)
      assert.match(error.message, /openai-chat-completions/)
      assert.match(error.message, /anthropic-messages/)
      assert.match(error.message, /openai-responses/)
      return true
    },
  )

  assert.equal(reachedDispatch, false)
})

test('invalid scalar protocol values are represented without invoking object stringification', () => {
  assert.throws(
    () => normalizeProtocol(17, 'simpleProtocol'),
    /Invalid simpleProtocol 17/,
  )

  const secret = 'must-not-call-to-string'
  const invalidObject = {
    toString() {
      throw new Error(secret)
    },
  }
  assert.throws(
    () => normalizeProtocol(invalidObject),
    (error) => {
      assert.match(error.message, /\[object\]/)
      assert.doesNotMatch(error.message, new RegExp(secret))
      return true
    },
  )
})

test('LlmProtocolAdaptationError retains only whitelisted scalar fields', () => {
  const error = new LlmProtocolAdaptationError('Unsupported content', {
    protocol: ANTHROPIC_MESSAGES_PROTOCOL,
    code: 'unsupported_content',
    role: 'assistant',
    contentType: 'image',
    messageIndex: 3,
    toolCallId: 'call_1',
    apiKey: 'secret-key',
    headers: { authorization: 'secret-token' },
    cause: new Error('secret-cause'),
  })

  assert.equal(error.name, 'LlmProtocolAdaptationError')
  assert.equal(error.message, 'Unsupported content')
  assert.equal(error.protocol, ANTHROPIC_MESSAGES_PROTOCOL)
  assert.equal(error.code, 'unsupported_content')
  assert.equal(error.role, 'assistant')
  assert.equal(error.contentType, 'image')
  assert.equal(error.messageIndex, 3)
  assert.equal(error.toolCallId, 'call_1')
  assert.equal('apiKey' in error, false)
  assert.equal('headers' in error, false)
  assert.equal('cause' in error, false)
})

test('LlmProtocolAdaptationError ignores non-scalar whitelist values and unsafe messages', () => {
  const error = new LlmProtocolAdaptationError(
    { apiKey: 'message-secret' },
    {
      protocol: { value: ANTHROPIC_MESSAGES_PROTOCOL },
      code: ['unsupported_content'],
      messageIndex: -1,
      role: null,
    },
  )

  assert.equal(error.message, 'LLM protocol adaptation failed')
  assert.equal('protocol' in error, false)
  assert.equal('code' in error, false)
  assert.equal('messageIndex' in error, false)
  assert.equal('role' in error, false)
  assert.doesNotMatch(error.message, /message-secret/)
})
