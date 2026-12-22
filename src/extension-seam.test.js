import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { describe, it } from 'node:test'

import {
  LLM_PROTOCOLS,
  normalizeProtocol,
  resolveProtocolAdapter,
} from './protocols/index.js'
import {
  EXTENSION_SEAM_PROTOCOL,
  extensionSeamAdapter,
} from './__fixtures__/extension-seam-adapter.js'

const execFileAsync = promisify(execFile)

const CONTROL_FLOW_MODULES = Object.freeze([
  { path: './agent.js', surface: 'Agent and summarizer' },
  { path: './plan-and-execute.js', surface: 'Plan-and-Execute' },
  { path: './intent-recognizer.js', surface: 'intent sidecar' },
  { path: './skills/filter.js', surface: 'skill-filter sidecar' },
  { path: './agents/models.js', surface: 'subagent model resolution' },
  { path: './agents/runner.js', surface: 'subagent runner' },
  { path: './agents/runtime.js', surface: 'subagent runtime' },
  // MCP itself defines tool_use/tool_result semantic blocks. Those two names
  // are allowed here; supplier headers, lifecycle names, replay internals, and
  // response fields remain forbidden exactly as on every other surface.
  { path: './mcp/sampling.js', surface: 'MCP sampling', allowsMcpToolBlocks: true },
])

