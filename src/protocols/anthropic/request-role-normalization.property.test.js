import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'

import {
  buildOrderedModelInput,
  createModelRequestFromMessages,
} from '../../model-io/model-request.js'
import { LlmProtocolAdaptationError } from '../index.js'
import {
  encodeAnthropicEntries,
  encodeAnthropicRequest,
} from './request.js'

const PROTOCOL = 'anthropic-messages'
const PROPERTY_SEED = 70506039
const PROPERTY_RUNS = 200
const SAFE_CHARACTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789_']
const SEGMENT_KINDS = Object.freeze([
  'user-pair',
  'assistant-pair',
  'system-pair',
  'tool-round',
])

const safeTokenArbitrary = fc
  .array(fc.constantFrom(...SAFE_CHARACTERS), { minLength: 1, maxLength: 16 })
  .map(characters => characters.join(''))

const jsonScalarArbitrary = fc.oneof(
  safeTokenArbitrary,
  fc.integer({ min: -1000, max: 1000 }),
  fc.boolean(),
  fc.constant(null),
)

const jsonObjectArbitrary = fc.dictionary(
  safeTokenArbitrary,
  jsonScalarArbitrary,
  { maxKeys: 4 },
)

const toolRoundArbitrary = fc
  .uniqueArray(safeTokenArbitrary, { minLength: 1, maxLength: 3 })
  .chain(idSuffixes => fc.record({
    assistantToken: safeTokenArbitrary,
    argumentsList: fc.array(jsonObjectArbitrary, {
      minLength: idSuffixes.length,
      maxLength: idSuffixes.length,
    }),
    resultTokens: fc.array(safeTokenArbitrary, {
      minLength: idSuffixes.length,
      maxLength: idSuffixes.length,
    }),
    resultErrors: fc.array(fc.boolean(), {
      minLength: idSuffixes.length,
      maxLength: idSuffixes.length,
    }),
  }).map(generated => ({
    assistantText: `tool-assistant:${generated.assistantToken}`,
    calls: idSuffixes.map((suffix, index) => ({
      id: `call_${index}_${suffix}`,
      name: `local_tool_${index}_${suffix}`,
      arguments: generated.argumentsList[index],
      result: `tool-result-${index}:${generated.resultTokens[index]}`,
      isError: generated.resultErrors[index],
    })),
  })))

const supportedHistoryArbitrary = fc.record({
  leadingTokens: fc.array(safeTokenArbitrary, { minLength: 1, maxLength: 3 }),
  openingToken: safeTokenArbitrary,
  userTokens: fc.array(safeTokenArbitrary, { minLength: 2, maxLength: 2 }),
  assistantTokens: fc.array(safeTokenArbitrary, { minLength: 2, maxLength: 2 }),
  systemTokens: fc.array(safeTokenArbitrary, { minLength: 2, maxLength: 2 }),
  segmentOrder: fc.shuffledSubarray(SEGMENT_KINDS, {
    minLength: SEGMENT_KINDS.length,
    maxLength: SEGMENT_KINDS.length,
  }),
  toolRound: toolRoundArbitrary,
  unsafeToken: safeTokenArbitrary,
}).map(generated => {
  const leadingContents = generated.leadingTokens.map(
    (token, index) => `leading-system-${index}:${token}`,
  )
  const midSystemContents = generated.systemTokens.map(
    (token, index) => `mid-system-${index}:${token}`,
  )
  const messages = leadingContents.map(content => ({ role: 'system', content }))

  // The opening user message closes the leading instruction envelope so every
  // generated system-pair remains a true non-leading system turn.
  messages.push({ role: 'user', content: `opening-user:${generated.openingToken}` })

  for (const segment of generated.segmentOrder) {
    if (segment === 'user-pair') {
      for (let index = 0; index < generated.userTokens.length; index++) {
        messages.push({
          role: 'user',
          content: `user-pair-${index}:${generated.userTokens[index]}`,
        })
      }
      continue
    }

    if (segment === 'assistant-pair') {
      for (let index = 0; index < generated.assistantTokens.length; index++) {
        messages.push({
          role: 'assistant',
          content: `assistant-pair-${index}:${generated.assistantTokens[index]}`,
        })
      }
      continue
    }

    if (segment === 'system-pair') {
      for (const content of midSystemContents) {
        messages.push({ role: 'system', content })
      }
      continue
    }

    messages.push({
      role: 'assistant',
      content: generated.toolRound.assistantText,
      tool_calls: generated.toolRound.calls.map(call => ({
        id: call.id,
        type: 'function',
        function: {
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        },
      })),
    })
    for (const call of generated.toolRound.calls) {
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.name,
        content: call.result,
        isError: call.isError,
      })
    }
  }

  return {
    messages,
    leadingContents,
    midSystemContents,
    toolCalls: generated.toolRound.calls,
    unsafeText: `unsupported-body:${generated.unsafeToken}`,
  }
})

function appendExpectedMessage(messages, role, blocks) {
  const previous = messages.at(-1)
  if (previous?.role === role) {
    previous.content.push(...blocks)
  } else {
    messages.push({ role, content: [...blocks] })
  }
}

