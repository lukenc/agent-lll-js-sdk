/**
 * 上下文控制示例 — 6 幕，混合用例。设计说明见 docs/design/context-control.md。
 *
 * 运行（真实供应商，任选其一）：
 *   OPENAI_API_KEY=sk-xxx   node examples/context-window.js
 *   DEEPSEEK_API_KEY=sk-xxx node examples/context-window.js
 *   PROVIDER=qwen DASHSCOPE_API_KEY=sk-xxx node examples/context-window.js
 *   PROVIDER=<任意> LLM_API_KEY=sk-xxx [LLM_URL=...] [MODEL=...] node examples/context-window.js
 *
 * 断言的是「机制发生了什么」：窗口怎么解析、摘要有没有写入、请求体有没有带
 * max_tokens、关闭压缩后历史有没有被裁剪 —— 不是模型怎么措辞。任何失败非零退出。
 *
 *   act 1  窗口注册表：别名注入、未知模型回退全局默认、互斥配置在构造时拒绝
 *   act 2  token 阈值触发摘要，与工具调用 + 意图识别同场
 *   act 3  显式 maxOutputTokens 进入请求体；默认不发
 *   act 4  compaction:false 只裁剪不摘要，请求仍发得出去
 *   act 5  流式路径同样压缩（agent.stream）
 *   act 6  reset 保留配置、清空锚
 */
import assert from 'node:assert'
import { Agent, defineTool, registerModel, setDefaultContextWindow } from '../src/index.js'

// 供应商与 Key 的解析 —— 与 examples/subagents.js 同一套。
const KEY_BY_PROVIDER = {
  openai: process.env.OPENAI_API_KEY,
  deepseek: process.env.DEEPSEEK_API_KEY,
  qwen: process.env.DASHSCOPE_API_KEY || process.env.QWEN_API_KEY,
  moonshot: process.env.MOONSHOT_API_KEY,
  zhipu: process.env.ZHIPU_API_KEY,
  'x-grok': process.env.XAI_API_KEY || process.env.GROK_API_KEY,
  xiaomi: process.env.MIMO_API_KEY,
}
const DEFAULT_MODEL_BY_PROVIDER = {
  openai: 'gpt-4o-mini',
  deepseek: 'deepseek-chat',
  qwen: 'qwen-plus',
  moonshot: 'moonshot-v1-8k',
  zhipu: 'glm-4',
  'x-grok': 'grok-2-latest',
  xiaomi: 'mimo-v2.5',
}
const PROVIDER = process.env.PROVIDER
  || Object.keys(KEY_BY_PROVIDER).find(p => KEY_BY_PROVIDER[p])
  || 'openai'
const API_KEY = KEY_BY_PROVIDER[PROVIDER] || process.env.LLM_API_KEY
const MODEL = process.env.MODEL || DEFAULT_MODEL_BY_PROVIDER[PROVIDER] || 'gpt-4o-mini'
const LLM_URL = process.env.LLM_URL || undefined

if (!API_KEY) {
  console.error(`需要 API Key（当前 provider: ${PROVIDER}）：`)
  console.error('  OPENAI_API_KEY=sk-xxx node examples/context-window.js')
  console.error('  DEEPSEEK_API_KEY=sk-xxx node examples/context-window.js')
  console.error('  PROVIDER=<任意> LLM_API_KEY=sk-xxx [LLM_URL=...] node examples/context-window.js')
  process.exit(1)
}

const base = {
  provider: PROVIDER,
  apiKey: API_KEY,
  model: MODEL,
  ...(LLM_URL ? { url: LLM_URL } : {}),
  systemPrompt: '你是简洁的助手，回答尽量一句话。',
}

const add = defineTool({
  name: 'add',
  description: '把两个整数相加',
  parameters: {
    type: 'object',
    properties: { a: { type: 'integer' }, b: { type: 'integer' } },
    required: ['a', 'b'],
  },
  execute: async ({ a, b }) => String(a + b),
})

// ---- act 1：窗口注册与注入（纯配置，不打网络）----
setDefaultContextWindow(131072)
registerModel('my-alias', { contextWindow: 1000000, maxOutputTokens: 64000 })
const a1 = new Agent({ ...base, model: 'my-alias', context: { maxOutputTokens: 64000 } })
assert.equal(a1.context.contextWindow, 1000000)
assert.equal(a1.context.messageBudget, 1000000 - 64000)
console.log('[act 1] alias window =', a1.context.contextWindow, 'budget =', a1.context.messageBudget)

const a1b = new Agent({ ...base, model: 'unknown-self-hosted' })
assert.equal(a1b.context.contextWindow, 131072)
assert.equal(a1b.context.source, 'default')
console.log('[act 1] unknown model falls back to', a1b.context.contextWindow)

assert.throws(
  () => new Agent({ ...base, context: { compaction: { thresholdRatio: 0.8, thresholdTokens: 1000 } } }),
  RangeError,
)
console.log('[act 1] mutually exclusive threshold rejected at construction')


