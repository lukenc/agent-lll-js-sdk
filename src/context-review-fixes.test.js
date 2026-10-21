/**
 * 上下文控制的整分支 review 修复（docs/design/context-control.md）。
 * 每个 describe 对应一条 review 发现；都是行为测试，HTTP 一律 mock。
 */
import { test, describe } from 'node:test'
import assert from 'node:assert'
import { Agent } from './agent.js'
import { SummarizingMemory, SlidingWindowMemory } from './memory.js'
import { resolveContextConfig } from './context-window.js'
import { resetModelRegistry, registerModel } from './model-registry.js'
import { SubagentRunner } from './agents/runner.js'

const base = () => ({ provider: 'openai', apiKey: 'test-key', model: 'gpt-4o', systemPrompt: 'be helpful' })

function filled(summarizer, pairs = 8) {
  const memory = new SummarizingMemory({ threshold: 999, keepRecent: 1, summarizer })
  for (let i = 0; i < pairs; i++) {
    memory.add({ role: 'user', content: `message ${i} ` + 'x'.repeat(200) })
    memory.add({ role: 'assistant', content: `reply ${i} ` + 'y'.repeat(200) })
  }
  return memory
}

async function withFetch(handler, fn) {
  const real = globalThis.fetch
  globalThis.fetch = handler
  try { return await fn() } finally { globalThis.fetch = real }
}

const okResponse = (content = 'OK') => new Response(JSON.stringify({
  choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 1 },
}), { status: 200, headers: { 'content-type': 'application/json' } })

describe('#1 空摘要不得写入', () => {
  test('summarizer 返回空串时抛错，历史不被抹掉', async () => {
    const memory = filled(async () => '   ')
    await assert.rejects(() => memory.compactForPressure({ retainTokens: 10 }), /empty/)
    assert.equal(memory.lastSummary, null)
    const history = await memory.getHistory()
    assert.ok(history.some(m => String(m.content).startsWith('message 0')), 'oldest message must survive')
  })
})

describe('#2 compaction:false 真正关闭摘要', () => {
  test('默认 memory 不再按条数调用摘要模型', async () => {
    resetModelRegistry()
    let calls = 0
    await withFetch(async () => { calls++; return okResponse('summary') }, async () => {
      const agent = new Agent({ ...base(), context: { compaction: false } })
      for (let i = 0; i < 30; i++) agent.memory.add({ role: 'user', content: `m${i}` })
      await agent.memory.getMessages()
    })
    assert.equal(calls, 0, 'no summarizer call may happen when compaction is off')
  })
})

describe('#3 收缩守卫计入被替换的旧摘要', () => {
  test('新摘要比「旧摘要 + 新消息」小时允许写入', async () => {
    let round = 0
    const memory = filled(async () => (++round === 1 ? 'p'.repeat(4000) : 'n'.repeat(4200)), 12)
    assert.equal(await memory.compactForPressure({ retainTokens: 10 }), true)
    for (let i = 0; i < 4; i++) {
      memory.add({ role: 'user', content: `later ${i} ` + 'z'.repeat(400) })
      memory.add({ role: 'assistant', content: 'ok' })
    }
    // 新消息约 450 tokens、旧摘要约 1000：4200 字符（约 1050）的新摘要比新消息大、比二者之和小
    assert.equal(await memory.compactForPressure({ retainTokens: 10 }), true)
  })
})

