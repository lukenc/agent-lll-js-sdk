import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const html = await readFile(new URL('./index.html', import.meta.url), 'utf8')
const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
const script = inlineScripts.at(-1)?.[1] ?? ''

// Validates Requirements 13.6, 18.9, 18.13–18.15.
test('server demo page has valid inline JavaScript and unique DOM ids', () => {
  assert.doesNotThrow(() => new Function(script))
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1])
  assert.equal(new Set(ids).size, ids.length, 'DOM ids must remain unique')
})

test('server model controls keep provider and protocol independent with OpenAI defaults', () => {
  assert.match(html, /id="modelProvider"[^>]*value="openai"/)
  assert.match(html, /id="modelProtocol"[^>]*value="openai-chat-completions"/)
  assert.match(html, /<sl-option value="anthropic">Anthropic<\/sl-option>/)
  assert.match(html, /<sl-option value="anthropic-messages">Anthropic Messages<\/sl-option>/)
  assert.match(script, /provider: 'openai',[\s\S]*protocol: 'openai-chat-completions'/)
  assert.match(script, /fetch\('\/model-config', \{[\s\S]*body: JSON\.stringify\(\{ config: patch \}\)/)
  assert.match(script, /provider !== serverInfo\.provider[\s\S]*url: null/)
})

test('server page exposes only credential-free Anthropic controls', () => {
  for (const id of [
    'modelName',
    'anthropicVersion',
    'anthropicBeta',
    'anthropicThinking',
    'anthropicThinkingBudget',
    'reasoningEffort',
    'maxOutputTokens',
    'modelVision',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`))
  }
  const markup = html.slice(0, html.lastIndexOf('<script>'))
  assert.doesNotMatch(markup, /<(?:sl-input|input)[^>]+(?:api.?key|password|secret)/i)
  assert.doesNotMatch(script, /sessionStorage|localStorage/)
  assert.doesNotMatch(script, /body:\s*JSON\.stringify\([^\n]*(?:api.?key|password|secret)/i)
})

test('server page renders protocol, normalized usage, request id, and safe failures', () => {
  for (const id of ['oProtocol', 'oSystem', 'oInput', 'oOutput', 'oCached', 'oReasoning', 'oRequest', 'oError']) {
    assert.match(html, new RegExp(`id="${id}"`))
  }
  assert.match(html, /id="modelObserve" aria-live="polite"/)
  assert.match(html, /id="oError" role="alert"/)
  assert.match(script, /case 'model_status':/)
  assert.match(script, /renderTelemetry\(event\.name, event\.payload, event\.modelCall\)/)
  assert.match(script, /safeTelemetryError\(error\)/)
})

test('server page retains existing chat, strategy, reset, ask, MCP, and context paths', () => {
  for (const path of ['/chat', '/strategy', '/reset', '/answer', '/mcp-config', '/mcp-interactions', '/context', '/agents']) {
    assert.ok(script.includes(`'${path}'`) || script.includes(`\`${path}`), `missing ${path}`)
  }
  for (const fn of ['send', 'switchStrategy', 'resetChat', 'submitAnswer', 'renderMcpPanel', 'renderContextSnapshot', 'renderSubagents']) {
    assert.match(script, new RegExp(`function ${fn}\\b`))
  }
})
