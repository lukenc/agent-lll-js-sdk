import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, test } from 'node:test'
import { Agent } from '../../src/index.js'

await import('./browser-model-config.js')
const config = globalThis.LllDemoBrowserModelConfig

function storage(initial = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null },
    setItem(key, value) { values.set(key, String(value)) },
    value(key) { return values.get(key) },
  }
}

describe('browser demo model configuration helper', () => {
  test('stores model credentials only in session storage and excludes them from public state', () => {
    const secret = 'sk-ant-session-only-sentinel'
    const local = storage()
    const session = storage()
    const form = {
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      model: 'claude-test',
      apiKey: secret,
      simpleApiKey: secret + '-simple',
      enableVision: true,
    }

    config.saveSessionOnlySettings(form, {
      // Even a caller mistake cannot put a declared secret into persistent storage.
      textFields: ['provider', 'protocol', 'model', 'apiKey'],
      switchFields: ['enableVision'],
      secretFields: ['apiKey', 'simpleApiKey'],
      localStorage: local,
      sessionStorage: session,
      settingsKey: 'settings',
      secretsKey: 'secrets',
    })

    assert.doesNotMatch(local.value('settings'), /sk-ant-session-only-sentinel/)
    assert.match(session.value('secrets'), /sk-ant-session-only-sentinel/)
    assert.deepEqual(config.publicSettings(form, ['apiKey', 'simpleApiKey']), {
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      model: 'claude-test',
      enableVision: true,
    })

    // A credential planted in localStorage is ignored; only the session-scoped allow-list is loaded.
    const loaded = config.loadSessionOnlySettings({ protocol: config.OPENAI_PROTOCOL }, {
      plainFields: ['provider', 'protocol', 'model', 'enableVision', 'apiKey'],
      secretFields: ['apiKey', 'simpleApiKey'],
      localStorage: storage({ settings: JSON.stringify({ provider: 'anthropic', apiKey: 'local-leak' }) }),
      sessionStorage: session,
      settingsKey: 'settings',
      secretsKey: 'secrets',
    })
    assert.equal(loaded.apiKey, secret)
    assert.notEqual(loaded.apiKey, 'local-leak')
  })

  test('uses a fresh OpenAI protocol default without inferring it from provider', () => {
    const fresh = config.buildAgentModelOptions({
      provider: 'anthropic',
      model: 'compat-default',
      apiKey: 'session-only-key',
      anthropicVersion: 'must-not-map-without-native-protocol',
    })

    assert.equal(fresh.provider, 'anthropic')
    assert.equal(fresh.protocol, config.OPENAI_PROTOCOL)
    assert.equal(Object.hasOwn(fresh, 'anthropicVersion'), false)
    assert.equal(Object.hasOwn(fresh, 'anthropicBeta'), false)
    assert.equal(Object.hasOwn(fresh, 'anthropicThinking'), false)
  })

  test('keeps provider and protocol independent while mapping Anthropic options', () => {
    const compat = config.buildAgentModelOptions({
      provider: 'anthropic',
      protocol: config.OPENAI_PROTOCOL,
      model: 'compat-model',
      apiKey: 'session-key',
      anthropicVersion: 'should-not-enter-openai-target',
      anthropicThinking: 'adaptive',
    })
    assert.equal(compat.provider, 'anthropic')
    assert.equal(compat.protocol, config.OPENAI_PROTOCOL)
    assert.equal(Object.hasOwn(compat, 'anthropicVersion'), false)
    assert.equal(Object.hasOwn(compat, 'anthropicThinking'), false)

    const native = config.buildAgentModelOptions({
      provider: 'qwen',
      protocol: config.ANTHROPIC_PROTOCOL,
      model: 'claude-through-custom-endpoint',
      apiKey: 'session-key',
      anthropicVersion: '2026-10-21',
      anthropicBeta: 'beta-a, beta-b,beta-a',
      anthropicThinking: 'enabled',
      anthropicThinkingBudget: '2048',
      reasoningEffort: 'high',
      maxOutputTokens: '4096',
      enableVision: true,
    })
    assert.equal(native.provider, 'qwen')
    assert.equal(native.protocol, config.ANTHROPIC_PROTOCOL)
    assert.equal(native.anthropicVersion, '2026-10-21')
    assert.deepEqual(native.anthropicBeta, ['beta-a', 'beta-b'])
    assert.deepEqual(native.anthropicThinking, { type: 'enabled', budget_tokens: 2048 })
    assert.equal(native.reasoningEffort, 'high')
    assert.deepEqual(native.context, { maxOutputTokens: 4096 })
    assert.equal(native.vision, true)

    const agent = new Agent({
      ...native,
      protocolOptions: {
        version: '2026-10-21',
        beta: ['beta-a', 'beta-b'],
        thinking: { type: 'enabled', budget_tokens: 2048 },
      },
      context: { ...native.context, compaction: false },
    })
    assert.deepEqual(agent.mainTarget, {
      protocol: config.ANTHROPIC_PROTOCOL,
      protocolOptions: {
        version: '2026-10-21',
        beta: ['beta-a', 'beta-b'],
        thinking: { type: 'enabled', budget_tokens: 2048 },
      },
    })
    assert.equal(JSON.stringify(agent.mainTarget).includes('session-key'), false)
  })

  test('maps OpenAI Responses options only for the Responses protocol', () => {
    const options = config.buildAgentModelOptions({
      provider: 'openai',
      protocol: config.OPENAI_RESPONSES_PROTOCOL,
      model: 'gpt-responses-browser',
      apiKey: 'session-key',
      openaiResponsesStore: 'false',
      openaiResponsesInclude: 'reasoning.encrypted_content, message.output_text.logprobs',
      openaiResponsesReasoningSummary: 'concise',
      anthropicVersion: 'should-not-map',
    })
    assert.equal(options.protocol, config.OPENAI_RESPONSES_PROTOCOL)
    assert.equal(options.openaiResponsesStore, false)
    assert.deepEqual(options.openaiResponsesInclude, [
      'reasoning.encrypted_content',
      'message.output_text.logprobs',
    ])
    assert.equal(options.openaiResponsesReasoningSummary, 'concise')
    assert.equal(Object.hasOwn(options, 'anthropicVersion'), false)

    const agent = new Agent({ ...options, context: { compaction: false } })
    assert.deepEqual(agent.mainTarget, {
      protocol: config.OPENAI_RESPONSES_PROTOCOL,
      protocolOptions: {
        store: false,
        include: ['reasoning.encrypted_content', 'message.output_text.logprobs'],
        reasoningSummary: 'concise',
      },
    })

    const omitted = config.buildAgentModelOptions({
      provider: 'openai',
      protocol: config.OPENAI_RESPONSES_PROTOCOL,
      model: 'gpt-responses-browser',
      apiKey: 'session-key',
      openaiResponsesStore: 'omit',
      openaiResponsesReasoningSummary: 'omit',
    })
    assert.equal(Object.hasOwn(omitted, 'openaiResponsesStore'), false)
    assert.equal(Object.hasOwn(omitted, 'openaiResponsesInclude'), false)
    assert.equal(Object.hasOwn(omitted, 'openaiResponsesReasoningSummary'), false)

    const ignored = config.buildAgentModelOptions({
      provider: 'openai',
      protocol: config.OPENAI_PROTOCOL,
      model: 'gpt-chat',
      apiKey: 'session-key',
      openaiResponsesStore: 'false',
    })
    assert.equal(Object.hasOwn(ignored, 'openaiResponsesStore'), false)
  })

  test('rejects putting a session credential in the endpoint URL', () => {
    assert.throws(() => config.buildAgentModelOptions({
      provider: 'anthropic',
      protocol: config.ANTHROPIC_PROTOCOL,
      model: 'claude-test',
      apiKey: 'sk-ant-url-sentinel',
      apiUrl: 'https://example.test/v1/messages?key=sk-ant-url-sentinel',
    }), /API Key 不能放在 API URL/)

    assert.throws(() => config.buildAgentModelOptions({
      provider: 'anthropic',
      protocol: config.ANTHROPIC_PROTOCOL,
      model: 'claude-test',
      apiKey: 'secret/value+encoded',
      apiUrl: 'https://example.test/v1/messages?key=secret%2Fvalue%2Bencoded',
    }), /API Key 不能放在 API URL/)
  })

  test('returns fixed actionable CORS guidance and redacts ordinary errors', () => {
    const bodySecret = 'sensitive-response-body-sentinel'
    const refusal = {
      status: 401,
      type: 'authentication_error',
      message: 'CORS requests are not allowed for this organization origin',
      body: bodySecret,
    }
    const guided = config.safeRequestError(refusal, { protocol: config.ANTHROPIC_PROTOCOL })
    assert.equal(guided, config.CORS_GUIDANCE)
    assert.match(guided, /服务端 Agent/)
    assert.match(guided, /组织、workspace 或 CORS/)
    assert.doesNotMatch(guided, new RegExp(bodySecret))

    assert.equal(
      config.safeRequestError(
        { name: 'TypeError', message: 'Failed to fetch' },
        { protocol: config.ANTHROPIC_PROTOCOL },
      ),
      config.CORS_GUIDANCE,
    )

    const ordinary = config.safeRequestError(
      { message: 'request failed for sk-ant-redact-me' },
      { protocol: config.OPENAI_PROTOCOL, secrets: ['sk-ant-redact-me'] },
    )
    assert.match(ordinary, /\[REDACTED\]/)
    assert.doesNotMatch(ordinary, /sk-ant-redact-me/)
  })
})