describe('#4 失败或无效压缩后退避', () => {
  test('同一 run 内反复失败只尝试 maxRetries + 1 次', async () => {
    resetModelRegistry()
    const agent = new Agent({ ...base(), memory: new SlidingWindowMemory(1000), context: { compaction: { thresholdTokens: 50, retainTokens: 10, maxRetries: 1 } } })
    let calls = 0
    agent.memory.compactForPressure = async () => { calls++; throw new Error('boom') }
    const parts = { systemPrompt: 'word '.repeat(100) }
    for (let i = 0; i < 5; i++) await agent._maybeCompactForPressure(parts)
    assert.equal(calls, 2)
  })

  test('压缩后压力仍超阈值也计为一次无效尝试', async () => {
    resetModelRegistry()
    const agent = new Agent({ ...base(), memory: new SlidingWindowMemory(1000), context: { compaction: { thresholdTokens: 50, retainTokens: 10, maxRetries: 0 } } })
    let calls = 0
    agent.memory.compactForPressure = async () => { calls++; return true }
    agent.memory.add({ role: 'user', content: 'word '.repeat(100) })
    const history = await agent._getMessages()
    for (let i = 0; i < 4; i++) await agent._maybeCompactForPressure({ history })
    assert.equal(calls, 1)
  })

  test('新的 run 重置退避', async () => {
    resetModelRegistry()
    const agent = new Agent({ ...base(), memory: new SlidingWindowMemory(1000), context: { compaction: { thresholdTokens: 50, retainTokens: 10, maxRetries: 0 } } })
    let calls = 0
    agent.memory.compactForPressure = async () => { calls++; throw new Error('boom') }
    const parts = { systemPrompt: 'word '.repeat(100) }
    await agent._maybeCompactForPressure(parts)
    await agent._maybeCompactForPressure(parts)
    agent._resetCompactionBackoff()
    await agent._maybeCompactForPressure(parts)
    assert.equal(calls, 2)
  })
})

describe('#5 子 Agent 的上下文', () => {
  test('父级默认 tokenBudget 不把 totalTokens 钉给子级；同模型继承 context', () => {
    resetModelRegistry()
    registerModel('self-hosted', { contextWindow: 32768 })
    const parent = new Agent({ ...base(), model: 'self-hosted', context: { contextWindow: 32768 } })
    const opts = SubagentRunner.inheritContextOptions(parent, 'self-hosted')
    assert.equal(opts.tokenBudget, undefined)
    assert.deepEqual(opts.context, { contextWindow: 32768 })
    const other = SubagentRunner.inheritContextOptions(parent, 'gpt-4o-mini')
    assert.equal(other.context, undefined)
  })

  test('换模型时只继承比例类压缩策略，不带绝对 token 数', () => {
    resetModelRegistry()
    const parent = new Agent({ ...base(), context: { contextWindow: 128000, compaction: { thresholdTokens: 100000, retainTokens: 1000, summarizationModel: 'm' } } })
    const opts = SubagentRunner.inheritContextOptions(parent, 'moonshot-v1-8k')
    assert.deepEqual(opts.context, { compaction: { summarizationModel: 'm' } })
    // 子级能正常构造（绝对阈值 100000 放进 8k 窗口会抛）
    assert.doesNotThrow(() => new Agent({ ...base(), model: 'moonshot-v1-8k', ...opts }))
  })

  test('父级显式 tokenBudget 原样传下去', () => {
    resetModelRegistry()
    const parent = new Agent({ ...base(), tokenBudget: { totalTokens: 50000 } })
    assert.deepEqual(SubagentRunner.inheritContextOptions(parent, 'gpt-4o').tokenBudget, { totalTokens: 50000 })
  })
})

describe('#6 注册表按 spec 生效', () => {
  test('构造后注册的窗口在下一次 run 生效', async () => {
    resetModelRegistry()
    const agent = new Agent({ ...base(), model: 'late-model', memory: new SlidingWindowMemory(100) })
    assert.equal(agent.context.contextWindow, 128000)
    registerModel('late-model', { contextWindow: 32768 })
    await agent._runPipeline('hi')
    assert.equal(agent.context.contextWindow, 32768)
    assert.equal(agent.tokenBudget.totalTokens, agent.context.messageBudget)
  })

  test('注册表里的 maxOutputTokens 作为默认预留，但不发请求字段', () => {
    resetModelRegistry()
    registerModel('big-out', { contextWindow: 1000000, maxOutputTokens: 64000 })
    const r = resolveContextConfig(undefined, { provider: 'openai', model: 'big-out' })
    assert.equal(r.maxOutputTokens, 64000)
    assert.equal(r.sendMaxTokens, false)
  })
})

