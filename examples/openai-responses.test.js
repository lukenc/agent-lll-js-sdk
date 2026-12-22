// Real-provider structure guard for examples/openai-responses.js

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

const EXAMPLE_URL = new URL('./openai-responses.js', import.meta.url)
const EXAMPLE_PATH = fileURLToPath(EXAMPLE_URL)
const SOURCE = await readFile(EXAMPLE_URL, 'utf8')
const LEADING_DOCUMENTATION = SOURCE.match(/^#![^\n]*\n\s*(\/\*[\s\S]*?\*\/)/)?.[1] ?? ''
const EXECUTABLE_SOURCE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '')

const DOCUMENTED_ENV = new Set([
  'OPENAI_RESPONSES_API_KEY',
  'OPENAI_RESPONSES_MODEL',
  'OPENAI_RESPONSES_URL',
  'OPENAI_RESPONSES_EFFORT',
  'OPENAI_RESPONSES_STORE',
  'OPENAI_RESPONSES_INCLUDE',
  'OPENAI_RESPONSES_REASONING_SUMMARY',
  'OPENAI_RESPONSES_MAX_TOKENS',
  'OPENAI_RESPONSES_CONTEXT_WINDOW',
  'OPENAI_RESPONSES_VISION',
  'OPENAI_RESPONSES_SERVER_TOOL',
])

function sorted(values) {
  return [...values].sort()
}

function runWithoutRequiredConfig(overrides = {}) {
  const env = { ...process.env }
  delete env.OPENAI_RESPONSES_API_KEY
  delete env.OPENAI_RESPONSES_MODEL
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

describe('examples/openai-responses.js real-provider structure guard', () => {
  it('reads credentials and configuration only from its documented Responses environment variables', () => {
    const documentedNames = new Set(
      [...LEADING_DOCUMENTATION.matchAll(/\bOPENAI_RESPONSES_[A-Z0-9_]+\b/g)].map(match => match[0]),
    )
    assert.deepEqual(sorted(documentedNames), sorted(DOCUMENTED_ENV))

    const directNames = [...EXECUTABLE_SOURCE.matchAll(/process\.env\.([A-Z0-9_]+)/g)]
      .map(match => match[1])
    const helperNames = [...EXECUTABLE_SOURCE.matchAll(
      /(?:positiveInteger|booleanOption)\(\s*['"](OPENAI_RESPONSES_[A-Z0-9_]+)['"]/g,
    )].map(match => match[1])
    const referencedNames = new Set([...directNames, ...helperNames])
    assert.deepEqual(sorted(referencedNames), sorted(DOCUMENTED_ENV))

    const indexedAccesses = [...EXECUTABLE_SOURCE.matchAll(/process\.env\[([^\]]+)\]/g)]
      .map(match => match[1].trim())
    assert.deepEqual(indexedAccesses, ['name', 'name'], 'only typed option helpers may index process.env')

    const credentialVariables = [...referencedNames]
      .filter(name => /(?:API_KEY|SECRET|PASSWORD|CREDENTIAL)/.test(name))
    assert.deepEqual(credentialVariables, ['OPENAI_RESPONSES_API_KEY'])
    assert.doesNotMatch(SOURCE, /\b(?:ANTHROPIC|DEEPSEEK|DASHSCOPE|QWEN|MOONSHOT|ZHIPU|XAI|GROK|LLM)_API_KEY\b/)
    assert.doesNotMatch(EXECUTABLE_SOURCE, /\b(?:dotenv|loadEnv|readFileSync|readFile)\b/)
  })

  it('has no hardcoded or fallback key/model and requires both explicit values', () => {
    assert.match(EXECUTABLE_SOURCE, /const apiKey = process\.env\.OPENAI_RESPONSES_API_KEY\s*\n/)
    assert.match(EXECUTABLE_SOURCE, /const model = process\.env\.OPENAI_RESPONSES_MODEL\s*\n/)
    assert.match(EXECUTABLE_SOURCE, /if \(!apiKey \|\| !model\) \{[\s\S]*?process\.exit\(1\)/)

    assert.doesNotMatch(EXECUTABLE_SOURCE, /const apiKey\s*=\s*process\.env\.OPENAI_RESPONSES_API_KEY\s*(?:\?\?|\|\|)/)
    assert.doesNotMatch(EXECUTABLE_SOURCE, /const model\s*=\s*process\.env\.OPENAI_RESPONSES_MODEL\s*(?:\?\?|\|\|)/)
    assert.doesNotMatch(EXECUTABLE_SOURCE, /\bapiKey\s*:\s*['"`]/)
    assert.doesNotMatch(EXECUTABLE_SOURCE, /['"`]sk-(?:ant-|proj-)?[A-Za-z0-9_-]+/)
    assert.doesNotMatch(EXECUTABLE_SOURCE, /\bmodel\s*:\s*['"`](?:gpt|o[0-9])[^'"`]*['"`]/i)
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
      /\b(?:resolveProtocolAdapter|createModelRequest|decodeOpenAIResponsesResponse|encodeOpenAIResponsesRequest)\b/,
      /protocols\/openai-responses|model-io\/|__fixtures__/,
      /\b(?:globalThis|global)\.fetch\s*=/,
      /\bfetch\s*=\s*(?:async\s*)?\(/,
      /\bnew\s+Response\b|\bResponse\.json\b|\bReadableStream\b/,
      /\b(?:mock|stub|fake)(?:Fetch|Model|Provider|Llm|LLM|Response)\b/i,
      /\b(?:response|completion|message)(?:Queue|Script)\b/i,
    ]) {
      assert.doesNotMatch(EXECUTABLE_SOURCE, pattern)
    }
  })

  it('configures real Responses Agents through the public constructor', () => {
    assert.match(EXECUTABLE_SOURCE, /provider:\s*['"]openai-responses['"]/)
    assert.match(EXECUTABLE_SOURCE, /protocol:\s*OPENAI_RESPONSES_PROTOCOL/)
    assert.match(EXECUTABLE_SOURCE, /protocolOptions:\s*responseOptions\(/)
    assert.match(EXECUTABLE_SOURCE, /new Agent\(/)
    assert.match(EXECUTABLE_SOURCE, /\.stream\(/)
    assert.match(EXECUTABLE_SOURCE, /\.chat\(/)
    assert.match(EXECUTABLE_SOURCE, /process\.exitCode = 1/)
  })

  it('fails clearly without credentials or model instead of falling back to a fake provider', () => {
    const missingBoth = runWithoutRequiredConfig()
    assert.notEqual(missingBoth.status, 0)
    assert.match(outputOf(missingBoth), /OPENAI_RESPONSES_API_KEY/)
    assert.match(outputOf(missingBoth), /OPENAI_RESPONSES_MODEL/)

    const missingModel = runWithoutRequiredConfig({ OPENAI_RESPONSES_API_KEY: 'test-key' })
    assert.notEqual(missingModel.status, 0)
    assert.match(outputOf(missingModel), /OPENAI_RESPONSES_MODEL/)

    const missingKey = runWithoutRequiredConfig({ OPENAI_RESPONSES_MODEL: 'test-model' })
    assert.notEqual(missingKey.status, 0)
    assert.match(outputOf(missingKey), /OPENAI_RESPONSES_API_KEY/)
  })
})
