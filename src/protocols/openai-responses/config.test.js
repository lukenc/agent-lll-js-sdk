import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  createOpenAIResponsesHeaders,
  deriveOpenAIResponsesProtocolOptions,
  normalizeOpenAIResponsesProtocolOptions,
} from './config.js'

describe('OpenAI Responses protocol options', () => {
  it('normalizes every supported option and defensively copies nested data', () => {
    const text = { format: { type: 'json_schema', name: 'answer' } }
    const serverTools = [{ type: 'web_search', search_context_size: 'low' }]
    const options = normalizeOpenAIResponsesProtocolOptions({
      protocolOptions: {
        store: false,
        include: ['reasoning.encrypted_content', 'reasoning.encrypted_content'],
        reasoningSummary: 'auto',
        parallelToolCalls: false,
        truncation: 'auto',
        serviceTier: 'default',
        metadata: { ticket: 'A-1' },
        promptCacheKey: 'cache-key',
        safetyIdentifier: 'safety-id',
        user: 'user-1',
        topP: 0.5,
        text,
        maxToolCalls: 2,
        serverTools,
        futureOption: { nested: true },
      },
    })

    assert.deepEqual(options, {
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoningSummary: 'auto',
      parallelToolCalls: false,
      truncation: 'auto',
      serviceTier: 'default',
      metadata: { ticket: 'A-1' },
      promptCacheKey: 'cache-key',
      safetyIdentifier: 'safety-id',
      user: 'user-1',
      topP: 0.5,
      text: { format: { type: 'json_schema', name: 'answer' } },
      maxToolCalls: 2,
      serverTools: [{ type: 'web_search', search_context_size: 'low' }],
      futureOption: { nested: true },
    })
    assert.notStrictEqual(options.text, text)
    assert.notStrictEqual(options.serverTools, serverTools)
    assert.notStrictEqual(options.metadata, { ticket: 'A-1' })
  })

  it('accepts convenience aliases only when they agree with generic options', () => {
    assert.deepEqual(normalizeOpenAIResponsesProtocolOptions({
      protocolOptions: { store: false, reasoningSummary: 'detailed' },
      convenienceOptions: {
        openaiResponsesStore: false,
        openaiResponsesInclude: 'reasoning.encrypted_content',
        openaiResponsesReasoningSummary: 'detailed',
      },
    }), {
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoningSummary: 'detailed',
    })

    assert.throws(
      () => normalizeOpenAIResponsesProtocolOptions({
        protocolOptions: { store: false },
        convenienceOptions: { openaiResponsesStore: true },
      }),
      /protocolOptions\.store conflicts with openaiResponsesStore/,
    )
    assert.throws(
      () => normalizeOpenAIResponsesProtocolOptions({
        protocolOptions: { reasoningSummary: 'auto' },
        convenienceOptions: { openaiResponsesReasoningSummary: 'concise' },
      }),
      /protocolOptions\.reasoningSummary conflicts with openaiResponsesReasoningSummary/,
    )
    assert.throws(
      () => normalizeOpenAIResponsesProtocolOptions({
        convenienceOptions: { anthropicVersion: '2026-10-21' },
      }),
      /unsupported fields/,
    )
  })

  it('rejects invalid option shapes without echoing invalid values', () => {
    for (const [protocolOptions, pattern] of [
      [{ store: 'yes' }, /store must be a boolean/],
      [{ include: ['ok', '   '] }, /include entries must be non-empty strings/],
      [{ include: 1 }, /include must be a non-empty string or string array/],
      [{ reasoningSummary: 'verbose' }, /reasoningSummary must be one of/],
      [{ truncation: 'never' }, /truncation must be one of/],
      [{ serviceTier: '  ' }, /serviceTier must be a non-empty string/],
      [{ metadata: { ticket: 1 } }, /metadata values must be strings/],
      [{ metadata: [] }, /metadata must be a plain object/],
      [{ topP: 1.5 }, /topP must be a finite number between 0 and 1/],
      [{ maxToolCalls: 0 }, /maxToolCalls must be a positive safe integer/],
      [{ text: null }, /text must be a plain object/],
      [{ serverTools: [{ type: 'function', name: 'x' }] }, /must identify a server tool/],
      [{ serverTools: [{ type: '' }] }, /type must be a non-empty string/],
    ]) {
      assert.throws(
        () => normalizeOpenAIResponsesProtocolOptions({ protocolOptions }),
        pattern,
      )
    }
  })

  it('derives sidecar, subagent, and MCP sampling options with explicit overrides', () => {
    const parentOptions = {
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoningSummary: 'auto',
      truncation: 'auto',
      serviceTier: 'default',
      metadata: { conversation: 'c1' },
    }

    assert.deepEqual(
      deriveOpenAIResponsesProtocolOptions({ parentOptions, purpose: 'sidecar' }),
      { store: false, truncation: 'auto', serviceTier: 'default' },
    )
    assert.deepEqual(
      deriveOpenAIResponsesProtocolOptions({ parentOptions, purpose: 'subagent' }),
      parentOptions,
    )
    assert.deepEqual(
      deriveOpenAIResponsesProtocolOptions({ parentOptions, purpose: 'mcp-sampling' }),
      parentOptions,
    )
    assert.deepEqual(
      deriveOpenAIResponsesProtocolOptions({
        parentOptions,
        purpose: 'sidecar',
        overrides: { store: true },
      }),
      { store: true, truncation: 'auto', serviceTier: 'default' },
    )
    assert.deepEqual(
      deriveOpenAIResponsesProtocolOptions({
        purpose: 'sidecar',
        convenienceOptions: { openaiResponsesStore: true },
      }),
      { store: true },
    )
    assert.deepEqual(
      deriveOpenAIResponsesProtocolOptions({ purpose: 'subagent' }),
      {},
    )
  })

  it('builds Bearer authentication headers without Anthropic headers', () => {
    assert.deepEqual(createOpenAIResponsesHeaders({ apiKey: 'test-key' }), {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer test-key',
    })
    assert.throws(() => createOpenAIResponsesHeaders({ apiKey: '' }), /apiKey/)
  })
})
