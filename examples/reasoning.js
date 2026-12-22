/**
 * 思考型模型的集成示例：思考内容回传 + reasoningEffort。
 *
 * 思考字段各家名字不同：DeepSeek / Kimi / MiMo / Qwen / GLM 用 `reasoning_content`，OpenRouter、
 * vLLM、Groq、Ollama 等用 `reasoning`。SDK 两个都认、按原名带回；本示例经 `reasoningText`
 * 读文本，所以对两种供应商都成立。
 *
 * 它补的是一个真实的洞：DeepSeek V4 / Kimi K3 / MiMo 的当前模型默认开思考，并要求后续
 * 请求把历史 assistant 的 `reasoning_content` 原样带回 —— DeepSeek 在请求带 `tools` 时
 * 缺失直接 400。旧版 SDK 落盘 assistant 时把它丢了，于是 ReAct 的第二轮必然被拒。
 *
 * 这也是一个**混合**用例：思考内容会穿过 memory、上下文计价、压缩、流式、子 Agent、
 * plan_and_execute 这些既有路径，所以每一幕都把新功能和一项旧功能放在一起跑：
 *
 *   1. 非流式多轮工具链 + 意图识别 / 工具过滤 + 默认 SummarizingMemory
 *   2. 同会话第二轮：上一轮全部思考内容跨轮带回（DeepSeek 带 tools 时的硬要求）
 *   3. 流式路径：reasoning 事件 + 流式拼出的思考内容落盘
 *   4. reasoningEffort 对比：同一题 low / high 各跑一次，打印实测 reasoning_tokens
 *   5. 非法强度原样交给供应商：SDK 只校验形状，取值由供应商裁决
 *   6. 子 Agent：同模型继承父级 reasoningEffort，子 Agent 自己的工具循环同样回传
 *   7. plan_and_execute：步内 ReAct 回传 + 每次调用带 reasoning_effort
 *   8. 上下文压缩：思考内容计入 token 估算，压缩后会话照常继续
 *
 * 断言判的是**发生了什么**（工具按依赖顺序被调到、答案里的数字对不对、memory 里有没有
 * 思考内容、子 agent 是否 succeeded），不是模型的措辞。任一条不成立以非 0 退出。
 * 第 4 幕的 token 数只打印、不设阈值 —— 那是供应商的行为，不是 SDK 的契约。
 *
 * 运行（需要真实 API Key 与思考型模型）：
 *
 *   DEEPSEEK_API_KEY=sk-xxx node examples/reasoning.js                 # 默认 deepseek-flash
 *   DEEPSEEK_API_KEY=sk-xxx MODEL=deepseek-v4-pro node examples/reasoning.js
 *   PROVIDER=xiaomi MIMO_API_KEY=sk-xxx MODEL=<思考型模型> node examples/reasoning.js
 *   REASONING_EFFORT=max REASONING_EFFORT_LOW=low DEEPSEEK_API_KEY=sk-xxx node examples/reasoning.js
 *
 * 取值各家不同（DeepSeek low/high/max；OpenAI none…xhigh；Kimi K3 low/high/max），
 * 换供应商时用 REASONING_EFFORT / REASONING_EFFORT_LOW 指定该家支持的值。
 */
import { Agent, defineTool, LlmApiError, estimatePressure, reasoningText } from '../src/index.js'

// ---------------------------------------------------------------------------
// 0. 配置
// ---------------------------------------------------------------------------

const KEY_BY_PROVIDER = {
  deepseek: process.env.DEEPSEEK_API_KEY,
  openai: process.env.OPENAI_API_KEY,
  qwen: process.env.DASHSCOPE_API_KEY || process.env.QWEN_API_KEY,
  moonshot: process.env.MOONSHOT_API_KEY,
  zhipu: process.env.ZHIPU_API_KEY,
  'x-grok': process.env.XAI_API_KEY || process.env.GROK_API_KEY,
  xiaomi: process.env.MIMO_API_KEY,
}
// 只给 DeepSeek 写默认型号：思考型模型名各家换得很快，其余供应商请显式 MODEL=...
const DEFAULT_MODEL_BY_PROVIDER = { deepseek: 'deepseek-flash' }

const PROVIDER = process.env.PROVIDER
  || Object.keys(KEY_BY_PROVIDER).find(p => KEY_BY_PROVIDER[p])
  || 'deepseek'
