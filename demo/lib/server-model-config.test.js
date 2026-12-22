import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { after, describe, test } from 'node:test'
import {
  buildDemoModelStatus,
  patchDemoModelConfig,
  redactDemoContextJson,
  resolveDemoApiKey,
  resolveDemoModelConfig,
  summarizeDemoLlmCall,
} from './server-model-config.js'

const children = new Set()
const tempDirs = new Set()

after(async () => {
  for (const child of children) child.kill('SIGTERM')
  await Promise.all([...children].map(child => once(child, 'exit').catch(() => {})))
  await Promise.all([...tempDirs].map(dir => rm(dir, { recursive: true, force: true })))
})

async function availablePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  server.close()
  await once(server, 'close')
  return port
}

async function startDemoServer(overrides) {
  const port = await availablePort()
  const stateDir = await mkdtemp(join(tmpdir(), 'lll-demo-server-test-'))
  tempDirs.add(stateDir)
  const child = spawn(process.execPath, ['demo/server.js'], {
    cwd: new URL('../..', import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      SUBAGENTS: '0',
      SPILL: '0',
      MCP_CONFIG_FILE: join(stateDir, 'mcp-servers.json'),
      MCP_AUTH_FILE: join(stateDir, 'mcp-auth.json'),
      ...overrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.add(child)
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      clearInterval(poll)
      reject(new Error(`demo server start timeout:\n${output}`))
    }, 10_000)
    const poll = setInterval(() => {
      if (output.includes('Demo 运行中:')) {
        clearInterval(poll)
        clearTimeout(timeout)
        resolve()
      } else if (child.exitCode !== null) {
        clearInterval(poll)
        clearTimeout(timeout)
        reject(new Error(`demo server exited early:\n${output}`))
      }
    }, 20)
  })

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    child,
    output: () => output,
  }
}

