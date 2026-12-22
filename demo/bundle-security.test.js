import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { test } from 'node:test'

const bundleUrl = new URL('../dist/lll-web-agent.js', import.meta.url)

// Validates Requirements 13.2–13.5, 13.7, 18.11, and 18.16.
test('browser bundle exists and keeps Node, test seams, and credentials out', async () => {
  const [info, bundle, manifestText] = await Promise.all([
    stat(bundleUrl),
    readFile(bundleUrl, 'utf8'),
    readFile(new URL('../package.json', import.meta.url), 'utf8'),
  ])
  const manifest = JSON.parse(manifestText)

  assert.equal(info.isFile(), true)
  assert.ok(info.size > 0, 'dist/lll-web-agent.js must not be empty')
  assert.deepEqual(manifest.dependencies ?? {}, {}, 'browser protocol support must add no runtime dependency')

  // Dynamic Node fallbacks are permitted by AGENTS.md; browser output must not contain a
  // statically loaded Node built-in that executes during bundle initialization.
  assert.doesNotMatch(bundle, /(?:^|\n)\s*import\s+(?!\()[^\n;]*["']node:/m)
  assert.doesNotMatch(bundle, /(?:^|\n)\s*export\s+[^\n;]*\sfrom\s+["']node:/m)
  assert.doesNotMatch(bundle, /\b(?:require|__require)\s*\(\s*["']node:/)

  assert.match(bundle, /anthropic-dangerous-direct-browser-access/)
  assert.match(bundle, /openai-chat-completions/)
  assert.match(bundle, /anthropic-messages/)

  for (const testOnly of [
    'extension-seam-fixture',
    'fixture_protocol',
    'extension-seam-loader',
    'sk-openai-golden',
    'fixture-key',
    '__fixtures__',
  ]) {
    assert.equal(bundle.includes(testOnly), false, `test-only bundle leak: ${testOnly}`)
  }

  for (const sentinel of [
    'sk-ant-session-only-sentinel',
    'server-endpoint-credential-sentinel',
    'credential-only-used-outside-config',
    'opaque-thinking-signature-must-not-appear',
  ]) {
    assert.equal(bundle.includes(sentinel), false, `test credential leaked into bundle: ${sentinel}`)
  }
  assert.doesNotMatch(bundle, /\bsk-ant-[A-Za-z0-9_-]{12,}\b/)
  assert.doesNotMatch(bundle, /\bsk-(?:proj|live)-[A-Za-z0-9_-]{12,}\b/)

  for (const name of [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'DEEPSEEK_API_KEY',
    'DASHSCOPE_API_KEY',
    'QWEN_API_KEY',
    'LLM_API_KEY',
  ]) {
    const credential = process.env[name]
    if (typeof credential === 'string' && credential.length >= 12) {
      assert.equal(bundle.includes(credential), false, `${name} value leaked into browser bundle`)
    }
  }
})
