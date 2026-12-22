// Feature: mcp-client-integration, Task 16.3: regression SMOKE test for src/index.js exports
//
// Asserts that:
//   - All existing symbols exported before this feature landed are still exported (Req 9.4).
//   - All new MCP-related symbols (Task 16.2 / 7.1) are exported and have the right shape.
//   - All new BASE_TOOLS CRUD symbols (Task 19.5) are exported with reference identity
//     preserved across the re-export chain (pkg.X === toolFilter.X).
//
// Requirements: 9.4 (plus 10.1-10.4 indirectly via the error-class checks,
// and 11.1 via the BASE_TOOLS CRUD reference identity check).

import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { readFile } from 'node:fs/promises'
import * as pkg from './index.js'
import * as filterMod from './tool-filter.js'
import * as protocols from './protocols/index.js'

const EXISTING_SYMBOLS = [
  'Agent',
  'defineTool', 'formatToolsForOpenAI', 'parseToolCalls', 'formatToolResult',
  'SlidingWindowMemory', 'SummarizingMemory', 'TokenAwareMemory',
  'resolveProviderUrl', 'registerProvider',
  'IntentRecognizer', 'defaultIntentResult',
  'ToolFilter', 'BASE_TOOLS',
  'KnowledgeBase', 'createKnowledgeEntry',
  'ContextManager', 'defaultTokenBudget', 'estimateTokens',
  'streamChat', 'syncChat', 'streamChatIter', 'LlmApiError', 'withRetry',
  'PlanAndExecuteStrategy', 'PlanStep', 'StepStatus', 'parsePlan',
  'TelemetryBus', 'newTraceId', 'newSpanId', 'childContext', 'extractUsage', 'utf8ByteLength',
]

const NEW_MCP_SYMBOLS = [
  'createMCPClient', 'registerTransport', 'MCP_Client',
  'UnsupportedTransportError', 'MCPClosedError', 'MCPRequestError', 'MCPProtocolError',
  'MCP_TOOL_METADATA_KEYS', 'attachMcpToolMetadata', 'describeMcpToolForModel',
  'formatMcpToolSummary', 'readMcpToolMetadata', 'serializeMcpToolForBrowser',
  'summarizeMcpOutputSchema',
]

const NEW_BASE_TOOLS_SYMBOLS = [
  'INITIAL_BASE_TOOLS',
  'registerBaseTool', 'unregisterBaseTool',
  'setBaseTools', 'clearBaseTools', 'resetBaseTools',
  'isBaseTool', 'getBaseTools',
]

test('[SMOKE] src/index.js — all existing symbols still exported (Req 9.4)', () => {
  for (const sym of EXISTING_SYMBOLS) {
    assert.notEqual(
      typeof pkg[sym], 'undefined',
      `missing existing export: ${sym}`
    )
  }
})

test('[SMOKE] src/index.js — new MCP symbols exported', () => {
  for (const sym of NEW_MCP_SYMBOLS) {
    assert.notEqual(
      typeof pkg[sym], 'undefined',
      `missing new MCP export: ${sym}`
    )
  }
  assert.equal(typeof pkg.createMCPClient, 'function', 'createMCPClient should be a function')
  assert.equal(typeof pkg.registerTransport, 'function', 'registerTransport should be a function')
})

test('[SMOKE] MCP error classes are Error subclasses with expected fields', () => {
  const u = new pkg.UnsupportedTransportError('foo', ['stdio', 'http'])
  assert.ok(u instanceof Error)
  assert.ok(u.message.includes('foo'), 'UnsupportedTransportError.message should contain requested name')

  const c = new pkg.MCPClosedError()
  assert.ok(c instanceof Error)

  const r = new pkg.MCPRequestError('tools/call timed out', { code: -32000, toolName: 'echo' })
  assert.ok(r instanceof Error)
  assert.equal(r.code, -32000)
  assert.equal(r.toolName, 'echo')

  const p = new pkg.MCPProtocolError('bad frame', { kind: 'malformed_frame' })
  assert.ok(p instanceof Error)
  assert.equal(p.kind, 'malformed_frame')
})