const API_KEY = KEY_BY_PROVIDER[PROVIDER] || process.env.LLM_API_KEY
const MODEL = process.env.MODEL || DEFAULT_MODEL_BY_PROVIDER[PROVIDER]
if (!API_KEY || !MODEL) {
  console.error(`需要 API Key 与思考型模型（当前 provider: ${PROVIDER}, model: ${MODEL ?? '(未设置)'}）：`)
  console.error('  DEEPSEEK_API_KEY=sk-xxx node examples/reasoning.js')
  console.error('  PROVIDER=<任意> LLM_API_KEY=sk-xxx MODEL=<思考型模型> [LLM_URL=...] node examples/reasoning.js')
  process.exit(1)
}
const LLM_URL = process.env.LLM_URL || undefined
const EFFORT = process.env.REASONING_EFFORT || 'high'
const EFFORT_LOW = process.env.REASONING_EFFORT_LOW || 'low'

// ---------------------------------------------------------------------------
// 1. 工具 —— 订单总价必须按依赖顺序查：订单 → SKU → 单价，模型至少要两轮工具调用
// ---------------------------------------------------------------------------

const ORDERS = {
  'A-1001': { sku: 'KB-7', qty: 3 },
  'B-2002': { sku: 'MS-2', qty: 5 },
  'C-3003': { sku: 'KB-7', qty: 2 },
}
const PRICES = { 'KB-7': 129, 'MS-2': 46 }
const total = id => ORDERS[id].qty * PRICES[ORDERS[id].sku]

const lookupOrder = defineTool({
  name: 'lookup_order',
  description: '按订单号查询订单，返回 SKU 与数量（不含价格）',
  parameters: {
    type: 'object',
    properties: { order_id: { type: 'string', description: '订单号，如 A-1001' } },
    required: ['order_id'],
  },
  execute: async ({ order_id }) => {
    const o = ORDERS[order_id]
    return o ? JSON.stringify({ order_id, sku: o.sku, qty: o.qty }) : `Error: no order "${order_id}"`
  },
})

const getPrice = defineTool({
  name: 'get_price',
  description: '按 SKU 查询单价（元）',
  parameters: {
    type: 'object',
    properties: { sku: { type: 'string', description: 'SKU，如 KB-7' } },
    required: ['sku'],
  },
  execute: async ({ sku }) => (sku in PRICES ? JSON.stringify({ sku, unit_price: PRICES[sku] }) : `Error: no sku "${sku}"`),
})

const calculate = defineTool({
  name: 'calculate',
  description: '计算数学表达式，如 3*129',
  parameters: {
    type: 'object',
    properties: { expression: { type: 'string', description: '只含数字与 + - * / ( )' } },
    required: ['expression'],
  },
  execute: async ({ expression }) => {
    if (!/^[\d\s+\-*/().]+$/.test(expression)) return 'Error: only digits and + - * / ( ) are allowed'
    return String(Function(`"use strict"; return (${expression})`)())
  },
})

const TOOLS = [lookupOrder, getPrice, calculate]
const SYSTEM = '你是订单助手。查订单总价时：先用 lookup_order 查 SKU 与数量，再用 get_price 查单价，'
  + '最后用 calculate 计算，不要心算或猜测。回答里给出最终金额的阿拉伯数字。请用中文回答。'

const base = extra => ({
  provider: PROVIDER, url: LLM_URL, apiKey: API_KEY, model: MODEL,
  systemPrompt: SYSTEM, tools: TOOLS, maxRounds: 16, reasoningEffort: EFFORT,
  ...extra,
})

// ---------------------------------------------------------------------------
// 2. 断言与观测
// ---------------------------------------------------------------------------

const checks = []
function check(label, ok, detail = '') {
  checks.push({ label, ok: !!ok, detail })
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
}
function section(title) {
  console.log(`\n${'━'.repeat(72)}\n${title}\n${'━'.repeat(72)}`)
}
const mentions = (text, n) => String(text ?? '').replace(/[,，\s]/g, '').includes(String(n))

/** 订阅工具调用，返回本 agent 至今的调用记录。 */
function trackTools(agent) {
  const calls = []
  agent.on('tool.call', p => calls.push({ name: p.name, args: p.arguments ?? {}, ok: p.ok }))
  return calls
}

/**
 * memory 里的 assistant 消息按"有没有思考内容"统计。思考字段的名字随供应商而变
 * （`reasoning_content` / `reasoning`），SDK 按原名保存，读文本一律经 `reasoningText`。
 */
