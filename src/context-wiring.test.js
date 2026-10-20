import { test, describe } from 'node:test'
import assert from 'node:assert'
import { Agent } from './agent.js'
import { resetModelRegistry } from './model-registry.js'
import { estimatePressure } from './context-window.js'
import { SlidingWindowMemory } from './memory.js'

const base = () => ({
  provider: 'openai',
  apiKey: 'test-key',
  model: 'gpt-4o',
  systemPrompt: 'be helpful',
})

describe('Agent 上下文接线', () => {
  test('默认窗口进入 this.context，并默认启用裁剪', () => {
    resetModelRegistry()
    const agent = new Agent(base())
    assert.equal(agent.context.contextWindow, 128000)
    assert.equal(agent.context.compaction.thresholdTokens, 102400)
    assert.equal(agent.tokenBudget.totalTokens, agent.context.messageBudget)
  })

  test('显式 tokenBudget.totalTokens 优先', () => {
    resetModelRegistry()
    const agent = new Agent({ ...base(), tokenBudget: { totalTokens: 50000 } })
    assert.equal(agent.tokenBudget.totalTokens, 50000)
  })

  test('显式 maxOutputTokens 出现在请求体，默认不出现', async () => {
    resetModelRegistry()
    const withReserve = new Agent({ ...base(), context: { maxOutputTokens: 4096 } })
    const { body } = await withReserve._buildSimpleBody([])
    assert.equal(body.max_tokens, 4096)

    const without = new Agent(base())
    const { body: plain } = await without._buildSimpleBody([])
    assert.equal('max_tokens' in plain, false)
  })

  test('outputTokenField 切换字段名', async () => {
    resetModelRegistry()
    const agent = new Agent({
      ...base(),
      context: { maxOutputTokens: 2048, outputTokenField: 'max_completion_tokens' },
    })
    const { body } = await agent._buildSimpleBody([])
    assert.equal(body.max_completion_tokens, 2048)
    assert.equal('max_tokens' in body, false)
  })

  test('压力超过阈值时调用压缩，低于阈值时不调用', async () => {
    resetModelRegistry()
    const agent = new Agent({ ...base(), context: { compaction: { thresholdTokens: 50, retainTokens: 10 } } })
    let calls = 0
    agent.memory.compactForPressure = async () => { calls++; return true }
    const compacted = await agent._maybeCompactForPressure({
      systemPrompt: 'word '.repeat(40),
      history: [],
      knowledge: '',
      tools: [],
    })
    assert.equal(compacted, true)
    assert.equal(calls, 1)

    const quiet = new Agent({ ...base(), context: { compaction: { thresholdTokens: 100000 } } })
    quiet.memory.compactForPressure = async () => { calls++; return true }
    assert.equal(await quiet._maybeCompactForPressure({ systemPrompt: 'hi' }), false)
    assert.equal(calls, 1)
  })

  test('compaction:false 时永不调用压缩', async () => {
    resetModelRegistry()
    const agent = new Agent({ ...base(), context: { compaction: false } })
    let calls = 0
    agent.memory.compactForPressure = async () => { calls++; return true }
    const result = await agent._maybeCompactForPressure({ systemPrompt: 'word '.repeat(1000) })
    assert.equal(result, false)
    assert.equal(calls, 0)
  })

  test('压缩失败不抛出，压力判定返回 false', async () => {
    resetModelRegistry()
    const agent = new Agent({ ...base(), context: { compaction: { thresholdTokens: 10, retainTokens: 1 } } })
    agent.memory.compactForPressure = async () => { throw new Error('boom') }
    const result = await agent._maybeCompactForPressure({ systemPrompt: 'word '.repeat(100) })
    assert.equal(result, false)
  })

  test('reset() 清空锚与上一轮压力状态', () => {
    resetModelRegistry()
    const agent = new Agent(base())
    agent._tokenAnchor = { totalTokens: 1, estimatedAtAnchor: 1 }
    agent.reset()
    assert.equal(agent._tokenAnchor, null)
  })

  test('simple path 把历史裁到 messageBudget，且保留最近一条', async () => {
    resetModelRegistry()
    // 大窗口的滑动记忆：排除摘要 / 滑窗截断的干扰，只考 simple path 自身的裁剪
    const agent = new Agent({
      ...base(),
      memory: new SlidingWindowMemory(1000),
      context: { contextWindow: 400, maxOutputTokens: 100, compaction: false },
    })
    for (let i = 0; i < 20; i++) {
      agent.memory.add({ role: 'user', content: `filler ${i} ` + 'x'.repeat(80) })
      agent.memory.add({ role: 'assistant', content: 'ok' })
    }
    agent.memory.add({ role: 'user', content: 'LATEST' })
    const { body } = await agent._buildSimpleBody([])
    const nonSystem = body.messages.filter(m => m.role !== 'system')
    assert.ok(nonSystem.length < 41, 'history must be trimmed')
    assert.equal(nonSystem.at(-1).content, 'LATEST')
  })

  test('llm.call 事件携带 gen_ai.request.max_tokens', async () => {
    resetModelRegistry()
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 1 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    try {
      const agent = new Agent({ ...base(), context: { maxOutputTokens: 256 } })
      const seen = []
      agent.on('llm.call', ev => seen.push(ev['gen_ai.request.max_tokens']))
      await agent.chat('hi')
      assert.ok(seen.includes(256))
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test('首轮压力不重复计入已写进 memory 的用户消息', async () => {
    resetModelRegistry()
    const userMessage = 'u'.repeat(400)
    const systemPrompt = 'be helpful'
    // 只算一次用户消息时的真实压力；阈值卡在它上方 1 token。
    const single = estimatePressure({ systemPrompt, history: [{ role: 'user', content: userMessage }] })
    const agent = new Agent({
      ...base(),
      memory: new SlidingWindowMemory(1000),
      context: { compaction: { thresholdTokens: single + 1, retainTokens: 1 } },
    })
    let calls = 0
    agent.memory.compactForPressure = async () => { calls++; return false }
    agent.memory.add({ role: 'user', content: userMessage })
    await agent._runPipeline(userMessage)
    assert.equal(calls, 0, 'pressure must count the stored user message once')
  })
})