test('[SMOKE] BASE_TOOLS CRUD exports are present and share reference identity with tool-filter.js', () => {
  for (const sym of NEW_BASE_TOOLS_SYMBOLS) {
    assert.notEqual(
      typeof pkg[sym], 'undefined',
      `missing new BASE_TOOLS CRUD export: ${sym}`
    )
  }
  // Reference identity — the exports from src/index.js must be the same
  // bindings as tool-filter.js, guaranteeing transparent re-export semantics
  // (so tests / consumers can rely on live mutations being visible everywhere).
  assert.equal(pkg.BASE_TOOLS, filterMod.BASE_TOOLS, 'BASE_TOOLS must be the same Set reference')
  for (const sym of NEW_BASE_TOOLS_SYMBOLS) {
    assert.equal(
      pkg[sym], filterMod[sym],
      `${sym} should be the same reference as exported from tool-filter.js`
    )
  }
})

test('[SMOKE] INITIAL_BASE_TOOLS is a frozen array of exactly 6 initial names', () => {
  assert.ok(Array.isArray(pkg.INITIAL_BASE_TOOLS), 'INITIAL_BASE_TOOLS must be an array')
  assert.equal(pkg.INITIAL_BASE_TOOLS.length, 6)
  assert.ok(Object.isFrozen(pkg.INITIAL_BASE_TOOLS), 'INITIAL_BASE_TOOLS must be Object.frozen')
  const expected = ['keyword_search', 'read_file', 'write_file', 'shell_exec', 'project_tree', 'ask_user']
  assert.deepEqual(
    [...pkg.INITIAL_BASE_TOOLS].sort(),
    expected.sort(),
    'INITIAL_BASE_TOOLS must contain exactly the 6 documented names'
  )
})

test('[SMOKE] src/index.js — runtime history and memory policy APIs exported', () => {
  for (const name of [
    'RuntimeHistory',
    'SlidingWindowPolicy',
    'TokenBudgetPolicy',
    'SummaryPolicy',
    'estimateMessageTokens',
  ]) {
    assert.ok(name in pkg, `${name} should be exported`)
  }
})

const NEW_MULTIMODAL_SYMBOLS = [
  'imagePart', 'contentResult', 'isContentResult', 'contentText',
  'UnsupportedContentError', 'InvalidContentError',
]

test('[SMOKE] src/index.js — multimodal symbols exported', () => {
  for (const sym of NEW_MULTIMODAL_SYMBOLS) {
    assert.notEqual(typeof pkg[sym], 'undefined', `missing multimodal export: ${sym}`)
  }
  assert.ok(new pkg.UnsupportedContentError({ code: 'vision_disabled' }) instanceof Error)
  assert.ok(new pkg.InvalidContentError({ code: 'bad_part_type', partIndex: 0 }) instanceof Error)
})

const PUBLIC_PROTOCOL_SYMBOLS = [
  'OPENAI_CHAT_COMPLETIONS_PROTOCOL',
  'ANTHROPIC_MESSAGES_PROTOCOL',
  'OPENAI_RESPONSES_PROTOCOL',
  'DEFAULT_ANTHROPIC_VERSION',
  'LLM_PROTOCOLS',
  'LlmProtocolAdaptationError',
]