// 每轮约 400 字的背景材料，让历史以可预期的速度增长（实测：不加时每轮只涨约 65 个估算 token）。
const FILLER = '项目背景：这是一段用于撑大上下文的说明文字，内容本身不重要。'.repeat(14)

// ---- act 2：token 阈值触发摘要 + 工具调用 + 意图识别 ----
const a2 = new Agent({
  ...base,
  tools: [add],
  enableIntentRecognition: true,
  context: { contextWindow: 8192, maxOutputTokens: 512, compaction: { thresholdTokens: 600, retainTokens: 150 } },
})
let compacted = 0
let toolCalls = 0
a2.on('context.compacted', (ev) => { if (ev.changed) compacted++ })
a2.on('context.compact_failed', (ev) => console.log('  [act 2] compaction failed:', ev.error))
a2.on('tool.call', () => { toolCalls++ })
for (let i = 1; i <= 6; i++) {
  const reply = await a2.chat(`${FILLER}\n第 ${i} 轮：请用 add 工具计算 ${i * 11} + ${i * 7}，再用一句话复述结果并说明这是第几轮。`)
  assert.ok(typeof reply === 'string' && reply.length > 0, 'every round must produce a reply')
}
assert.ok(toolCalls >= 1, 'tool calls must still work alongside compaction')
assert.ok(compacted >= 1, 'expected at least one token-threshold compaction')
assert.ok(a2.memory.lastSummary, 'summary must be written into memory')
console.log('[act 2] 6 rounds, tool calls =', toolCalls, 'compactions =', compacted)

// ---- act 3：显式 maxOutputTokens 进入请求体；默认不发 ----
const seen = []
const a3 = new Agent({ ...base, context: { maxOutputTokens: 256 } })
a3.on('llm.call', (ev) => { if (ev['gen_ai.operation.name'] !== 'agent.summarize') seen.push(ev['gen_ai.request.max_tokens']) })
await a3.chat('只回复 OK')
assert.ok(seen.length > 0 && seen.every(v => v === 256), `expected max_tokens 256, got ${JSON.stringify(seen)}`)
console.log('[act 3] request carried max_tokens =', seen[0])

const seenPlain = []
const a3b = new Agent(base)
a3b.on('llm.call', (ev) => seenPlain.push(ev['gen_ai.request.max_tokens']))
await a3b.chat('只回复 OK')
assert.ok(seenPlain.length > 0 && seenPlain.every(v => v === null), `expected no max_tokens, got ${JSON.stringify(seenPlain)}`)
console.log('[act 3] default request carries no max_tokens')

// ---- act 4：compaction:false 只裁剪，不摘要 ----
const a4 = new Agent({ ...base, context: { contextWindow: 1500, maxOutputTokens: 200, compaction: false } })
let a4Summarize = 0
a4.on('llm.call', (ev) => { if (ev['gen_ai.operation.name'] === 'agent.summarize') a4Summarize++ })
let a4Compacted = 0
a4.on('context.compacted', () => { a4Compacted++ })
const a4Trimmed = []
a4.on('context.assembled', (ev) => a4Trimmed.push(ev.trimmed))
// 12 轮 = 24 条消息，越过默认 SummarizingMemory 的 20 条阈值：旧的按条数摘要也必须关掉。
for (let i = 1; i <= 12; i++) {
  const reply = await a4.chat(`记住第 ${i} 条：${FILLER}${FILLER} 只回复"已记住 ${i}"。`)
  assert.ok(typeof reply === 'string' && reply.length > 0, 'trimmed requests must still be answered')
}
assert.equal(a4Compacted, 0, 'compaction:false must never summarize')
assert.equal(a4Summarize, 0, 'no summarizer call of any kind when compaction is off')
assert.equal(a4.memory.lastSummary, null)
assert.ok(a4Trimmed.includes(true), 'over-window history must be trimmed')
console.log('[act 4] no summaries; trimmed rounds =', a4Trimmed.filter(Boolean).length)

// ---- act 5：流式路径同样压缩 ----
const a5 = new Agent({
  ...base,
  tools: [add],
  context: { contextWindow: 8192, maxOutputTokens: 512, compaction: { thresholdTokens: 600, retainTokens: 150 } },
})
let a5Compacted = 0
a5.on('context.compacted', (ev) => { if (ev.changed) a5Compacted++ })
for (let i = 1; i <= 5; i++) {
  let text = ''
  for await (const ev of a5.stream(`${FILLER}\n第 ${i} 轮（流式）：用 add 算 ${i} + ${i * 3}，并用一句话复述结果。`)) {
    if (ev.type === 'delta') text += ev.content
  }
  assert.ok(text.length > 0, 'stream must yield text')
}
assert.ok(a5Compacted >= 1, 'stream path must compact too')
console.log('[act 5] stream rounds = 5, compactions =', a5Compacted)

// ---- act 6：reset 后窗口配置保持、锚清空 ----
a2.reset()
assert.equal(a2.context.contextWindow, 8192)
assert.equal(a2._tokenAnchor, null)
console.log('[act 6] reset keeps context config and clears the token anchor')

console.log('\nALL PASS')
