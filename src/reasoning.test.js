/**
 * 思考内容回传 + reasoning_effort。
 *
 * 补的洞：思考型模型（DeepSeek V4 / Kimi K3 / MiMo 默认开思考）要求后续请求把历史
 * assistant 的 `reasoning_content` 原样带回，DeepSeek 在带 `tools` 时缺失直接 400。
 * 旧实现落盘 assistant 时只取 content / tool_calls，ReAct 第二轮必然被拒。
 *
 * 全文的不变量：
 *   - 供应商没给思考内容 ⇒ memory 与请求体里**没有** `reasoning_content` 键（逐字节不变）。
 *   - 出站补齐只作用于副本，memory 永远是供应商原样返回的内容。
 *   - `reasoning_effort` 只在显式配置时发，且只发给主模型（sidecar 不发）。
 */
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { Agent } from './agent.js'
import { SlidingWindowMemory } from './memory.js'
import { estimateMessageTokens } from './memory-policy.js'
import { PlanAndExecuteStrategy } from './plan-and-execute.js'
import { withReasoning, fillReasoningEcho, normalizeReasoningEffort, reasoningEffortParam, reasoningText } from './reasoning.js'
import { resolveModelAliases, resolveModel } from './agents/models.js'
import { SubagentRunner } from './agents/runner.js'
import { AgentRegistry } from './agents/registry.js'
import { ArtifactTrack } from './agents/artifacts.js'
import { RuntimeHistory } from './runtime-history.js'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

const lookup = {
  name: 'lookup',
  description: 'Look something up',
  parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
  execute: async ({ q }) => `result for ${q}`,
}

function makeAgent(extra = {}) {
  return new Agent({
    provider: 'deepseek',
    apiKey: 'sk-test',
    model: 'deepseek-chat',
    tools: [lookup],
    memory: new SlidingWindowMemory(50),
    ...extra,
  })
}

function jsonResponse(payload) {
  return { ok: true, status: 200, async json() { return payload }, async text() { return JSON.stringify(payload) } }
}

