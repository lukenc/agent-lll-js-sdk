import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const [server, browser] = await Promise.all([
  readFile(new URL('./server.js', import.meta.url), 'utf8'),
  readFile(new URL('./browser.html', import.meta.url), 'utf8'),
])

// Validates Requirements 13.7, 18.12–18.13, and 18.22.
test('server Agent rebuilds preserve shared MCP, META tools, context, spill, and ask wiring', () => {
  assert.match(server, /provider:\s*config\.provider,[\s\S]*protocol:\s*config\.protocol,/)
  assert.match(server, /mcpServers:\s*mcpHost\.manager/)
  assert.match(server, /context:\s*contextOptionsFor\(config\)/)
  assert.match(server, /spill:\s*\{[\s\S]*maxToolResultBytes:\s*SPILL_MAX_BYTES/)

  assert.match(server, /const META_TOOL_NAMES = new Set\(\[\.\.\.SUBAGENT_TOOL_NAMES, 'ask_user', 'skill', 'spill_read', 'spill_search'\]\)/)
  assert.match(server, /META_TOOL_NAMES\.has\(t\.name\)/)

  const resetBlock = server.slice(
    server.indexOf("req.method === 'POST' && req.url === '/reset'"),
    server.indexOf('// 切换执行策略。'),
  )
  assert.match(resetBlock, /agent\?\.reset\(\)[\s\S]*agent = createAgent\(currentStrategy\)/)
  assert.doesNotMatch(resetBlock, /createMcpHost|mcpHost\s*=/)

  assert.match(server, /pendingQuestions\?\.\(\)/)
  assert.match(server, /agent\.answerQuestion\(askId/)
  assert.match(server, /agent\.cancelQuestion\(askId/)
})

// Validates Requirements 13.2, 13.7, 18.10–18.13, 18.15, and 18.22.
test('browser Agent preserves session-only keys, IndexedDB spill, META tools, ask, and observability', () => {
  assert.match(browser, /protocol:\s*BrowserModelConfig\.OPENAI_PROTOCOL/)
  assert.match(browser, /var SECRET_FIELDS = \{ apiKey: 'apikey', simpleApiKey: 'simpleApiKey' \}/)
  assert.match(browser, /sessionStorage:\s*sessionStorage/)
  assert.match(browser, /applied = BrowserModelConfig\.publicSettings\(form, Object\.keys\(SECRET_FIELDS\)\)/)

  assert.match(browser, /createIndexedDBAuthStorage/)
  assert.match(browser, /agentOpts\.spill = \{[\s\S]*maxToolResultBytes:\s*1200/)
  assert.match(browser, /context:\s*Object\.assign\(/)
  assert.match(browser, /var META_TOOL_NAMES = \{ skill: 1, skill_resource: 1, ask_user: 1, spill_read: 1, spill_search: 1 \}/)
  assert.match(browser, /SUBAGENT_TOOL_NAMES\.forEach\(function\(n\) \{ META_TOOL_NAMES\[n\] = 1 \}\)/)
  assert.match(browser, /name:\s*'ask_user'/)
  assert.match(browser, /onAskUser:\s*function/)

  for (const field of [
    'gen_ai.usage.input_tokens',
    'gen_ai.usage.output_tokens',
    'gen_ai.usage.cached_tokens',
    'gen_ai.usage.reasoning_tokens',
    'gen_ai.response.request_id',
  ]) {
    assert.ok(browser.includes(field), `missing browser telemetry field: ${field}`)
  }
})

// Existing routes are part of the demo integration contract and must survive model UI changes.
test('server retains existing demo endpoints', () => {
  const routes = new Set([
    ...[...server.matchAll(/req\.url\s*===\s*'([^']+)'/g)].map(match => match[1]),
    ...[...server.matchAll(/req\.url\.startsWith\('([^']+)'\)/g)].map(match => match[1]),
  ])
  for (const route of [
    '/', '/index.html', '/browser', '/lib/browser-model-config.js', '/bundle.js',
    '/chat', '/context', '/agents', '/questions', '/answer', '/reset', '/strategy',
    '/model-config', '/reasoning', '/metrics',
    '/mcp-config', '/mcp-servers', '/mcp-remove', '/mcp-sample-config',
    '/mcp-interactions', '/mcp-respond', '/mcp-oauth/callback', '/mcp-status',
    '/mcp-connect', '/mcp-disconnect', '/mcp-tools', '/mcp-call',
    '/skills-status', '/skill-source/manifest.json', '/skill-source/skills/',
  ]) {
    assert.ok(routes.has(route), `missing demo endpoint: ${route}`)
  }
})
