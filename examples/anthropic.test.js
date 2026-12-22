// Feature: anthropic-messages-protocol, Task 16.2: real-provider example guard
// Validates: Requirements 13.7, 18.6, 18.7, 18.8, 18.20

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

const EXAMPLE_URL = new URL('./anthropic.js', import.meta.url)
const EXAMPLE_PATH = fileURLToPath(EXAMPLE_URL)
const SOURCE = await readFile(EXAMPLE_URL, 'utf8')
const LEADING_DOCUMENTATION = SOURCE.match(/^#![^\n]*\n\s*(\/\*[\s\S]*?\*\/)/)?.[1] ?? ''
const EXECUTABLE_SOURCE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '')

const DOCUMENTED_ENV = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_URL',
  'ANTHROPIC_VERSION',
  'ANTHROPIC_BETA',
  'ANTHROPIC_MAX_TOKENS',
  'ANTHROPIC_CONTEXT_WINDOW',
  'ANTHROPIC_EFFORT',
  'ANTHROPIC_THINKING',
  'ANTHROPIC_THINKING_BUDGET',
  'ANTHROPIC_VISION',
])

function sorted(values) {
  return [...values].sort()
}

function runWithoutRequiredConfig(overrides = {}) {
  const env = { ...process.env }
  delete env.ANTHROPIC_API_KEY
  delete env.ANTHROPIC_MODEL
  Object.assign(env, overrides)
  return spawnSync(process.execPath, [EXAMPLE_PATH], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env,
    encoding: 'utf8',
    timeout: 10_000,
  })
}

function outputOf(run) {
  return `${run.stdout ?? ''}\n${run.stderr ?? ''}`
}