describe('server demo model configuration', () => {
  test('uses a fresh OpenAI provider and protocol default', () => {
    const config = resolveDemoModelConfig({})

    assert.equal(config.provider, 'openai')
    assert.equal(config.protocol, 'openai-chat-completions')
    assert.equal(config.model, 'gpt-4')
    assert.equal(config.url, undefined)
  })

  test('keeps provider and protocol independent with OpenAI as the protocol default', () => {
    const env = {
      ANTHROPIC_API_KEY: 'credential-only-used-outside-config',
      ANTHROPIC_MODEL: 'claude-config-test',
    }
    const config = resolveDemoModelConfig(env)

    assert.equal(config.provider, 'anthropic')
    assert.equal(config.protocol, 'openai-chat-completions')
    assert.equal(config.model, 'claude-config-test')
    assert.equal(resolveDemoApiKey(env, config.provider), env.ANTHROPIC_API_KEY)
    assert.doesNotMatch(JSON.stringify(config), /credential-only-used-outside-config/)
  })

  test('parses explicit Anthropic version, beta, thinking, effort, output and vision options', () => {
    const config = resolveDemoModelConfig({
      PROVIDER: 'anthropic',
      PROTOCOL: 'anthropic-messages',
      ANTHROPIC_MODEL: 'claude-options-test',
      ANTHROPIC_URL: 'https://api.anthropic.test/v1/messages',
      ANTHROPIC_VERSION: '2026-10-21',
      ANTHROPIC_BETA: 'beta-a,beta-b,beta-a',
      ANTHROPIC_THINKING: 'enabled',
      ANTHROPIC_THINKING_BUDGET: '2048',
      ANTHROPIC_EFFORT: 'high',
      ANTHROPIC_MAX_TOKENS: '8192',
      ANTHROPIC_VISION: 'true',
    })

    assert.deepEqual(config, {
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      model: 'claude-options-test',
      url: 'https://api.anthropic.test/v1/messages',
      anthropicVersion: '2026-10-21',
      anthropicBeta: ['beta-a', 'beta-b'],
      anthropicThinking: { type: 'enabled', budget_tokens: 2048 },
      reasoningEffort: 'high',
      maxOutputTokens: 8192,
      vision: true,
    })
  })

  test('parses OpenAI Responses endpoint, options, and protocol defaults', () => {
    const env = {
      PROVIDER: 'openai-responses',
      PROTOCOL: 'openai-responses',
      OPENAI_RESPONSES_API_KEY: 'responses-demo-secret',
      OPENAI_RESPONSES_MODEL: 'gpt-responses-demo',
      OPENAI_RESPONSES_URL: 'https://responses.example.test/v1/responses',
      OPENAI_RESPONSES_STORE: 'false',
      OPENAI_RESPONSES_INCLUDE: 'reasoning.encrypted_content, message.output_text.logprobs, reasoning.encrypted_content',
      OPENAI_RESPONSES_REASONING_SUMMARY: 'detailed',
      OPENAI_RESPONSES_EFFORT: 'high',
      OPENAI_RESPONSES_MAX_TOKENS: '2048',
      OPENAI_RESPONSES_VISION: '1',
    }
    const config = resolveDemoModelConfig(env)
    assert.deepEqual(config, {
      provider: 'openai-responses',
      protocol: 'openai-responses',
      model: 'gpt-responses-demo',
      url: 'https://responses.example.test/v1/responses',
      anthropicVersion: '2026-10-21',
      anthropicBeta: undefined,
      anthropicThinking: undefined,
      openaiResponsesStore: false,
      openaiResponsesInclude: ['reasoning.encrypted_content', 'message.output_text.logprobs'],
      openaiResponsesReasoningSummary: 'detailed',
      reasoningEffort: 'high',
      maxOutputTokens: 2048,
      vision: true,
    })
    assert.equal(resolveDemoApiKey(env, 'openai-responses'), 'responses-demo-secret')
    assert.doesNotMatch(JSON.stringify(config), /responses-demo-secret/)

    const defaultUrl = resolveDemoModelConfig({
      PROVIDER: 'openai',
      PROTOCOL: 'openai-responses',
    })
    assert.equal(defaultUrl.url, 'https://api.openai.com/v1/responses')

    const patched = patchDemoModelConfig(config, {
      openaiResponsesStore: true,
      openaiResponsesInclude: 'reasoning.encrypted_content',
      openaiResponsesReasoningSummary: 'off',
    })
    assert.equal(patched.openaiResponsesStore, true)
    assert.deepEqual(patched.openaiResponsesInclude, ['reasoning.encrypted_content'])
    assert.equal(Object.hasOwn(patched, 'openaiResponsesReasoningSummary'), false)
    assert.throws(
      () => patchDemoModelConfig(config, { openaiResponsesReasoningSummary: 'verbose' }),
      /must be auto, concise, detailed, or off/,
    )

    const status = buildDemoModelStatus(patched, null)
    assert.deepEqual(status.responses, {
      store: true,
      include: ['reasoning.encrypted_content'],
      reasoningSummary: null,
    })
  })

  test('runtime patches reject credential fields and preserve independent protocol selection', () => {
    const initial = resolveDemoModelConfig({ PROVIDER: 'openai' })
    const next = patchDemoModelConfig(initial, {
      provider: 'anthropic',
      protocol: 'openai-chat-completions',
      model: 'compat-over-anthropic-endpoint',
      reasoningEffort: null,
    })
    assert.equal(next.provider, 'anthropic')
    assert.equal(next.protocol, 'openai-chat-completions')
    assert.equal(next.reasoningEffort, undefined)
    assert.throws(
      () => patchDemoModelConfig(initial, { apiKey: 'must-not-be-accepted' }),
      /unsupported model config field: apiKey/,
    )
  })

  test('status and telemetry summaries expose only normalized safe fields', () => {
    const secret = 'status-secret-must-not-appear'
    const opaque = 'opaque-thinking-signature-must-not-appear'
    const event = {
      'gen_ai.system': 'anthropic',
      'gen_ai.operation.name': 'agent.chat',
      'gen_ai.request.model': 'claude-request',
      'gen_ai.response.model': 'claude-response',
      'gen_ai.response.finish_reasons': ['stop'],
      'gen_ai.usage.input_tokens': 17,
      'gen_ai.usage.output_tokens': 9,
      'gen_ai.usage.cached_tokens': 3,
      'gen_ai.usage.reasoning_tokens': 4,
      'gen_ai.response.request_id': 'req_demo_status',
      'gen_ai.client.operation.duration': 12.5,
      ok: true,
      apiKey: secret,
      provider_state: { replay: { payload: { blocks: [{ signature: opaque }] } } },
    }
    const config = resolveDemoModelConfig({
      PROVIDER: 'anthropic',
      PROTOCOL: 'anthropic-messages',
      ANTHROPIC_MODEL: 'claude-status',
    })
    const agent = {
      model: 'claude-status',
      url: `https://user:${secret}@api.anthropic.test/v1/messages?token=${secret}`,
      mainTarget: {
        protocol: 'anthropic-messages',
        protocolOptions: {
          version: '2026-10-21',
          beta: ['safe-beta'],
          thinking: { type: 'adaptive', display: 'summarized', signature: opaque },
        },
      },
      getLastRunMetrics: () => ({ llmCalls: [event] }),
    }

    assert.deepEqual(summarizeDemoLlmCall(event), {
      system: 'anthropic',
      operation: 'agent.chat',
      requestModel: 'claude-request',
      responseModel: 'claude-response',
      finishReasons: ['stop'],
      usage: {
        input_tokens: 17,
        output_tokens: 9,
        cached_tokens: 3,
        reasoning_tokens: 4,
      },
      requestId: 'req_demo_status',
      durationMs: 12.5,
      ok: true,
    })

    const status = buildDemoModelStatus(config, agent)
    const serialized = JSON.stringify(status)
    assert.equal(status.url, 'https://api.anthropic.test/v1/messages')
    assert.equal(status.observability.system, 'anthropic')
    assert.equal(status.observability.requestId, 'req_demo_status')
    assert.deepEqual(status.observability.usage, {
      input_tokens: 17,
      output_tokens: 9,
      cached_tokens: 3,
      reasoning_tokens: 4,
    })
    assert.doesNotMatch(serialized, new RegExp(secret))
    assert.doesNotMatch(serialized, new RegExp(opaque))

    assert.deepEqual(
      redactDemoContextJson('provider_state', {
        protocol: 'anthropic-messages',
        mode: 'full-history',
        replay: { payload: { blocks: [{ signature: opaque }] } },
      }),
      { protocol: 'anthropic-messages', mode: 'full-history', redacted: true },
    )
  })
})