const COMMON_FORBIDDEN_WIRE_PATTERNS = Object.freeze([
  { label: 'OpenAI choices response parsing', pattern: /\bchoices\b/ },
  {
    label: 'Anthropic named event or content-block parsing',
    pattern: /\b(?:message_start|message_delta|message_stop|content_block_start|content_block_delta|content_block_stop|thinking_delta|signature_delta|input_json_delta|redacted_thinking|stop_reason|input_schema)\b/,
  },
  {
    label: 'Anthropic content-block type parsing',
    pattern: /['"](?:thinking|redacted_thinking)['"]/,
  },
  {
    label: 'Anthropic wire header parsing',
    pattern: /\b(?:anthropic-version|anthropic-beta|anthropic-dangerous-direct-browser-access|x-api-key)\b/i,
  },
  {
    label: 'Responses output or state parsing',
    pattern: /(?:\.\s*output\b|\[\s*['"]output['"]\s*\]|\b(?:output_items?|previous_response_id)\b|\bresponse\.(?:created|in_progress|completed|incomplete|failed|queued|output_item|content_part|output_text|refusal|function_call_arguments|reasoning_summary|web_search_call|file_search_call|code_interpreter_call|mcp_call|image_generation_call))/,
  },
  {
    label: 'provider replay implementation parsing',
    pattern: /\bprovider_(?:state|content)\b|\bprefix_(?:digest|integrity)\b|\bprefixDigest\b|\breplay\s*(?:\?\.|\.)\s*payload\b|\banthropic-content-blocks\b/,
  },
  {
    label: 'supplier SSE sentinel parsing',
    pattern: /\[DONE\]|\bevent\s*:\s*['"]?(?:message_|content_block_|response\.)/,
  },
  {
    label: 'direct supplier adapter import',
    pattern: /(?:from\s+|import\s*\(\s*)['"][^'"]*protocols\/(?:openai-chat-completions|anthropic(?:\/|\.)|openai-responses(?:\/|\.))[^'"]*['"]/,
  },
])

const NON_MCP_FORBIDDEN_WIRE_PATTERNS = Object.freeze([
  {
    label: 'Anthropic tool content-block parsing',
    pattern: /['"](?:tool_use|tool_result)['"]/,
  },
])

function forbiddenPatternsFor(module) {
  return module.allowsMcpToolBlocks
    ? COMMON_FORBIDDEN_WIRE_PATTERNS
    : [...COMMON_FORBIDDEN_WIRE_PATTERNS, ...NON_MCP_FORBIDDEN_WIRE_PATTERNS]
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

// Validates: Requirements 16.13, 21.20, 21.21, 21.22, 21.25
describe('extension fixture remains test-only and scope-limited', () => {
  it('does not enter or widen the production built-in registry', async () => {
    assert.deepEqual(LLM_PROTOCOLS, [
      'openai-chat-completions',
      'anthropic-messages',
      'openai-responses',
    ])
    assert.throws(
      () => normalizeProtocol(EXTENSION_SEAM_PROTOCOL),
      /Expected one of: openai-chat-completions, anthropic-messages, openai-responses/,
    )
    assert.throws(
      () => normalizeProtocol('openai-responses-preview'),
      /Expected one of: openai-chat-completions, anthropic-messages, openai-responses/,
    )
    assert.notStrictEqual(resolveProtocolAdapter(), extensionSeamAdapter)

    const registrySource = await readFile(new URL('./protocols/index.js', import.meta.url), 'utf8')
    assert.doesNotMatch(registrySource, new RegExp(EXTENSION_SEAM_PROTOCOL))
  })

  it('declares only current full-history local-function semantics', () => {
    assert.deepEqual(extensionSeamAdapter.capabilities.historyModes, ['full-history'])
    assert.equal(extensionSeamAdapter.capabilities.continuationIds, false)
    assert.deepEqual(extensionSeamAdapter.capabilities.tools, {
      localFunction: true,
      server: false,
    })
    assert.equal(extensionSeamAdapter.capabilities.providerState.opaqueReplay, 'turn-bound')
    assert.equal(Object.hasOwn(extensionSeamAdapter, 'previousResponseId'), false)
  })
})

// Validates: Requirements 16.14, 21.9, 21.10, 21.11, 21.12, 21.13, 21.14, 21.15, 21.16, 21.17, 21.18, 21.19, 21.25
describe('test-only adapter extension seam', () => {
  it('drives normalized text, local-tool, usage, state, and item events through every model path', async () => {
    const loader = new URL('./__fixtures__/extension-seam-loader.js', import.meta.url)
    const scenario = new URL('./__fixtures__/extension-seam-scenario.js', import.meta.url)
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      '--no-warnings',
      '--experimental-loader',
      loader.pathname,
      scenario.pathname,
    ], {
      cwd: new URL('..', import.meta.url).pathname,
      maxBuffer: 1024 * 1024,
    })

    assert.equal(stderr, '')
    const evidence = JSON.parse(stdout.trim().split('\n').at(-1))
    assert.equal(evidence.protocol, EXTENSION_SEAM_PROTOCOL)
    assert.deepEqual(evidence.paths, [
      'agent-sync',
      'agent-stream',
      'plan',
      'intent',
      'skill-filter',
      'summarizer',
      'subagent',
      'mcp-sampling',
    ])
    assert.equal(evidence.prepareCalls >= 16, true)
    assert.equal(evidence.streamPackets >= 13, true)
    assert.equal(evidence.sawProviderReplay, true)
    assert.deepEqual(evidence.capabilities, {
      continuationIds: false,
      serverTools: false,
    })
  })
})

// Validates: Requirements 16.12, 21.15, 21.16, 21.17, 21.18, 21.19
describe('provider parsing dependency boundary', () => {
  it('keeps provider wire parsing out of Agent, Plan, sidecar, subagent, and MCP control flow', async () => {
    for (const module of CONTROL_FLOW_MODULES) {
      const source = stripComments(await readFile(new URL(module.path, import.meta.url), 'utf8'))
      for (const { label, pattern } of forbiddenPatternsFor(module)) {
        assert.doesNotMatch(source, pattern, `${module.path} (${module.surface}) contains ${label}`)
      }
    }
  })

  it('detects supplier parsing, replay internals, headers, and direct adapter imports', () => {
    const genericModule = CONTROL_FLOW_MODULES[0]
    const forbiddenExamples = [
      { module: genericModule, source: 'const message = response.choices[0].message' },
      { module: genericModule, source: 'switch (event.type) { case "content_block_delta": break }' },
      { module: genericModule, source: 'if (block.type === "tool_use") execute(block.input)' },
      { module: genericModule, source: 'const version = headers["anthropic-version"]' },
      { module: genericModule, source: 'const items = response.output' },
      { module: genericModule, source: 'if (event.type === "response.output_item.added") accept(event)' },
      { module: genericModule, source: 'const replay = message.provider_state.replay.payload' },
      { module: genericModule, source: 'if (line === "[DONE]") return' },
      { module: genericModule, source: 'import codec from "./protocols/openai-chat-completions.js"' },
      { module: genericModule, source: 'const codec = await import("./protocols/anthropic/index.js")' },
      { module: genericModule, source: 'import codec from "./protocols/openai-responses/index.js"' },
    ]
    for (const { module, source } of forbiddenExamples) {
      assert.equal(
        forbiddenPatternsFor(module).some(({ pattern }) => pattern.test(source)),
        true,
        `boundary patterns must reject: ${source}`,
      )
    }

    const mcpModule = CONTROL_FLOW_MODULES.at(-1)
    assert.equal(
      forbiddenPatternsFor(mcpModule).some(({ pattern }) =>
        pattern.test('if (block.type === "tool_use") translateMcpBlock(block)')),
      false,
      'MCP tool_use is protocol-semantic input, not Anthropic wire parsing',
    )
    assert.equal(
      forbiddenPatternsFor(mcpModule).some(({ pattern }) =>
        pattern.test('const reason = response.stop_reason')),
      true,
      'MCP sampling must still reject supplier response parsing',
    )
  })
})