test('browser page statically wires the helper, protocol, adapter bundle, and preserved integrations', async () => {
  const [html, helper, server, bundle] = await Promise.all([
    readFile(new URL('../browser.html', import.meta.url), 'utf8'),
    readFile(new URL('./browser-model-config.js', import.meta.url), 'utf8'),
    readFile(new URL('../server.js', import.meta.url), 'utf8'),
    readFile(new URL('../../dist/lll-web-agent.js', import.meta.url), 'utf8'),
  ])

  const inlineScripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
    .map(match => match[1])
    .filter(source => source.trim())
  assert.ok(inlineScripts.length > 0)
  assert.doesNotThrow(() => new Function(inlineScripts[inlineScripts.length - 1]))

  assert.match(html, /id="provider"[\s\S]*id="protocol"/)
  assert.match(html, /value="openai-chat-completions"/)
  assert.match(html, /value="anthropic-messages"/)
  assert.match(html, /BrowserModelConfig\.buildAgentModelOptions\(form\)/)
  assert.match(html, /agent = new Agent\(agentOpts\)/)
  assert.match(html, /BrowserModelConfig\.publicSettings\(form, Object\.keys\(SECRET_FIELDS\)\)/)
  assert.match(html, /id="anthropicVersion"/)
  assert.match(html, /id="anthropicBeta"/)
  assert.match(html, /id="anthropicThinking"/)
  assert.match(html, /value="openai-responses"/)
  assert.match(html, /id="responsesOptions"/)
  assert.match(html, /id="openaiResponsesStore"/)
  assert.match(html, /id="openaiResponsesInclude"/)
  assert.match(html, /id="openaiResponsesReasoningSummary"/)
  assert.match(html, /id="maxOutputTokens"/)
  assert.match(html, /gen_ai\.response\.request_id/)

  assert.match(helper, /sessionStorage\.setItem|options\.sessionStorage\.setItem/)
  assert.doesNotMatch(helper, /indexedDB/i)
  assert.doesNotMatch(
    html,
    /createIndexedDBAuthStorage\([^)]*(?:SECRETS_KEY|apiKey|simpleApiKey)/i,
    'model credentials must never enter the IndexedDB auth-storage path',
  )
  assert.match(server, /\/lib\/browser-model-config\.js/)
  assert.match(bundle, /anthropic-dangerous-direct-browser-access/)
  for (const field of [
    'gen_ai\\.usage\\.input_tokens',
    'gen_ai\\.usage\\.output_tokens',
    'gen_ai\\.usage\\.cached_tokens',
    'gen_ai\\.usage\\.reasoning_tokens',
    'gen_ai\\.response\\.request_id',
  ]) {
    assert.match(html, new RegExp(field), `missing browser observability field ${field}`)
  }

  // Existing browser-only paths must remain wired while the protocol controls are added.
  assert.match(html, /createIndexedDBAuthStorage/)
  assert.match(html, /maxToolResultBytes: 1200/)
  assert.match(html, /mcpPasteConnect\(\)/)
  assert.match(html, /mcpStorageSelfCheck\(\)/)
  assert.match(html, /hostAskUser/)
  assert.match(html, /context\.assembled/)
  assert.match(html, /plan_and_execute/)
})