test('server status endpoints expose protocol configuration without credentials', async () => {
  const credential = 'server-endpoint-credential-sentinel'
  const server = await startDemoServer({
    PROVIDER: 'anthropic',
    PROTOCOL: 'anthropic-messages',
    ANTHROPIC_API_KEY: credential,
    OPENAI_API_KEY: credential,
    ANTHROPIC_MODEL: 'claude-endpoint-test',
    ANTHROPIC_URL: `https://user:${credential}@api.anthropic.test/v1/messages?token=${credential}`,
    ANTHROPIC_BETA: 'beta-one,beta-two',
    ANTHROPIC_THINKING: 'enabled',
    ANTHROPIC_THINKING_BUDGET: '1024',
    ANTHROPIC_EFFORT: 'high',
    ANTHROPIC_MAX_TOKENS: '4096',
    ANTHROPIC_VISION: '1',
  })

  const browserResponse = await fetch(`${server.baseUrl}/browser`)
  assert.equal(browserResponse.status, 200)
  const browserHtml = await browserResponse.text()
  assert.match(browserHtml, /<script src="\.\/lib\/browser-model-config\.js"><\/script>/)
  assert.match(browserHtml, /<script src="\/bundle\.js"><\/script>/)

  const helperResponse = await fetch(`${server.baseUrl}/lib/browser-model-config.js`)
  assert.equal(helperResponse.status, 200)
  assert.match(helperResponse.headers.get('content-type'), /application\/javascript/)
  assert.match(await helperResponse.text(), /LllDemoBrowserModelConfig/)

  const bundleResponse = await fetch(`${server.baseUrl}/bundle.js`)
  assert.equal(bundleResponse.status, 200)
  assert.match(await bundleResponse.text(), /anthropic-dangerous-direct-browser-access/)

  const strategyResponse = await fetch(`${server.baseUrl}/strategy`)
  assert.equal(strategyResponse.status, 200)
  const strategy = await strategyResponse.json()
  assert.equal(strategy.provider, 'anthropic')
  assert.equal(strategy.protocol, 'anthropic-messages')
  assert.equal(strategy.model, 'claude-endpoint-test')
  assert.equal(strategy.modelConfig.url, 'https://api.anthropic.test/v1/messages')
  assert.deepEqual(strategy.modelConfig.anthropic, {
    version: '2026-10-21',
    beta: ['beta-one', 'beta-two'],
    thinking: { type: 'enabled', budget_tokens: 1024 },
  })
  assert.equal(strategy.modelConfig.maxOutputTokens, 4096)
  assert.equal(strategy.modelConfig.vision, true)
  assert.equal(strategy.modelConfig.reasoningEffort, 'high')
  assert.doesNotMatch(JSON.stringify(strategy), new RegExp(credential))

  const metrics = await (await fetch(`${server.baseUrl}/metrics`)).json()
  assert.equal(metrics.modelStatus.protocol, 'anthropic-messages')
  assert.equal(metrics.modelStatus.observability, null)
  assert.doesNotMatch(JSON.stringify(metrics), new RegExp(credential))

  const patchResponse = await fetch(`${server.baseUrl}/model-config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      config: {
        provider: 'anthropic',
        protocol: 'openai-chat-completions',
        model: 'independent-protocol-test',
        url: null,
        anthropicThinking: null,
        reasoningEffort: null,
        vision: false,
      },
    }),
  })
  assert.equal(patchResponse.status, 200)
  const patched = await patchResponse.json()
  assert.equal(patched.config.provider, 'anthropic')
  assert.equal(patched.config.protocol, 'openai-chat-completions')
  assert.equal(patched.config.model, 'independent-protocol-test')

  const responsesPatch = await fetch(`${server.baseUrl}/model-config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      config: {
        provider: 'openai',
        protocol: 'openai-responses',
        model: 'responses-patch-test',
        url: null,
        openaiResponsesStore: false,
        openaiResponsesInclude: 'reasoning.encrypted_content',
        openaiResponsesReasoningSummary: 'auto',
        anthropicThinking: null,
        reasoningEffort: null,
        vision: false,
      },
    }),
  })
  assert.equal(responsesPatch.status, 200)
  const responsesPatched = await responsesPatch.json()
  assert.equal(responsesPatched.config.provider, 'openai')
  assert.equal(responsesPatched.config.protocol, 'openai-responses')
  assert.equal(responsesPatched.config.model, 'responses-patch-test')
  assert.equal(responsesPatched.config.url, 'https://api.openai.com/v1/responses')
  assert.deepEqual(responsesPatched.config.responses, {
    store: false,
    include: ['reasoning.encrypted_content'],
    reasoningSummary: 'auto',
  })

  const resetResponse = await fetch(`${server.baseUrl}/reset`, { method: 'POST' })
  assert.equal(resetResponse.status, 200)
  assert.deepEqual(await resetResponse.json(), { ok: true })
  const afterReset = await (await fetch(`${server.baseUrl}/strategy`)).json()
  assert.equal(afterReset.protocol, 'openai-responses')
  assert.equal(afterReset.model, 'responses-patch-test')

  const rejected = await fetch(`${server.baseUrl}/model-config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: credential }),
  })
  assert.equal(rejected.status, 400)
  const rejectedBody = await rejected.text()
  assert.match(rejectedBody, /unsupported model config field: apiKey/)
  assert.doesNotMatch(rejectedBody, new RegExp(credential))
  assert.doesNotMatch(server.output(), new RegExp(credential))

  server.child.kill('SIGTERM')
  await once(server.child, 'exit')
  children.delete(server.child)
})