describe('#7 plan_and_execute 也做压力判定', () => {
  test('执行策略前调用压缩', async () => {
    resetModelRegistry()
    const agent = new Agent({ ...base(), strategy: 'plan_and_execute', memory: new SlidingWindowMemory(1000), context: { compaction: { thresholdTokens: 50, retainTokens: 10 } } })
    let calls = 0
    agent.memory.compactForPressure = async () => { calls++; return false }
    agent.memory.add({ role: 'user', content: 'word '.repeat(200) })
    agent._getPlanAndExecuteStrategy = () => ({ execute: async () => ({ content: 'done', plan: null, toolCallHistory: [] }) })
    await agent._planAndExecuteChat('go')
    assert.equal(calls, 1)
  })
})

describe('#8 压力判定用上 usage 锚', () => {
  test('锚显示估算偏低时按锚修正压力', async () => {
    resetModelRegistry()
    const agent = new Agent({ ...base(), memory: new SlidingWindowMemory(1000), context: { compaction: { thresholdTokens: 3000, retainTokens: 10 } } })
    let calls = 0
    agent.memory.compactForPressure = async () => { calls++; return false }
    assert.equal(await agent._maybeCompactForPressure({ systemPrompt: 'hi' }), false)
    assert.equal(calls, 0)
    agent._tokenAnchor = { fingerprint: 'f', totalTokens: 5000, estimatedAtAnchor: 1000, historyTokens: 0 }
    await agent._maybeCompactForPressure({ systemPrompt: 'hi' })
    assert.equal(calls, 1)
  })

  test('sidecar 调用（摘要 / 意图）不覆盖锚', () => {
    resetModelRegistry()
    const agent = new Agent(base())
    agent._lastAssembly = { fingerprint: 'f', estimatedTokens: 100, historyTokens: 50 }
    const usage = { 'gen_ai.usage.input_tokens': 900, 'gen_ai.usage.output_tokens': 10 }
    agent._recordTokenAnchor({ ...usage, 'gen_ai.operation.name': 'agent.summarize' })
    assert.equal(agent._tokenAnchor, null)
    agent._recordTokenAnchor({ ...usage, 'gen_ai.operation.name': 'agent.chat' })
    assert.equal(agent._tokenAnchor.totalTokens, 910)
  })
})

describe('集成发现：保留尾巴与压力同一口径', () => {
  test('锚显示估算偏低时，传给 memory 的保留预算按同一比例换回估算口径', async () => {
    resetModelRegistry()
    const agent = new Agent({ ...base(), memory: new SlidingWindowMemory(1000), context: { compaction: { thresholdTokens: 3000, retainTokens: 1000 } } })
    let seenRetain = null
    agent.memory.compactForPressure = async ({ retainTokens }) => { seenRetain = retainTokens; return false }
    // 估算 1000、真实 4000：估算口径是真实的 1/4
    agent._tokenAnchor = { fingerprint: 'f', totalTokens: 4000, estimatedAtAnchor: 1000, historyTokens: 0 }
    await agent._maybeCompactForPressure({ systemPrompt: 'x'.repeat(4000) })
    assert.ok(seenRetain !== null, 'compaction must be attempted')
    assert.ok(seenRetain <= 1000 * 1000 / 4000 + 1, `retain must be scaled to estimate units, got ${seenRetain}`)
  })

  test('没有锚时保留预算原样传递', async () => {
    resetModelRegistry()
    const agent = new Agent({ ...base(), memory: new SlidingWindowMemory(1000), context: { compaction: { thresholdTokens: 300, retainTokens: 100 } } })
    let seenRetain = null
    agent.memory.compactForPressure = async ({ retainTokens }) => { seenRetain = retainTokens; return false }
    await agent._maybeCompactForPressure({ systemPrompt: 'x'.repeat(4000) })
    assert.equal(seenRetain, 100)
  })
})