describe('examples/anthropic.js real-provider structure guard', () => {
  it('reads credentials and configuration only from its documented Anthropic environment variables', () => {
    const documentedNames = new Set(
      [...LEADING_DOCUMENTATION.matchAll(/\bANTHROPIC_[A-Z0-9_]+\b/g)].map(match => match[0]),
    )
    assert.deepEqual(sorted(documentedNames), sorted(DOCUMENTED_ENV))

    const directNames = [...EXECUTABLE_SOURCE.matchAll(/process\.env\.([A-Z0-9_]+)/g)]
      .map(match => match[1])
    const helperNames = [...EXECUTABLE_SOURCE.matchAll(
      /(?:positiveInteger|booleanOption)\(\s*['"](ANTHROPIC_[A-Z0-9_]+)['"]/g,
    )].map(match => match[1])
    const referencedNames = new Set([...directNames, ...helperNames])
    assert.deepEqual(sorted(referencedNames), sorted(DOCUMENTED_ENV))

    const indexedAccesses = [...EXECUTABLE_SOURCE.matchAll(/process\.env\[([^\]]+)\]/g)]
      .map(match => match[1].trim())
    assert.deepEqual(indexedAccesses, ['name', 'name'], 'only typed option helpers may index process.env')

    const credentialVariables = [...referencedNames]
      .filter(name => /(?:API_KEY|SECRET|PASSWORD|CREDENTIAL)/.test(name))
    assert.deepEqual(credentialVariables, ['ANTHROPIC_API_KEY'])
    assert.doesNotMatch(SOURCE, /\b(?:OPENAI|DEEPSEEK|DASHSCOPE|QWEN|MOONSHOT|ZHIPU|XAI|GROK|LLM)_API_KEY\b/)
    assert.doesNotMatch(EXECUTABLE_SOURCE, /\b(?:dotenv|loadEnv|readFileSync|readFile)\b/)
  })

  it('has no hardcoded or fallback key/model and requires both explicit values', () => {
    assert.match(EXECUTABLE_SOURCE, /const apiKey = process\.env\.ANTHROPIC_API_KEY\s*\n/)
    assert.match(EXECUTABLE_SOURCE, /const model = process\.env\.ANTHROPIC_MODEL\s*\n/)
    assert.match(EXECUTABLE_SOURCE, /if \(!apiKey \|\| !model\) \{[\s\S]*?process\.exit\(1\)/)

    assert.doesNotMatch(EXECUTABLE_SOURCE, /const apiKey\s*=\s*process\.env\.ANTHROPIC_API_KEY\s*(?:\?\?|\|\|)/)
    assert.doesNotMatch(EXECUTABLE_SOURCE, /const model\s*=\s*process\.env\.ANTHROPIC_MODEL\s*(?:\?\?|\|\|)/)
    assert.doesNotMatch(EXECUTABLE_SOURCE, /\bapiKey\s*:\s*['"`]/)
    assert.doesNotMatch(EXECUTABLE_SOURCE, /['"`]sk-(?:ant-|proj-)?[A-Za-z0-9_-]+/)
    assert.doesNotMatch(EXECUTABLE_SOURCE, /\bmodel\s*:\s*['"`](?:claude|anthropic)[^'"`]*['"`]/i)
  })

  it('uses only public Agent APIs and contains no fetch/model stub or scripted response queue', () => {
    const importSources = [...SOURCE.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)]
      .map(match => match[1])
    assert.deepEqual(importSources, [
      'node:fs/promises',
      'node:os',
      'node:path',
      '../src/index.js',
      '../demo/lib/png.js',
    ])
    assert.equal(
      importSources.filter(source => source.startsWith('../src/')).every(source => source === '../src/index.js'),
      true,
    )

    for (const pattern of [
      /\b(?:invokeModel|iterateModel|syncChat|streamChat|streamChatIter)\b/,
      /\b(?:resolveProtocolAdapter|createModelRequest|decodeAnthropicResponse|encodeAnthropicRequest)\b/,
      /protocols\/anthropic|model-io\/|__fixtures__/,
      /\b(?:globalThis|global)\.fetch\s*=/,
      /\bfetch\s*=\s*(?:async\s*)?\(/,
      /\bnew\s+Response\b|\bResponse\.json\b|\bReadableStream\b/,
      /\b(?:mock|stub|fake)(?:Fetch|Model|Provider|Llm|LLM|Response)\b/i,
      /\b(?:response|completion|message)(?:Queue|Script)\b/i,
    ]) {
      assert.doesNotMatch(EXECUTABLE_SOURCE, pattern)
    }
  })

  it('configures real Anthropic Messages Agents through the public constructor', () => {
    assert.match(EXECUTABLE_SOURCE, /provider:\s*['"]anthropic['"]/)
    assert.match(EXECUTABLE_SOURCE, /protocol:\s*ANTHROPIC_MESSAGES_PROTOCOL/)
    assert.match(EXECUTABLE_SOURCE, /apiKey:\s*CONFIG\.apiKey/)
    assert.match(EXECUTABLE_SOURCE, /model:\s*CONFIG\.model/)
    assert.match(EXECUTABLE_SOURCE, /anthropicVersion:\s*CONFIG\.version/)
    assert.match(EXECUTABLE_SOURCE, /anthropicThinking:\s*CONFIG\.thinking/)
    assert.match(EXECUTABLE_SOURCE, /context:\s*\{[\s\S]*?maxOutputTokens:\s*CONFIG\.maxOutputTokens/)
    assert.ok(
      [...EXECUTABLE_SOURCE.matchAll(/new Agent\(commonAgentOptions\(/g)].length >= 2,
      'main and vision paths must both construct real-provider Agents',
    )
    assert.doesNotMatch(EXECUTABLE_SOURCE, /\bregisterProvider\s*\(/)
  })

  it('contains structural evidence for the required comprehensive scenario', () => {
    const requiredEvidence = [
      ['stream', /for await \(const event of agent\.stream\(/],
      ['sync', /await agent\.chat\(/],
      ['system prompt', /systemPrompt[\s\S]*?new Agent\(commonAgentOptions\(\{[\s\S]*?systemPrompt/],
      ['tool definition and execution', /defineTool\(\{[\s\S]*?execute:\s*async[\s\S]*?tool_start[\s\S]*?tool_end/],
      ['tool result in memory', /message\.role === ['"]tool['"][\s\S]*?message\.name === loadInvoice\.name/],
      ['cross-turn memory', /historyLengthBefore[\s\S]*?await agent\.chat\([\s\S]*?secondHistory\.slice\(0, historyLengthBefore\)/],
      ['normalized usage', /usageIsNormalized\(firstRun\?\.usage\)[\s\S]*?usageIsNormalized\(session\.usage\)/],
      ['telemetry', /agent\.on\(['"]llm\.call['"], event => telemetry\.push\(event\)\)/],
      ['request id', /event\[['"]gen_ai\.response\.request_id['"]\][\s\S]*?requestIds\(mainLlmCalls\(telemetry\)\)/],
      ['vision success or explicit rejection', /imagePart\(squaresPng\(squareCount\)\)[\s\S]*?UnsupportedContentError[\s\S]*?vision_disabled/],
      ['thinking replay or explicit omission', /replayBlocks[\s\S]*?isPreservedThinking[\s\S]*?reasoningText[\s\S]*?thinking capability 路径被显式省略或禁用/],
    ]
    for (const [label, pattern] of requiredEvidence) {
      assert.match(EXECUTABLE_SOURCE, pattern, `missing structural evidence: ${label}`)
    }

    const existingCapabilities = [
      /enableIntentRecognition:\s*true[\s\S]*?event\.type === ['"]intent['"]/.test(EXECUTABLE_SOURCE),
      /spill:\s*\{\s*maxToolResultBytes:\s*SPILL_CAP,\s*store:\s*spillStore\s*\}[\s\S]*?spill_read[\s\S]*?spill_search/.test(EXECUTABLE_SOURCE),
    ].filter(Boolean)
    assert.ok(existingCapabilities.length >= 2, 'example must combine at least two existing capabilities')
  })

  it('keeps missing-key and missing-model paths explicit, offline, and nonzero', () => {
    const secretSentinel = 'task-16-2-key-must-not-be-printed'
    const cases = [
      runWithoutRequiredConfig(),
      runWithoutRequiredConfig({ ANTHROPIC_MODEL: 'task-16-2-model-not-called' }),
      runWithoutRequiredConfig({ ANTHROPIC_API_KEY: secretSentinel }),
    ]

    for (const run of cases) {
      assert.equal(run.signal, null)
      assert.equal(run.status, 1)
      assert.match(outputOf(run), /ANTHROPIC_API_KEY=.*ANTHROPIC_MODEL=/s)
    }
    assert.doesNotMatch(outputOf(cases[2]), new RegExp(secretSentinel))
  })

  it('wires caught errors and every failed mechanism assertion to a nonzero exit', () => {
    assert.match(EXECUTABLE_SOURCE, /catch \(error\) \{[\s\S]*?checks\.push\(\{[\s\S]*?ok:\s*false/)
    assert.match(EXECUTABLE_SOURCE, /const failed = checks\.filter\(check => !check\.ok\)/)
    assert.match(
      EXECUTABLE_SOURCE,
      /if \(failed\.length > 0\) \{[\s\S]*?process\.exitCode = 1[\s\S]*?\} else \{/,
    )
    assert.doesNotMatch(EXECUTABLE_SOURCE, /process\.exitCode\s*=\s*0|process\.exit\(0\)/)
  })
})