function sseResponse(chunks) {
  const body = new ReadableStream({
    start(c) {
      for (const chunk of chunks) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`))
      c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
      c.close()
    },
  })
  return new Response(body, { status: 200 })
}

/** 按顺序回放响应，记录每次请求体。 */
function scriptFetch(responses) {
  const bodies = []
  let i = 0
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    const next = responses[Math.min(i, responses.length - 1)]
    i += 1
    return typeof next === 'function' ? next() : next
  }
  return bodies
}

const toolCall = (id, q) => ({ id, type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ q }) } })

const syncToolTurn = (reasoning, call) => jsonResponse({
  choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '', ...(reasoning === undefined ? {} : { reasoning_content: reasoning }), tool_calls: [call] } }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
})
const syncFinal = (reasoning, text) => jsonResponse({
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text, ...(reasoning === undefined ? {} : { reasoning_content: reasoning }) } }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
})

async function assistantsInMemory(agent) {
  return (await agent.memory.getMessages()).filter(m => m.role === 'assistant')
}

describe('reasoning.js helpers', () => {
  it('withReasoning 只在源消息有字符串 reasoning_content 时附上（含空串）', () => {
    const entry = { role: 'assistant', content: 'x' }
    assert.equal(withReasoning(entry, { content: 'x' }), entry, '没有思考内容时返回同一引用')
    assert.equal(withReasoning(entry, { reasoning_content: null }), entry, 'null 视为没有')
    assert.equal(withReasoning(entry, null), entry)
    assert.deepEqual(withReasoning(entry, { reasoning_content: 'why' }), { role: 'assistant', content: 'x', reasoning_content: 'why' })
    assert.deepEqual(withReasoning(entry, { reasoning_content: '' }), { role: 'assistant', content: 'x', reasoning_content: '' })
    assert.equal('reasoning_content' in entry, false, '不修改入参')
  })

  it('fillReasoningEcho：会话没有思考内容时返回同一引用', () => {
    const msgs = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: null, tool_calls: [toolCall('c1', 'a')] },
      { role: 'tool', tool_call_id: 'c1', content: 'r' },
    ]
    assert.equal(fillReasoningEcho(msgs), msgs)
  })

  it('fillReasoningEcho：只给缺字段的 assistant(tool_calls) 补空串，不碰 memory 原对象', () => {
    const noReasonCall = { role: 'assistant', content: null, tool_calls: [toolCall('c2', 'b')] }
    const finalNoReason = { role: 'assistant', content: 'done' }
    const msgs = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: null, reasoning_content: 'think', tool_calls: [toolCall('c1', 'a')] },
      { role: 'tool', tool_call_id: 'c1', content: 'r' },
      noReasonCall,
      { role: 'tool', tool_call_id: 'c2', content: 'r' },
      finalNoReason,
    ]
    const out = fillReasoningEcho(msgs)
    assert.notEqual(out, msgs)
    assert.equal(out[1], msgs[1], '已有思考内容的消息原样复用')
    assert.equal(out[3].reasoning_content, '')
    assert.equal('reasoning_content' in noReasonCall, false, 'memory 里的原对象不被修改')
    assert.equal(out[5], finalNoReason, '没有 tool_calls 的 assistant 不补')
  })

  it('两种字段名都认，按原名保存，不互相改名', () => {
    const entry = { role: 'assistant', content: 'x' }
    assert.deepEqual(withReasoning(entry, { reasoning: 'why' }), { role: 'assistant', content: 'x', reasoning: 'why' })
    assert.deepEqual(
      withReasoning(entry, { reasoning_content: 'a', reasoning: 'a' }),
      { role: 'assistant', content: 'x', reasoning_content: 'a', reasoning: 'a' },
      '两个都给就两个都存（迁移期的 vLLM 会重复给）',
    )
    assert.equal(withReasoning(entry, { reasoning: { effort: 'high' } }), entry, '非字符串的 reasoning 不是思考文本')
  })

  it('reasoningText 不关心字段名，优先非空值', () => {
    assert.equal(reasoningText({ reasoning_content: 'a' }), 'a')
    assert.equal(reasoningText({ reasoning: 'b' }), 'b')
    assert.equal(reasoningText({ reasoning_content: '', reasoning: 'b' }), 'b')
    assert.equal(reasoningText({ reasoning_content: '' }), '')
    assert.equal(reasoningText({ content: 'x' }), undefined)
    assert.equal(reasoningText(null), undefined)
  })

  it('fillReasoningEcho 用会话里出现过的字段名补齐', () => {
    const call = { role: 'assistant', content: null, tool_calls: [toolCall('c2', 'b')] }
    const viaReasoning = fillReasoningEcho([
      { role: 'assistant', content: null, reasoning: 'think', tool_calls: [toolCall('c1', 'a')] },
      { role: 'tool', tool_call_id: 'c1', content: 'r' },
      call,
    ])
    assert.deepEqual(Object.keys(viaReasoning[2]).sort(), ['content', 'reasoning', 'role', 'tool_calls'])
    assert.equal(viaReasoning[2].reasoning, '')

    const both = fillReasoningEcho([
      { role: 'assistant', content: null, reasoning_content: 'a', reasoning: 'a', tool_calls: [toolCall('c1', 'a')] },
      { role: 'tool', tool_call_id: 'c1', content: 'r' },
      call,
    ])
    assert.equal(both[2].reasoning_content, '')
    assert.equal(both[2].reasoning, '')
  })

  it('normalizeReasoningEffort：只校验形状，取值交给供应商', () => {
    assert.equal(normalizeReasoningEffort(undefined), undefined)
    assert.equal(normalizeReasoningEffort(null), undefined)
    assert.equal(normalizeReasoningEffort('max'), 'max')
    assert.equal(normalizeReasoningEffort('ultra'), 'ultra', '不按某一家的枚举拦截')
    assert.throws(() => normalizeReasoningEffort(''), TypeError)
    assert.throws(() => normalizeReasoningEffort('  '), TypeError)
    assert.throws(() => normalizeReasoningEffort(3), TypeError)
  })

  it('reasoningEffortParam：非空字符串才发', () => {
    assert.deepEqual(reasoningEffortParam('high'), { reasoning_effort: 'high' })
    assert.deepEqual(reasoningEffortParam(undefined), {})
    assert.deepEqual(reasoningEffortParam(null), {})
    assert.deepEqual(reasoningEffortParam(''), {})
  })

  it('estimateMessageTokens 计入思考内容；没有该字段的消息计价不变', () => {
    const plain = { role: 'assistant', content: 'abcd' }
    const withEmpty = { ...plain, reasoning_content: '' }
    const withText = { ...plain, reasoning_content: 'x'.repeat(400) }
    assert.equal(estimateMessageTokens(plain), 9, '9-token 校准锚不受影响')
    assert.equal(estimateMessageTokens(withEmpty), 9)
    assert.equal(estimateMessageTokens(withText), 9 + 100)
    assert.equal(estimateMessageTokens({ ...plain, reasoning: 'x'.repeat(400) }), 9 + 100, '`reasoning` 字段同样计入')
    assert.equal(
      estimateMessageTokens({ ...plain, reasoning_content: 'x'.repeat(400), reasoning: 'x'.repeat(400) }),
      9 + 100,
      '两个字段都在时按一份计',
    )
  })
})

describe('Agent：思考内容落盘并回传（非流式）', () => {
  it('assistant(tool_calls) 与最终回答都带 reasoning_content，下一轮请求原样带回', async () => {
    const bodies = scriptFetch([
      syncToolTurn('need to look up a', toolCall('c1', 'a')),
      syncFinal('got it', 'answer'),
    ])
    const agent = makeAgent()
    const reply = await agent.chat('go')
    assert.equal(reply, 'answer')

    const [callTurn, finalTurn] = await assistantsInMemory(agent)
    assert.equal(callTurn.reasoning_content, 'need to look up a')
    assert.equal(finalTurn.reasoning_content, 'got it')

    const echoed = bodies[1].messages.find(m => m.role === 'assistant')
    assert.equal(echoed.reasoning_content, 'need to look up a', '第二轮请求必须带回上一轮的思考内容')
  })

  it('跨用户轮次：上一轮所有 assistant 的思考内容都在下一轮请求里', async () => {
    const bodies = scriptFetch([
      syncToolTurn('r1', toolCall('c1', 'a')),
      syncFinal('r2', 'first'),
      syncFinal('r3', 'second'),
    ])
    const agent = makeAgent()
    await agent.chat('one')
    await agent.chat('two')
    const sent = bodies[2].messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)
    assert.deepEqual(sent, ['r1', 'r2'])
  })

  it('不经思考直接发起的工具调用：出站补空串，memory 不变', async () => {
    const bodies = scriptFetch([
      syncToolTurn('think first', toolCall('c1', 'a')),
      syncToolTurn(undefined, toolCall('c2', 'b')),
      syncFinal('done thinking', 'ok'),
    ])
    const agent = makeAgent()
    await agent.chat('go')
    const second = (await assistantsInMemory(agent))[1]
    assert.equal('reasoning_content' in second, false, 'memory 里保存的是供应商原样返回的内容')
    const wire = bodies[2].messages.filter(m => m.role === 'assistant')
    assert.deepEqual(wire.map(m => m.reasoning_content), ['think first', ''])
  })

  it('供应商用 `reasoning` 字段时按原名落盘、按原名带回', async () => {
    const turn = (fields, message) => jsonResponse({
      choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message: { role: 'assistant', ...fields, ...message } }],
    })
    const bodies = scriptFetch([
      turn({ reasoning: 'via reasoning' }, { content: '', tool_calls: [toolCall('c1', 'a')] }),
      turn({ reasoning: 'done' }, { content: 'ok' }),
    ])
    const agent = makeAgent()
    await agent.chat('go')
    const [callTurn] = await assistantsInMemory(agent)
    assert.equal(callTurn.reasoning, 'via reasoning')
    assert.equal('reasoning_content' in callTurn, false, '不改名成 reasoning_content')
    const echoed = bodies[1].messages.find(m => m.role === 'assistant')
    assert.equal(echoed.reasoning, 'via reasoning')
    assert.equal('reasoning_content' in echoed, false)
  })

  it('供应商不返回思考内容时，memory 与请求体都没有思考字段', async () => {
    const bodies = scriptFetch([
      syncToolTurn(undefined, toolCall('c1', 'a')),
      syncFinal(undefined, 'plain'),
    ])
    const agent = makeAgent()
    await agent.chat('go')
    for (const m of await agent.memory.getMessages()) {
      assert.equal('reasoning_content' in m, false)
      assert.equal('reasoning' in m, false)
    }
    for (const body of bodies) {
      for (const m of body.messages) {
        assert.equal('reasoning_content' in m, false)
        assert.equal('reasoning' in m, false)
      }
    }
  })
})

describe('Agent：思考内容落盘并回传（流式）', () => {
  const streamToolTurn = (reasoningDeltas, call) => () => sseResponse([
    ...reasoningDeltas.map(r => ({ choices: [{ delta: { role: 'assistant', content: null, reasoning_content: r } }] })),
    { choices: [{ delta: { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: 'lookup', arguments: call.function.arguments } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ])
  const streamFinal = (reasoningDeltas, text) => () => sseResponse([
    ...reasoningDeltas.map(r => ({ choices: [{ delta: { reasoning_content: r } }] })),
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ])

  it('流式拼出的思考内容落盘，并在下一轮请求带回；reasoning 事件照常吐出', async () => {
    const bodies = scriptFetch([
      streamToolTurn(['need ', 'lookup'], toolCall('c1', 'a')),
      streamFinal(['all ', 'set'], 'answer'),
    ])
    const agent = makeAgent()
    const reasoning = []
    for await (const ev of agent.stream('go')) if (ev.type === 'reasoning') reasoning.push(ev.content)
    assert.equal(reasoning.join(''), 'need lookupall set')

    const [callTurn, finalTurn] = await assistantsInMemory(agent)
    assert.equal(callTurn.reasoning_content, 'need lookup')
    assert.equal(finalTurn.reasoning_content, 'all set')
    assert.equal(bodies[1].messages.find(m => m.role === 'assistant').reasoning_content, 'need lookup')
  })

  it('流式 `reasoning` 字段：吐 reasoning 事件，按原名落盘与带回', async () => {
    const bodies = scriptFetch([
      () => sseResponse([
        { choices: [{ delta: { role: 'assistant', reasoning: 'plan ' } }] },
        { choices: [{ delta: { reasoning: 'it' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]),
      streamFinal([], 'answer'),
    ])
    const agent = makeAgent()
    const reasoning = []
    for await (const ev of agent.stream('go')) if (ev.type === 'reasoning') reasoning.push(ev.content)
    assert.deepEqual(reasoning, ['plan ', 'it'])
    const [callTurn] = await assistantsInMemory(agent)
    assert.equal(callTurn.reasoning, 'plan it')
    assert.equal('reasoning_content' in callTurn, false)
    assert.equal(bodies[1].messages.find(m => m.role === 'assistant').reasoning, 'plan it')
  })

  it('同一 chunk 两个字段都带（重复的同一段）：事件只吐一次，两个字段各自还原', async () => {
    scriptFetch([
      () => sseResponse([
        { choices: [{ delta: { reasoning_content: 'dup', reasoning: 'dup' } }] },
        { choices: [{ delta: { content: 'hi' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]),
    ])
    const agent = makeAgent()
    const reasoning = []
    for await (const ev of agent.stream('go')) if (ev.type === 'reasoning') reasoning.push(ev.content)
    assert.deepEqual(reasoning, ['dup'])
    const [finalTurn] = await assistantsInMemory(agent)
    assert.equal(finalTurn.reasoning_content, 'dup')
    assert.equal(finalTurn.reasoning, 'dup')
  })

  it('流里只出现空串 reasoning_content 时也保留字段（思考模式下的直接工具调用）', async () => {
    scriptFetch([
      streamToolTurn([''], toolCall('c1', 'a')),
      streamFinal([], 'answer'),
    ])
    const agent = makeAgent()
    for await (const _ of agent.stream('go')) { /* drain */ }
    const [callTurn, finalTurn] = await assistantsInMemory(agent)
    assert.equal(callTurn.reasoning_content, '')
    assert.equal('reasoning_content' in finalTurn, false, '整条流都没出现该字段就不写')
  })
})

describe('Agent：reasoningEffort', () => {
  it('配置后首轮（ContextManager）与后续轮（_buildSimpleBody）都发；未配置不发', async () => {
    const bodies = scriptFetch([syncToolTurn(undefined, toolCall('c1', 'a')), syncFinal(undefined, 'ok')])
    await makeAgent({ reasoningEffort: 'high' }).chat('go')
    assert.deepEqual(bodies.map(b => b.reasoning_effort), ['high', 'high'])

    const plain = scriptFetch([syncToolTurn(undefined, toolCall('c1', 'a')), syncFinal(undefined, 'ok')])
    await makeAgent().chat('go')
    for (const b of plain) assert.equal('reasoning_effort' in b, false)
  })

  it('流式路径同样携带', async () => {
    const bodies = scriptFetch([() => sseResponse([
      { choices: [{ delta: { content: 'hi' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ])])
    const agent = makeAgent({ reasoningEffort: 'low' })
    for await (const _ of agent.stream('go')) { /* drain */ }
    assert.equal(bodies[0].reasoning_effort, 'low')
  })

  it('运行时改 agent.reasoningEffort 下一次请求生效；设 null 停发', async () => {
    const bodies = scriptFetch([syncFinal(undefined, 'a')])
    const agent = makeAgent({ reasoningEffort: 'low' })
    await agent.chat('1')
    agent.reasoningEffort = 'max'
    await agent.chat('2')
    agent.reasoningEffort = null
    await agent.chat('3')
    assert.deepEqual(bodies.map(b => b.reasoning_effort), ['low', 'max', undefined])
  })

  it('sidecar（意图识别）调用不发 reasoning_effort', async () => {
    const bodies = scriptFetch([
      syncFinal(undefined, JSON.stringify({ clarity: 'clear', complexity: 'simple', recommendedStrategy: 'react', reasoning: '', filteredToolNames: ['lookup'] })),
      syncFinal(undefined, 'ok'),
    ])
    await makeAgent({ reasoningEffort: 'high', enableIntentRecognition: true }).chat('go')
    assert.equal(bodies.length, 2)
    assert.equal('reasoning_effort' in bodies[0], false, '意图识别走 sidecar，不发')
    assert.equal(bodies[1].reasoning_effort, 'high')
  })

  it('非法配置在构造期抛 TypeError', () => {
    assert.throws(() => makeAgent({ reasoningEffort: '' }), TypeError)
    assert.throws(() => makeAgent({ reasoningEffort: 2 }), TypeError)
    assert.equal(makeAgent({ reasoningEffort: null }).reasoningEffort, undefined)
  })
})

describe('PlanAndExecute：reasoning_effort 与步内思考回传', () => {
  it('planner / step 每次调用都带 reasoning_effort；步内第二轮带回思考内容', async () => {
    const bodies = scriptFetch([
      syncFinal(undefined, '[{"step": 1, "description": "look up a"}]'),
      syncToolTurn('step thinking', toolCall('c1', 'a')),
      syncFinal('step done', 'step result'),
    ])
    const completed = []
    const strategy = new PlanAndExecuteStrategy({
      url: 'https://api.deepseek.com/chat/completions', apiKey: 'sk-test', model: 'deepseek-chat',
      tools: [lookup], reasoningEffort: 'max',
      onStepComplete: (_i, _ok, _r, step) => completed.push(step),
    })
    const { content } = await strategy.execute('do it')
    assert.equal(content, 'step result')
    assert.deepEqual(bodies.map(b => b.reasoning_effort), ['max', 'max', 'max'])
    assert.equal(bodies[2].messages.find(m => m.role === 'assistant').reasoning_content, 'step thinking')
    const trace = completed[0].messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)
    assert.deepEqual(trace, ['step thinking', 'step done'])
  })

  it('Agent 的 reasoningEffort 透传给 plan_and_execute', async () => {
    const bodies = scriptFetch([
      syncFinal(undefined, '[{"step": 1, "description": "answer"}]'),
      syncFinal(undefined, 'final'),
    ])
    await makeAgent({ strategy: 'plan_and_execute', reasoningEffort: 'high' }).chat('go')
    assert.deepEqual(bodies.map(b => b.reasoning_effort), ['high', 'high'])
  })

  it('非法配置在构造期抛', () => {
    assert.throws(() => new PlanAndExecuteStrategy({ url: 'u', apiKey: 'k', model: 'm', reasoningEffort: 1 }), TypeError)
  })
})

describe('子 Agent：reasoningEffort 继承', () => {
  const parent = {
    _providerName: 'deepseek',
    model: 'deepseek-v4-pro', apiKey: 'sk-main', url: 'https://main/v1',
    simpleModel: 'deepseek-flash', simpleApiKey: 'sk-main', simpleUrl: 'https://main/v1',
    reasoningEffort: 'max',
    tools: [], hooks: {}, knowledgeBase: null, tokenBudget: { totalTokens: 1000 },
  }

  it('不换模型继承父级；fast 别名换了模型则不发；派生时现读父级', () => {
    const aliases = resolveModelAliases(parent, undefined)
    assert.equal(resolveModel({ requested: undefined, type: null, aliases, parent }).reasoningEffort, 'max')
    assert.equal(resolveModel({ requested: 'main', type: null, aliases, parent }).reasoningEffort, 'max')
    assert.equal('reasoningEffort' in resolveModel({ requested: 'fast', type: null, aliases, parent }), false)
    const live = { ...parent, reasoningEffort: 'low' }
    assert.equal(resolveModel({ requested: 'main', type: null, aliases, parent: live }).reasoningEffort, 'low')
  })

  it('父级未配置时不发；别名可显式声明或显式置 null', () => {
    const quiet = { ...parent, reasoningEffort: undefined }
    const defaults = resolveModelAliases(quiet, undefined)
    assert.equal('reasoningEffort' in resolveModel({ requested: 'main', type: null, aliases: defaults, parent: quiet }), false)

    const aliases = resolveModelAliases(parent, {
      deep: { model: 'other-model', reasoningEffort: 'high' },
      calm: { reasoningEffort: null },
      same: {},
    })
    assert.equal(resolveModel({ requested: 'deep', type: null, aliases, parent }).reasoningEffort, 'high')
    assert.equal('reasoningEffort' in resolveModel({ requested: 'calm', type: null, aliases, parent }), false)
    assert.equal(resolveModel({ requested: 'same', type: null, aliases, parent }).reasoningEffort, 'max')
  })

  it('默认别名的形状不变（没声明就没有这个键）', () => {
    const aliases = resolveModelAliases(parent, undefined)
    assert.equal('reasoningEffort' in aliases.main, false)
    assert.equal('reasoningEffort' in aliases.fast, false)
  })

  it('别名上的非法取值在构造期抛', () => {
    assert.throws(() => resolveModelAliases(parent, { bad: { reasoningEffort: '' } }), /subagents\.modelAliases\.bad\.reasoningEffort/)
  })

  it('buildChildOptions 把解析出的 reasoningEffort 交给子 Agent', () => {
    const registry = new AgentRegistry({ maxConcurrent: 2 })
    const sharedHistory = new RuntimeHistory()
    const aliases = resolveModelAliases(parent, undefined)
    const runner = new SubagentRunner({
      parent, registry, artifacts: new ArtifactTrack({ sharedHistory }), sharedHistory, aliases,
    })
    const mk = requested => registry.create({
      type: 'general-purpose', description: 'probe', parentAgentId: 'main', depth: 1,
      model: resolveModel({ requested, type: null, aliases, parent }),
    })
    assert.equal(runner.buildChildOptions(mk('main'), { prompt: 'p', inputs: [] }).reasoningEffort, 'max')
    assert.equal('reasoningEffort' in runner.buildChildOptions(mk('fast'), { prompt: 'p', inputs: [] }), false)
  })
})