function expectedWireMessages(canonicalMessages, leadingCount) {
  const expected = []

  for (const message of canonicalMessages.slice(leadingCount)) {
    if (message.role === 'system' || message.role === 'user') {
      appendExpectedMessage(expected, message.role, [
        { type: 'text', text: message.content },
      ])
      continue
    }

    if (message.role === 'assistant') {
      const blocks = [{ type: 'text', text: message.content }]
      for (const call of message.tool_calls ?? []) {
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.function.name,
          input: JSON.parse(call.function.arguments),
        })
      }
      appendExpectedMessage(expected, 'assistant', blocks)
      continue
    }

    appendExpectedMessage(expected, 'user', [{
      type: 'tool_result',
      tool_use_id: message.tool_call_id,
      content: message.content,
      ...(message.isError === true ? { is_error: true } : {}),
    }])
  }

  return expected
}

function allWireBlocks(messages) {
  return messages.flatMap(message => message.content.map(block => ({
    role: message.role,
    block,
  })))
}

function assertSafeAdaptationFailure(operation, code, unsafeText) {
  assert.throws(operation, error => {
    assert.equal(error instanceof LlmProtocolAdaptationError, true)
    assert.equal(error.code, code)
    assert.equal(error.message.includes(unsafeText), false)
    assert.equal(JSON.stringify(error).includes(unsafeText), false)
    return true
  })
}

// Feature: anthropic-messages-protocol, Property 6: Message role normalization preserves supported semantics and order
// **Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.8, 3.9**
test(`Property 6: Message role normalization preserves supported semantics and order (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(supportedHistoryArbitrary, generated => {
      const historySnapshot = structuredClone(generated.messages)
      const built = buildOrderedModelInput(generated.messages)

      assert.deepEqual(built.instructions, generated.leadingContents.map(content => ({
        scope: 'conversation',
        role: 'system',
        content,
      })))
      assert.deepEqual(generated.messages, historySnapshot)

      const modelRequest = createModelRequestFromMessages({
        model: 'claude-property-model',
        messages: generated.messages,
        tools: [],
        generation: {},
        target: {
          protocol: PROTOCOL,
          protocolOptions: { version: '2026-10-21' },
        },
      })
      const requestSnapshot = structuredClone(modelRequest)
      const prepared = encodeAnthropicRequest({
        apiKey: 'property-test-key',
        request: modelRequest,
        target: modelRequest.target,
        runtime: 'node',
      })

      const expectedMessages = expectedWireMessages(
        generated.messages,
        generated.leadingContents.length,
      )
      assert.deepEqual(
        prepared.wireBody.system,
        generated.leadingContents.map(text => ({ type: 'text', text })),
      )
      assert.deepEqual(prepared.wireBody.messages, expectedMessages)
      assert.deepEqual(modelRequest, requestSnapshot)
      assert.deepEqual(generated.messages, historySnapshot)

      // Same-role normalization must be complete, including adjacent local
      // results followed by ordinary user content.
      for (let index = 1; index < prepared.wireBody.messages.length; index++) {
        assert.notEqual(
          prepared.wireBody.messages[index - 1].role,
          prepared.wireBody.messages[index].role,
        )
      }

      const actualBlocks = allWireBlocks(prepared.wireBody.messages)
      const expectedBlocks = allWireBlocks(expectedMessages)
      assert.deepEqual(actualBlocks, expectedBlocks)

      const midSystemTexts = actualBlocks
        .filter(({ role, block }) => role === 'system' && block.type === 'text')
        .map(({ block }) => block.text)
      assert.deepEqual(midSystemTexts, generated.midSystemContents)

      const toolUses = actualBlocks
        .filter(({ block }) => block.type === 'tool_use')
        .map(({ block }) => ({
          id: block.id,
          name: block.name,
          arguments: block.input,
        }))
      assert.deepEqual(toolUses, generated.toolCalls.map(call => ({
        id: call.id,
        name: call.name,
        arguments: JSON.parse(JSON.stringify(call.arguments)),
      })))

      const toolResults = actualBlocks
        .filter(({ block }) => block.type === 'tool_result')
        .map(({ block }) => ({
          callId: block.tool_use_id,
          content: block.content,
          isError: block.is_error === true,
        }))
      assert.deepEqual(toolResults, generated.toolCalls.map(call => ({
        callId: call.id,
        content: call.result,
        isError: call.isError,
      })))

      const messageTexts = actualBlocks
        .filter(({ block }) => block.type === 'text')
        .map(({ block }) => block.text)
      for (const leadingContent of generated.leadingContents) {
        assert.equal(messageTexts.includes(leadingContent), false)
      }

      // Unsupported role/content shapes fail before dispatch and diagnostics do
      // not reproduce the generated message body (Requirement 3.9).
      assertSafeAdaptationFailure(
        () => encodeAnthropicEntries([{
          kind: 'message',
          role: 'unsupported-role',
          content: generated.unsafeText,
        }]),
        'unsupported_role',
        generated.unsafeText,
      )
      assertSafeAdaptationFailure(
        () => encodeAnthropicEntries([{
          kind: 'message',
          role: 'user',
          content: [{ kind: 'unsupported-content', text: generated.unsafeText }],
        }]),
        'unsupported_content',
        generated.unsafeText,
      )
    }),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
