import assert from 'node:assert/strict'

import { Agent } from '../agent.js'
import { IntentRecognizer } from '../intent-recognizer.js'
import { SlidingWindowMemory } from '../memory.js'
import { createLlmSamplingHandler } from '../mcp/sampling.js'
import { PlanAndExecuteStrategy } from '../plan-and-execute.js'
import { SkillFilter } from '../skills/filter.js'
import { createMainProtocolTarget } from '../protocols/target.js'
import { defineTool } from '../tool.js'
import {
  EXTENSION_SEAM_PROTOCOL,
  extensionSeamAdapter,
  getExtensionSeamAudit,
  resetExtensionSeamAudit,
} from './extension-seam-adapter.js'

let pendingResponses = []
let captures = []

function useResponses(...responses) {
  pendingResponses = responses.slice()
  captures = []
  return captures
}

function jsonTurn(turn) {
  return { type: 'json', turn }
}

function streamTurn(events) {
  return { type: 'stream', events }
}

function httpError(status, body) {
  return { type: 'error', status, body }
}

function sseResponse(events) {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
      }
      controller.close()
    },
  }), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

globalThis.fetch = async (url, init) => {
  const next = pendingResponses.shift()
  if (!next) throw new Error(`fixture response queue exhausted for ${String(url)}`)
  captures.push({
    url: String(url),
    headers: structuredClone(init.headers),
    body: JSON.parse(init.body),
  })
  if (next.type === 'stream') return sseResponse(next.events)
  if (next.type === 'error') {
    return new Response(next.body, {
      status: next.status,
      headers: { 'content-type': 'text/plain' },
    })
  }
  return new Response(JSON.stringify({ fixture_turn: next.turn }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function assertDrained(label) {
  assert.equal(pendingResponses.length, 0, `${label} left unused fixture responses`)
}

function fixtureTurn(overrides = {}) {
  return {
    text: '',
    termination: 'stop',
    usage: {
      input_tokens: 7,
      output_tokens: 3,
      cached_tokens: 1,
      reasoning_tokens: 0,
    },
    state: { marker: 'opaque-state' },
    opaqueReference: 'fixture:opaque:0',
    ...overrides,
  }
}

function fixtureTarget(options = {}) {
  return createMainProtocolTarget({
    protocol: EXTENSION_SEAM_PROTOCOL,
    protocolOptions: { fixture: true, ...options },
  }, extensionSeamAdapter)
}

function lookupTool(executions) {
  return defineTool({
    name: 'lookup',
    description: 'Look up a fixture value',
    parameters: {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q'],
    },
    execute: async ({ q }) => {
      executions.push(q)
      return `value:${q}`
    },
  })
}

async function exerciseAgentSync() {
  const executions = []
  const seen = useResponses(
    jsonTurn(fixtureTurn({
      text: 'checking',
      termination: 'local_tool_calls',
      calls: [{ id: 'fixture-call-sync', name: 'lookup', arguments: { q: 'sync' } }],
      state: { marker: 'agent-tool-turn' },
    })),
    jsonTurn(fixtureTurn({
      text: 'agent-sync-final',
      state: { marker: 'agent-final-turn' },
      usage: { input_tokens: 11, output_tokens: 2, cached_tokens: 0, reasoning_tokens: 0 },
    })),
  )
  const agent = new Agent({
    provider: 'openai',
    url: 'https://fixture.invalid/model',
    apiKey: 'fixture-key',
    model: 'gpt-4o',
    protocol: EXTENSION_SEAM_PROTOCOL,
    protocolOptions: { path: 'agent-sync' },
    memory: new SlidingWindowMemory(20),
    tools: [lookupTool(executions)],
    maxRounds: 3,
  })

  assert.equal(await agent.chat('run fixture sync'), 'agent-sync-final')
  assert.deepEqual(executions, ['sync'])
  assert.equal(seen.length, 2)
  assert.equal(seen[0].body.fixture_protocol, EXTENSION_SEAM_PROTOCOL)
  assert.deepEqual(seen[0].body.tools.map(tool => tool.name), ['lookup'])
  assert.deepEqual(
    seen[1].body.input.map(entry => entry.kind),
    ['message', 'provider_replay', 'local_tool_result'],
  )
  const state = (await agent.memory.getMessages())
    .find(message => message.provider_state?.replay?.payload?.marker === 'agent-tool-turn')
    ?.provider_state
  assert.equal(state.protocol, EXTENSION_SEAM_PROTOCOL)
  assert.equal(state.mode, 'full-history')
  assert.equal(agent.getTokenAnchor().totalTokens, 13)
  assertDrained('Agent sync')
}

async function exerciseAgentStream() {
  const executions = []
  const seen = useResponses(
    streamTurn([
      {
        kind: 'item-start', index: 0,
        item: {
          kind: 'local_tool_call',
          call: { id: 'fixture-call-stream', name: 'lookup', argumentsJson: '' },
        },
      },
      { kind: 'arguments-delta', index: 0, itemId: 'fixture-call-stream', text: '{"q":"stream"}' },
      {
        kind: 'item-done', index: 0,
        item: {
          kind: 'local_tool_call',
          call: {
            id: 'fixture-call-stream', name: 'lookup', arguments: { q: 'stream' },
            argumentsJson: '{"q":"stream"}', executable: true,
          },
        },
      },
      { kind: 'usage', usage: { input_tokens: 5, output_tokens: 2, cached_tokens: 0, reasoning_tokens: 0 } },
      {
        kind: 'turn-complete',
        turn: fixtureTurn({
          termination: 'local_tool_calls',
          calls: [{ id: 'fixture-call-stream', name: 'lookup', arguments: { q: 'stream' } }],
          state: { marker: 'agent-stream-tool-turn' },
        }),
      },
    ]),
    streamTurn([
      { kind: 'item-start', index: 0, item: { kind: 'reasoning' } },
      { kind: 'reasoning-delta', index: 0, text: 'fixture stream reasoning' },
      { kind: 'item-done', index: 0, item: { kind: 'reasoning', text: 'fixture stream reasoning' } },
      { kind: 'item-start', index: 1, item: { kind: 'message', role: 'assistant' } },
      { kind: 'text-delta', index: 1, text: 'agent-stream-final' },
      { kind: 'opaque-delta', index: 2, value: { hidden: true } },
      { kind: 'item-done', index: 1, item: { kind: 'message', role: 'assistant', content: 'agent-stream-final' } },
      { kind: 'usage', usage: { input_tokens: 9, output_tokens: 2, cached_tokens: 0, reasoning_tokens: 1 } },
      {
        kind: 'turn-complete',
        turn: fixtureTurn({
          text: 'agent-stream-final',
          reasoning: 'fixture stream reasoning',
          state: { marker: 'agent-stream-final-turn' },
          usage: { input_tokens: 9, output_tokens: 2, cached_tokens: 0, reasoning_tokens: 1 },
        }),
      },
    ]),
  )
  const agent = new Agent({
    provider: 'openai',
    url: 'https://fixture.invalid/model',
    apiKey: 'fixture-key',
    model: 'gpt-4o',
    protocol: EXTENSION_SEAM_PROTOCOL,
    memory: new SlidingWindowMemory(20),
    tools: [lookupTool(executions)],
    maxRounds: 3,
  })
  const events = []
  for await (const event of agent.stream('run fixture stream')) events.push(event)

  assert.deepEqual(executions, ['stream'])
  assert.equal(seen.length, 2)
  assert.deepEqual(events, [
    {
      type: 'tool_call', index: 0,
      toolCall: {
        id: 'fixture-call-stream', type: 'function', name: 'lookup', arguments: '{"q":"stream"}',
      },
    },
    { type: 'tool_start', name: 'lookup', arguments: { q: 'stream' } },
    { type: 'tool_end', name: 'lookup', result: 'value:stream' },
    { type: 'reasoning', content: 'fixture stream reasoning' },
    { type: 'delta', content: 'agent-stream-final' },
    { type: 'done', content: 'agent-stream-final', stopReason: 'completed' },
  ])
  assert.equal(events.filter(event => event.type === 'done').length, 1)
  assert.equal(JSON.stringify(events).includes('hidden'), false)
  assertDrained('Agent stream')
}

async function exercisePlan() {
  const executions = []
  const seen = useResponses(
    jsonTurn(fixtureTurn({
      text: JSON.stringify([
        { step: 1, description: 'look up the fixture plan value' },
        { step: 2, description: 'fail at the model boundary' },
        { step: 3, description: 'replace this stale remaining step' },
      ]),
      state: { marker: 'plan-planner-state' },
    })),
    jsonTurn(fixtureTurn({
      text: 'plan checking',
      termination: 'local_tool_calls',
      calls: [{ id: 'fixture-call-plan', name: 'lookup', arguments: { q: 'plan' } }],
      state: { marker: 'plan-tool-state' },
    })),
    jsonTurn(fixtureTurn({
      text: 'plan-first-step-final',
      state: { marker: 'plan-first-final-state' },
      usage: { input_tokens: 4, output_tokens: 2, cached_tokens: 0, reasoning_tokens: 0 },
    })),
    httpError(400, 'forced fixture Plan step failure'),
    jsonTurn(fixtureTurn({
      text: '[{"step":1,"description":"execute the revised fixture step"}]',
      state: { marker: 'plan-replan-state' },
    })),
    jsonTurn(fixtureTurn({
      text: 'plan-revised-step-final',
      state: { marker: 'plan-revised-state' },
    })),
    jsonTurn(fixtureTurn({
      text: 'plan-synthesis-final',
      state: { marker: 'plan-synthesis-state' },
    })),
  )
  const strategy = new PlanAndExecuteStrategy({
    url: 'https://fixture.invalid/model',
    apiKey: 'fixture-key',
    model: 'gpt-4o',
    protocol: EXTENSION_SEAM_PROTOCOL,
    protocolOptions: { path: 'plan' },
    tools: [lookupTool(executions)],
    maxPlanSteps: 3,
    maxReplanAttempts: 1,
    stepMaxRounds: 2,
  })
  const operationNames = []
  const originalCallLlm = strategy._callLlm.bind(strategy)
  strategy._callLlm = async (...args) => {
    operationNames.push(args[2])
    return originalCallLlm(...args)
  }

  const result = await strategy.execute('exercise every Plan call through the fixture')

  assert.equal(result.content, 'plan-synthesis-final')
  assert.deepEqual(executions, ['plan'])
  assert.deepEqual(operationNames, [
    'plan.planner',
    'plan.step',
    'plan.step',
    'plan.step',
    'plan.replan',
    'plan.step',
    'plan.synthesizer',
  ])
  assert.deepEqual(result.plan.map(step => step.status), ['completed', 'failed', 'completed'])
  assert.equal(result.plan[2].description, 'execute the revised fixture step')
  assert.equal(result.toolCallHistory.length, 1)
  assert.deepEqual({
    id: result.toolCallHistory[0].id,
    name: result.toolCallHistory[0].name,
    arguments: result.toolCallHistory[0].arguments,
    result: result.toolCallHistory[0].result,
    ok: result.toolCallHistory[0].ok,
  }, {
    id: 'fixture-call-plan',
    name: 'lookup',
    arguments: { q: 'plan' },
    result: 'value:plan',
    ok: true,
  })
  const toolTurn = result.plan[0].messages.find(message =>
    message.provider_state?.replay?.payload?.marker === 'plan-tool-state')
  assert.equal(toolTurn.provider_state.protocol, EXTENSION_SEAM_PROTOCOL)
  assert.deepEqual(result.plan[0].usage, {
    input_tokens: 11,
    output_tokens: 5,
    cached_tokens: 1,
    reasoning_tokens: 0,
  })
  assert.equal(seen.length, 7)
  assert.equal(seen.every(request => request.body.fixture_protocol === EXTENSION_SEAM_PROTOCOL), true)
  assert.deepEqual(seen.map(request => request.body.tools.length > 0), [
    false, true, true, true, false, true, false,
  ])
  assert.deepEqual(
    seen[2].body.input.map(entry => entry.kind),
    ['message', 'provider_replay', 'local_tool_result'],
  )
  assertDrained('Plan')
}

async function exerciseSidecars() {
  const target = fixtureTarget({ path: 'sidecars' })

  let seen = useResponses(jsonTurn(fixtureTurn({
    text: JSON.stringify({
      clarity: 'CLEAR',
      complexity: 'SIMPLE',
      recommendedStrategy: 'react',
      reasoning: 'fixture intent',
      filteredToolNames: ['lookup'],
    }),
    state: { marker: 'intent-state' },
  })))
  const recognizer = new IntentRecognizer({
    url: 'https://fixture.invalid/model', apiKey: 'fixture-key', model: 'gpt-4o', target,
  })
  const intent = await recognizer.analyze('classify fixture', ['lookup'])
  assert.equal(intent.reasoning, 'fixture intent')
  assert.equal(seen[0].body.input.at(-1).content, 'classify fixture')
  assertDrained('Intent sidecar')

  seen = useResponses(jsonTurn(fixtureTurn({
    text: '["fixture-skill"]',
    state: { marker: 'skill-state' },
  })))
  const filter = new SkillFilter({
    url: 'https://fixture.invalid/model', apiKey: 'fixture-key', model: 'gpt-4o', target,
  })
  const skills = [{ name: 'fixture-skill', description: 'fixture' }]
  assert.deepEqual(await filter.filter('select fixture skill', skills), skills)
  assert.equal(seen[0].body.input.at(-1).content, 'select fixture skill')
  assertDrained('Skill sidecar')

  seen = useResponses(jsonTurn(fixtureTurn({
    text: 'fixture summary',
    state: { marker: 'summary-state' },
  })))
  const agent = new Agent({
    provider: 'openai',
    url: 'https://fixture.invalid/model',
    apiKey: 'fixture-key',
    model: 'gpt-4o',
    protocol: EXTENSION_SEAM_PROTOCOL,
  })
  assert.equal(await agent.memory.summarizer('summarize fixture text'), 'fixture summary')
  assert.equal(seen[0].body.instructions[0].content.includes('compress conversation'), true)
  assertDrained('Summary sidecar')
}

async function exerciseSubagent() {
  const seen = useResponses(jsonTurn(fixtureTurn({
    text: 'child-fixture-final',
    state: { marker: 'child-state' },
    usage: { input_tokens: 6, output_tokens: 2, cached_tokens: 0, reasoning_tokens: 0 },
  })))
  const parent = new Agent({
    provider: 'openai',
    url: 'https://fixture.invalid/model',
    apiKey: 'fixture-key',
    model: 'gpt-4o',
    protocol: EXTENSION_SEAM_PROTOCOL,
    subagents: {
      keepAlive: false,
      retry: { maxAttempts: 1, backoffMs: 0, attemptTimeoutMs: null },
    },
  })
  const rendered = await parent.subagents.spawn({
    description: 'fixture child',
    prompt: 'return the fixture child result',
    background: false,
  })

  assert.match(rendered, /child-fixture-final/)
  const handle = parent.subagents.registry.list({ includeFinished: true })[0]
  assert.equal(handle.state, 'succeeded')
  assert.equal(handle.model.protocolTarget.protocol, EXTENSION_SEAM_PROTOCOL)
  assert.equal(seen[0].body.fixture_protocol, EXTENSION_SEAM_PROTOCOL)
  assert.equal(seen[0].body.input.at(-1).kind, 'message')
  await parent.closeSubagents()
  assertDrained('Subagent')
}

async function exerciseMcpSampling() {
  const seen = useResponses(jsonTurn(fixtureTurn({
    text: 'mcp fixture checking',
    termination: 'local_tool_calls',
    calls: [{ id: 'mcp-fixture-call', name: 'lookup_owner', arguments: { area: 'billing' } }],
    state: { marker: 'mcp-state' },
  })))
  const handler = createLlmSamplingHandler({
    url: 'https://fixture.invalid/model',
    apiKey: 'fixture-key',
    model: 'gpt-4o',
    target: fixtureTarget({ path: 'mcp' }),
  })
  const result = await handler({
    maxTokens: 32,
    messages: [{ role: 'user', content: { type: 'text', text: 'who owns billing?' } }],
    tools: [{
      name: 'lookup_owner',
      description: 'find owner',
      inputSchema: { type: 'object', properties: { area: { type: 'string' } } },
    }],
    toolChoice: { mode: 'auto' },
  })

  assert.equal(result.stopReason, 'toolUse')
  assert.deepEqual(result.content.at(-1), {
    type: 'tool_use', id: 'mcp-fixture-call', name: 'lookup_owner', input: { area: 'billing' },
  })
  assert.deepEqual(seen[0].body.tools.map(tool => tool.name), ['lookup_owner'])
  assert.equal(seen[0].body.fixture_protocol, EXTENSION_SEAM_PROTOCOL)
  assertDrained('MCP sampling')
}

resetExtensionSeamAudit()
await exerciseAgentSync()
await exerciseAgentStream()
await exercisePlan()
await exerciseSidecars()
await exerciseSubagent()
await exerciseMcpSampling()

const audit = getExtensionSeamAudit()
assert.equal(audit.filter(entry => entry.hook === 'prepareRequest').length >= 11, true)
assert.equal(audit.some(entry => entry.hook === 'stream.accept' && entry.kind === 'opaque-delta'), true)
assert.equal(audit.filter(entry => entry.hook === 'stream.finish').every(entry => entry.completed), true)

console.log(JSON.stringify({
  protocol: EXTENSION_SEAM_PROTOCOL,
  paths: ['agent-sync', 'agent-stream', 'plan', 'intent', 'skill-filter', 'summarizer', 'subagent', 'mcp-sampling'],
  prepareCalls: audit.filter(entry => entry.hook === 'prepareRequest').length,
  streamPackets: audit.filter(entry => entry.hook === 'stream.accept').length,
  sawProviderReplay: audit.some(entry => entry.inputKinds?.includes('provider_replay')),
  capabilities: {
    continuationIds: extensionSeamAdapter.capabilities.continuationIds,
    serverTools: extensionSeamAdapter.capabilities.tools.server,
  },
}))