async function reasoningStats(agent, from = 0) {
  const assistants = (await agent.memory.getMessages()).filter(m => m.role === 'assistant').slice(from)
  const withTools = assistants.filter(m => Array.isArray(m.tool_calls) && m.tool_calls.length > 0)
  const texts = assistants.map(reasoningText)
  return {
    assistants: assistants.length,
    toolTurns: withTools.length,
    toolTurnsCarrying: withTools.filter(m => reasoningText(m) !== undefined).length,
    nonEmpty: texts.filter(t => t).length,
    chars: texts.reduce((n, t) => n + (t?.length ?? 0), 0),
  }
}
const assistantCount = async agent => (await agent.memory.getMessages()).filter(m => m.role === 'assistant').length

function orderedLookup(calls, orderId, sku) {
  const i = calls.findIndex(c => c.name === 'lookup_order' && c.args.order_id === orderId)
  const j = calls.findIndex((c, k) => k > i && c.name === 'get_price' && c.args.sku === sku)
  return i !== -1 && j !== -1
}

function reportRun(agent) {
  const m = agent.getLastRunMetrics()
  return `rounds=${m?.totalRounds}, llmCalls=${m?.totalLlmCalls}, reasoning_tokens=${m?.usage?.reasoning_tokens ?? 'n/a'}`
}

console.log(`[llm] ${PROVIDER} / ${MODEL}，reasoningEffort=${EFFORT}（对比幕用 ${EFFORT_LOW}）`)

// ---------------------------------------------------------------------------
// 3. 各幕
// ---------------------------------------------------------------------------

const main = new Agent(base({ enableIntentRecognition: true }))
const mainCalls = trackTools(main)
let mainLlmCalls = 0
main.on('llm.call', () => { mainLlmCalls++ })