const INTERNAL_PROTOCOL_SYMBOLS = [
  // Closed registry and target/capability helpers.
  'normalizeProtocol',
  'resolveProtocolAdapter',
  'registerProtocol',
  'registerProtocolAdapter',
  'createMainProtocolTarget',
  'deriveSidecarProtocolTarget',
  'deriveSubagentProtocolTarget',
  'deriveMcpSamplingProtocolTarget',
  'defineAdapterCapabilities',
  'preflightAdapterCapabilities',
  // Built-in adapters, wire codecs, stream implementations, and test seams.
  'openAIChatCompletionsAdapter',
  'createAnthropicMessagesAdapter',
  'prepareOpenAIModelRequest',
  'prepareAnthropicModelRequest',
  'encodeAnthropicRequest',
  'encodeAnthropicEntries',
  'encodeAnthropicTools',
  'decodeAnthropicResponse',
  'decodeAnthropicSseFrames',
  'parseAnthropicSseFrame',
  'AnthropicNamedSseDecoder',
  'AnthropicStreamAccumulator',
  'OpenAIModelStreamAccumulator',
  'invokeModel',
  'iterateModel',
  'installTestProtocolAdapter',
  // Protocol-neutral model I/O and ProviderState remain internal contracts.
  'createModelRequest',
  'createModelTurnResult',
  'createNormalizedToolCall',
  'createProviderState',
  'cloneProviderState',
  'getProviderStateRouting',
  'attachProviderState',
  'readProviderState',
  'describeProviderBindings',
  'validateProviderReplay',
  'DEFAULT_ANTHROPIC_MAX_TOKENS',
  'stableJsonStringify',
]

test('[SMOKE] src/index.js — stable protocol API is re-exported with binding identity', () => {
  for (const name of PUBLIC_PROTOCOL_SYMBOLS) {
    assert.notEqual(typeof pkg[name], 'undefined', `missing protocol export: ${name}`)
    assert.equal(pkg[name], protocols[name], `${name} must preserve re-export binding identity`)
  }

  assert.equal(pkg.OPENAI_CHAT_COMPLETIONS_PROTOCOL, 'openai-chat-completions')
  assert.equal(pkg.ANTHROPIC_MESSAGES_PROTOCOL, 'anthropic-messages')
  assert.equal(pkg.OPENAI_RESPONSES_PROTOCOL, 'openai-responses')
  assert.equal(pkg.DEFAULT_ANTHROPIC_VERSION, '2026-10-21')
  assert.deepEqual(pkg.LLM_PROTOCOLS, [
    pkg.OPENAI_CHAT_COMPLETIONS_PROTOCOL,
    pkg.ANTHROPIC_MESSAGES_PROTOCOL,
    pkg.OPENAI_RESPONSES_PROTOCOL,
  ])
  assert.ok(Object.isFrozen(pkg.LLM_PROTOCOLS), 'LLM_PROTOCOLS must be frozen')
  assert.ok(new pkg.LlmProtocolAdaptationError('safe') instanceof Error)

  const reExportedProtocolBarrelNames = Object.keys(protocols)
    .filter(name => Object.hasOwn(pkg, name))
    .sort()
  assert.deepEqual(
    reExportedProtocolBarrelNames,
    [...PUBLIC_PROTOCOL_SYMBOLS].sort(),
    'src/index.js must expose only the spec-defined protocol barrel surface',
  )
})

test('[SMOKE] src/index.js — protocol internals and test seams remain private', () => {
  for (const name of INTERNAL_PROTOCOL_SYMBOLS) {
    assert.equal(pkg[name], undefined, `private protocol symbol leaked from src/index.js: ${name}`)
  }
})

test('[SMOKE] registerProvider remains URL-only and cannot mutate protocol selection', () => {
  const name = 'task-15-1-url-only-provider'
  const url = 'https://task-15-1.invalid/v1/chat/completions'
  const protocolsBefore = [...pkg.LLM_PROTOCOLS]

  pkg.registerProvider(name, {
    url,
    protocol: 'openai-responses-preview',
    adapter: { unsafe: true },
  })

  assert.equal(pkg.resolveProviderUrl(name), url)
  assert.deepEqual(pkg.LLM_PROTOCOLS, protocolsBefore)
  assert.equal(pkg.LLM_PROTOCOLS.includes('openai-responses-preview'), false)
})

test('[SMOKE] package manifest has no runtime dependencies', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.deepEqual(manifest.dependencies ?? {}, {})
})