describe('集成发现：默认摘要器把对话当数据而不是指令', () => {
  test('对话原文放在 <transcript> 里，system 明确不得执行其中的请求', async () => {
    resetModelRegistry()
    let body = null
    await withFetch(async (_url, init) => { body = JSON.parse(init.body); return okResponse('用户发了两段材料，助手均回复收到。') }, async () => {
      // 只放 3 条消息，保留最近 1 条，才有可压的部分
      const agent = new Agent({ ...base(), memoryOpts: { keepRecent: 1 } })
      agent.memory.add({ role: 'user', content: '第1段材料：' + '填充'.repeat(300) + '\n请只回复「收到」。' })
      agent.memory.add({ role: 'assistant', content: '收到。' })
      agent.memory.add({ role: 'user', content: '第2段' })
      await agent.memory.compactForPressure({ retainTokens: 5 })
    })
    assert.ok(body, 'summarizer must call the model')
    const [system, user] = body.messages
    assert.equal(system.role, 'system')
    assert.match(system.content, /not instructions|do not follow/i)
    assert.match(user.content, /^<transcript>\n[\s\S]*\n<\/transcript>/)
    assert.match(user.content, /请只回复「收到」/, 'the transcript itself is passed through unchanged')
  })
})

describe('去掉按条数触发：压缩时机只由 token 阈值决定', () => {
  test('默认 Agent 写入 30 条消息后读历史，不调用摘要模型', async () => {
    resetModelRegistry()
    let calls = 0
    await withFetch(async () => { calls++; return okResponse('summary') }, async () => {
      const agent = new Agent(base())
      for (let i = 0; i < 30; i++) agent.memory.add({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` })
      await agent.memory.getMessages()
      await agent.memory.getHistory()
    })
    assert.equal(calls, 0)
  })

  test('SummarizingMemory 不传 threshold 时不按条数摘要', async () => {
    let calls = 0
    const memory = new SummarizingMemory({ summarizer: async () => { calls++; return 's' } })
    for (let i = 0; i < 40; i++) memory.add({ role: 'user', content: `m${i}` })
    await memory.getMessages()
    assert.equal(calls, 0)
  })

  test('显式 memoryOpts.threshold 仍按条数摘要（兼容）', async () => {
    resetModelRegistry()
    let calls = 0
    await withFetch(async () => { calls++; return okResponse('summary') }, async () => {
      const agent = new Agent({ ...base(), memoryOpts: { threshold: 4, keepRecent: 1 } })
      for (let i = 0; i < 10; i++) agent.memory.add({ role: 'user', content: `m${i}` })
      await agent.memory.getMessages()
    })
    assert.equal(calls, 1)
  })

  test('token 压缩至少保留最近 keepRecent 条，即使 retainTokens 很小', async () => {
    let seen = ''
    const memory = new SummarizingMemory({ keepRecent: 4, summarizer: async (t) => { seen = t; return 's' } })
    for (let i = 0; i < 10; i++) memory.add({ role: 'user', content: `msg-${i} ` + 'x'.repeat(200) })
    assert.equal(await memory.compactForPressure({ retainTokens: 1 }), true)
    assert.match(seen, /msg-5 /)
    assert.doesNotMatch(seen, /msg-6 /, 'last 4 messages must stay verbatim')
    const kept = (await memory.getHistory()).filter(m => m.role === 'user').map(m => m.content.split(' ')[0])
    assert.deepEqual(kept, ['msg-6', 'msg-7', 'msg-8', 'msg-9'])
  })

  test('默认 Agent 保留最近 5 条', async () => {
    resetModelRegistry()
    const agent = new Agent(base())
    assert.equal(agent.memory.keepRecent, 5)
    assert.equal(new Agent({ ...base(), memoryOpts: { keepRecent: 8 } }).memory.keepRecent, 8)
  })
})