try {
  // ---- 第 1 幕 ----
  section('第 1 幕 · 非流式多轮工具链 + 意图识别（chat）')
  {
    // 问题里点明三步，是给意图识别 sidecar 看的：它只拿到工具**名**和用户消息，看不到系统提示
    // 与工具描述。只问"总价是多少"时，实测 6 次里有 2 次它只保留 lookup_order，工具过滤随之
    // 拿掉 get_price，主模型就无从算起。这是意图识别的既有限制，与思考内容无关。
    const reply = await main.chat('订单 A-1001 的总价是多少？（查订单拿 SKU 与数量 → 查单价 → 计算）')
    console.log(`  回答：${reply.replace(/\s+/g, ' ').slice(0, 160)}`)
    console.log(`  ${reportRun(main)}`)
    const s = await reasoningStats(main)
    // 模型不经思考直接发起工具调用时，供应商不给这个字段；memory 如实不写，出站时 SDK 补 ''。
    console.log(`  工具调用轮 ${s.toolTurns} 条，其中 ${s.toolTurnsCarrying} 条由供应商给出思考内容（其余出站补 ''）`)
    check('按依赖顺序调用 lookup_order(A-1001) → get_price(KB-7)', orderedLookup(mainCalls, 'A-1001', 'KB-7'))
    check(`答案含 ${total('A-1001')}`, mentions(reply, total('A-1001')))
    check('供应商返回的思考内容随 assistant 落盘（MODEL 需是思考型模型）', s.nonEmpty > 0, `${s.nonEmpty}/${s.assistants} 条 assistant 带非空思考，共 ${s.chars} 字`)
    check('意图识别 sidecar + 主循环都跑了（≥ 3 次 LLM 调用）', mainLlmCalls >= 3, `llm.call × ${mainLlmCalls}`)
  }

  // ---- 第 2 幕 ----
  section('第 2 幕 · 同会话第二轮：历史思考内容跨轮带回')
  {
    const before = await assistantCount(main)
    const callsBefore = mainCalls.length
    const reply = await main.chat('那订单 B-2002 呢？同样查订单 → 查单价 → 计算，再告诉我两单合计多少。')
    console.log(`  回答：${reply.replace(/\s+/g, ' ').slice(0, 160)}`)
    console.log(`  ${reportRun(main)}`)
    const s = await reasoningStats(main, before)
    const all = await reasoningStats(main)
    console.log(`  本轮新增 assistant ${s.assistants} 条（带非空思考 ${s.nonEmpty}）；会话累计带思考 ${all.nonEmpty} 条，这一轮请求全部带回`)
    check('第二轮没有被供应商拒绝，且按顺序查了 B-2002', orderedLookup(mainCalls.slice(callsBefore), 'B-2002', 'MS-2'))
    check(`答案含两单合计 ${total('A-1001') + total('B-2002')}`, mentions(reply, total('A-1001') + total('B-2002')))
    check('上一轮的思考内容仍在 memory 里（跨轮回传的来源）', all.nonEmpty >= 1 && all.nonEmpty >= s.nonEmpty)
  }

  // ---- 第 3 幕 ----
  section('第 3 幕 · 流式：reasoning 事件 + 流式拼出的思考内容落盘')
  {
    const before = await assistantCount(main)
    // 按轮切分 reasoning 事件：一轮的思考在该轮的工具执行（tool_start）之前吐完。
    const segments = []
    let open = false
    let toolStarts = 0
    let done = null
    for await (const ev of main.stream('订单 C-3003 的总价是多少？（查订单 → 查单价 → 计算）')) {
      if (ev.type === 'reasoning') {
        if (!open) { segments.push(''); open = true }
        segments[segments.length - 1] += ev.content
      } else if (ev.type === 'tool_start' || ev.type === 'tool_end') {
        open = false
        if (ev.type === 'tool_start') toolStarts++
      } else if (ev.type === 'done') {
        done = ev
      }
    }
    console.log(`  回答：${String(done?.content).replace(/\s+/g, ' ').slice(0, 160)}`)
    console.log(`  reasoning 段 × ${segments.length}，tool_start × ${toolStarts}，${reportRun(main)}`)
    const stored = (await main.memory.getMessages())
      .filter(m => m.role === 'assistant').slice(before)
      .map(reasoningText)
      .filter(r => r)
    check('流式吐出了 reasoning 事件', segments.length > 0)
    check(`流式答案含 ${total('C-3003')}，stopReason=completed`, mentions(done?.content, total('C-3003')) && done?.stopReason === 'completed')
    check('落盘的思考内容与流式吐出的逐字一致（每轮一条）',
      stored.length === segments.length && stored.every((r, i) => r === segments[i]),
      `落盘 ${stored.length} 段 / 流式 ${segments.length} 段`)
  }

  // ---- 第 4 幕 ----
  section(`第 4 幕 · reasoningEffort 对比（${EFFORT_LOW} vs ${EFFORT}，只打印、不设阈值）`)
  {
    const question = '一个数加上它的一半，再减去 6，等于 30。这个数是多少？最后一行只写数字。'
    const results = []
    for (const effort of [EFFORT_LOW, EFFORT]) {
      const a = new Agent(base({ tools: [], reasoningEffort: effort }))
      const reply = await a.chat(question)
      const s = await reasoningStats(a)
      results.push({ effort, reply, tokens: a.getLastRunMetrics()?.usage?.reasoning_tokens, chars: s.chars })
    }
    for (const r of results) console.log(`  ${r.effort.padEnd(6)} reasoning_tokens=${r.tokens ?? 'n/a'}，思考 ${r.chars} 字，答：${r.reply.trim().split('\n').pop()}`)
    check('两档强度都答对（24）', results.every(r => mentions(r.reply.trim().split('\n').pop(), 24)))
  }

  // ---- 第 5 幕 ----
  section('第 5 幕 · 非法强度原样交给供应商裁决')
  {
    // SDK 只校验"非空字符串"，不按某一家的枚举拦截 —— 否则 DeepSeek 的 max、OpenAI 的
    // xhigh 总有一个被误杀。所以这里能构造成功，取值是否合法由供应商在 HTTP 层回答。
    const a = new Agent(base({ tools: [], reasoningEffort: 'not-a-real-level' }))
    let outcome
    try {
      await a.chat('说 ok')
      outcome = { rejected: false }
    } catch (err) {
      outcome = { rejected: true, status: err instanceof LlmApiError ? err.status : null, message: err.message }
    }
    console.log(`  供应商：${outcome.rejected ? `拒绝（HTTP ${outcome.status}）${outcome.message.slice(0, 120)}` : '接受了这个值（该供应商不校验 reasoning_effort）'}`)
    check('构造期未拦截，请求真的带着该字段发出（被拒时为 4xx 的 LlmApiError）',
      !outcome.rejected || (outcome.status >= 400 && outcome.status < 500))
  }

  // ---- 第 6 幕 ----
  section('第 6 幕 · 子 Agent：同模型继承 reasoningEffort，子循环同样回传')
  {
    const orch = new Agent(base({
      systemPrompt: SYSTEM + ' 需要时可以用 agent 工具把成块的活派给 subagent。',
      subagents: { keepAlive: false },
    }))
    const spawned = []
    orch.on('agent.spawn', p => spawned.push(p))
    const reply = await orch.chat('请用 agent 工具派一个 subagent（run_in_background 设为 false）去查订单 C-3003 的总价，拿到结果后告诉我金额。')
    console.log(`  回答：${reply.replace(/\s+/g, ' ').slice(0, 160)}`)
    const handles = orch.subagents.registry.list({ includeFinished: true })
    console.log(`  subagents: ${handles.map(h => `${h.name}=${h.state}(effort=${h.model?.reasoningEffort ?? '-'})`).join(', ') || '(none)'}`)
    check('派出了 subagent', spawned.length > 0 && handles.length > 0)
    check('subagent 以 succeeded 收尾（它自己的工具循环没被供应商拒绝）', handles.length > 0 && handles.every(h => h.state === 'succeeded'))
    check(`subagent 继承了 reasoningEffort=${EFFORT}`, handles.length > 0 && handles.every(h => h.model?.reasoningEffort === EFFORT))
    check(`答案含 ${total('C-3003')}`, mentions(reply, total('C-3003')))
    await orch.closeSubagents()
  }

  // ---- 第 7 幕 ----
  section('第 7 幕 · plan_and_execute：步内回传 + 每次调用带 reasoning_effort')
  {
    const steps = []
    const planner = new Agent(base({
      strategy: 'plan_and_execute',
      planAndExecuteOpts: { onStepComplete: (_i, _ok, _r, step) => steps.push(step) },
    }))
    const reply = await planner.chat('分别算出订单 A-1001 和 B-2002 的总价，再求两单合计。')
    console.log(`  回答：${reply.replace(/\s+/g, ' ').slice(0, 160)}`)
    const traced = steps.flatMap(s => s.messages ?? []).filter(m => m.role === 'assistant')
    const carrying = traced.filter(m => reasoningText(m) !== undefined).length
    console.log(`  steps=${steps.length}（${steps.map(s => s.status).join(', ')}），步内 assistant 带思考 ${carrying}/${traced.length}`)
    check('所有步骤都 completed', steps.length > 0 && steps.every(s => s.status === 'completed'))
    check('步内 trace 的 assistant 带着思考字段', traced.length > 0 && carrying > 0)
    check(`答案含两单合计 ${total('A-1001') + total('B-2002')}`, mentions(reply, total('A-1001') + total('B-2002')))
  }

  // ---- 第 8 幕 ----
  section('第 8 幕 · 上下文压缩：思考内容计入估算，压缩后会话照常继续')
  {
    // 阈值 = 固定开销（系统提示 + 工具 schema）+ 1200，几轮带思考的工具链就会越线触发摘要。
    // 阈值必须明显高于固定开销，否则每轮都想压缩却没有可压的历史。摘要只读 content，思考内容不进摘要。
    const fixed = estimatePressure({ systemPrompt: SYSTEM, tools: TOOLS })
    const thresholdTokens = fixed + 1200
    console.log(`  固定开销约 ${fixed} token，压缩阈值 ${thresholdTokens}`)
    const small = new Agent(base({
      context: { contextWindow: 64000, compaction: { thresholdTokens, retainTokens: 300 } },
    }))
    const compactions = []
    small.on('context.compacted', p => compactions.push(p))
    const ids = ['A-1001', 'B-2002', 'C-3003', 'A-1001', 'B-2002']
    let last = ''
    let lastId = null
    for (const id of ids) {
      last = await small.chat(`订单 ${id} 的总价是多少？`)
      lastId = id
      if (compactions.length > 0 && id !== ids[0]) break
    }
    const msgs = await small.memory.getMessages()
    console.log(`  压缩 × ${compactions.length}，memory 现有 ${msgs.length} 条，最后一问 ${lastId} → ${last.replace(/\s+/g, ' ').slice(0, 80)}`)
    check('触发了 token 阈值压缩', compactions.length > 0)
    check(`压缩之后的那一问仍答对（${lastId} = ${total(lastId)}）`, mentions(last, total(lastId)))
  }
} catch (err) {
  check('全程无未捕获异常', false, `${err?.name}: ${err?.message}`)
  if (err instanceof LlmApiError) console.error(`  响应体：${err.body?.slice(0, 400)}`)
} finally {
  await main.closeSubagents?.()
}

// ---------------------------------------------------------------------------
// 4. 退出码
// ---------------------------------------------------------------------------

const failed = checks.filter(c => !c.ok)
console.log(`\n${'━'.repeat(72)}\n断言：${checks.length - failed.length}/${checks.length} 通过\n${'━'.repeat(72)}`)
if (failed.length > 0) {
  for (const f of failed) console.error(`  ❌ ${f.label}${f.detail ? ` — ${f.detail}` : ''}`)
  process.exitCode = 1
} else {
  console.log('\n全部通过：思考内容回传与 reasoningEffort 在既有路径上同时可用。')
}
