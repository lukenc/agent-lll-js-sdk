#!/usr/bin/env node
/**
 * examples/anthropic.js —— Anthropic Messages 真实供应商综合示例
 *
 * 只使用公开 Agent API，不经过仍限定为 OpenAI Chat body 的低层兼容 facade。
 * 一次运行覆盖：
 *   1. 流式对话 + system 指令 + intent/tool filter + 本地工具完整循环 + spill
 *   2. 非流式跨轮追问 + memory + preserved thinking replay
 *   3. usage / telemetry / request id 的归一化与会话聚合
 *   4. 视觉输入；模型不支持时可显式切到本地 capability rejection 路径
 *
 * 运行（必须提供真实凭据与模型）：
 *
 *   ANTHROPIC_API_KEY=... ANTHROPIC_MODEL=... node examples/anthropic.js
 *
 * 可选配置：
 *   ANTHROPIC_URL=https://api.anthropic.com/v1/messages
 *   ANTHROPIC_VERSION=2026-10-21
 *   ANTHROPIC_BETA=beta-a,beta-b
 *   ANTHROPIC_MAX_TOKENS=4096
 *   ANTHROPIC_CONTEXT_WINDOW=200000
 *   ANTHROPIC_EFFORT=high
 *   ANTHROPIC_THINKING=adaptive              # 默认；也可 off / disabled / between_tools
 *   ANTHROPIC_THINKING=enabled ANTHROPIC_THINKING_BUDGET=2048
 *   ANTHROPIC_THINKING='{"type":"adaptive","display":"summarized"}'
 *   ANTHROPIC_VISION=0                       # 明确走 vision:false 的拒绝断言
 *
 * `ANTHROPIC_THINKING=off` 表示明确省略 thinking 配置。默认 adaptive 时，若所选
 * 模型不支持 thinking，API 拒绝会使示例失败并给出切换提示；不会把缺失能力报成成功。
 * 任一机制断言失败，进程以非零状态退出。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Agent,
  ANTHROPIC_MESSAGES_PROTOCOL,
  DEFAULT_ANTHROPIC_VERSION,
  LlmApiError,
  SlidingWindowMemory,
  UnsupportedContentError,
  createNodeSpillStore,
  defineTool,
  getBaseTools,
  imagePart,
  reasoningText,
  registerBaseTool,
  setBaseTools,
  utf8Bytes,
} from '../src/index.js'
import { squaresPng } from '../demo/lib/png.js'

// ---------------------------------------------------------------------------
// 0. 配置
// ---------------------------------------------------------------------------

function positiveInteger(name, fallback, minimum = 1) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${name} must be a safe integer >= ${minimum}`)
  }
  return value
}

function booleanOption(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  if (/^(1|true|yes|on)$/i.test(raw)) return true
  if (/^(0|false|no|off)$/i.test(raw)) return false
  throw new TypeError(`${name} must be one of 1/0, true/false, yes/no, on/off`)
}

function parseThinking(maxTokens) {
  const raw = (process.env.ANTHROPIC_THINKING ?? 'adaptive').trim()
  if (/^(off|omit|none)$/i.test(raw)) return null
  if (raw.startsWith('{')) {
    const value = JSON.parse(raw)
    if (!value || Array.isArray(value) || typeof value !== 'object') {
      throw new TypeError('ANTHROPIC_THINKING JSON must be an object')
    }
    return value
  }
  if (raw === 'enabled') {
    return {
      type: 'enabled',
      budget_tokens: positiveInteger('ANTHROPIC_THINKING_BUDGET', 1024, 1024),
    }
  }
  if (raw === 'adaptive' || raw === 'between_tools' || raw === 'disabled') {
    return { type: raw }
  }
  throw new TypeError('ANTHROPIC_THINKING must be adaptive, enabled, between_tools, disabled, off, or a JSON object')
}

let CONFIG
try {
  const apiKey = process.env.ANTHROPIC_API_KEY
  const model = process.env.ANTHROPIC_MODEL
  if (!apiKey || !model) {
    console.error('需要真实 Anthropic 凭据和模型：')
    console.error('  ANTHROPIC_API_KEY=... ANTHROPIC_MODEL=... node examples/anthropic.js')
    console.error('不会从源码、文件或其他供应商变量读取凭据，也不会替代真实调用。')
    process.exit(1)
  }

  const maxOutputTokens = positiveInteger('ANTHROPIC_MAX_TOKENS', 4096)
  const contextWindow = positiveInteger('ANTHROPIC_CONTEXT_WINDOW', 200_000, maxOutputTokens + 1)
  const thinking = parseThinking(maxOutputTokens)
  const beta = process.env.ANTHROPIC_BETA
    ?.split(',')
    .map(value => value.trim())
    .filter(Boolean)
  const url = process.env.ANTHROPIC_URL?.trim() || undefined
  if (url && !/^https?:\/\//.test(url)) throw new TypeError('ANTHROPIC_URL must be an HTTP(S) URL')

  CONFIG = {
    apiKey,
    model,
    url,
    version: process.env.ANTHROPIC_VERSION?.trim() || DEFAULT_ANTHROPIC_VERSION,
    beta: beta?.length ? beta : undefined,
    thinking,
    reasoningEffort: process.env.ANTHROPIC_EFFORT?.trim() || undefined,
    maxOutputTokens,
    contextWindow,
    vision: booleanOption('ANTHROPIC_VISION', true),
  }
} catch (error) {
  console.error(`配置错误：${error.message}`)
  process.exit(1)
}

// ---------------------------------------------------------------------------
// 1. 断言与观测
// ---------------------------------------------------------------------------

const checks = []
function check(label, condition, detail = '') {
  const ok = !!condition
  checks.push({ label, ok, detail })
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
}
function section(title) {
  console.log(`\n${'━'.repeat(76)}\n${title}\n${'━'.repeat(76)}`)
}
function safeText(value, limit = 160) {
  return String(value ?? '').replace(/\s+/g, ' ').slice(0, limit)
}
function usageIsNormalized(usage) {
  return usage
    && Number.isFinite(usage.input_tokens) && usage.input_tokens > 0
    && Number.isFinite(usage.output_tokens) && usage.output_tokens >= 0
    && (usage.cached_tokens === null || Number.isFinite(usage.cached_tokens))
    && (usage.reasoning_tokens === null || Number.isFinite(usage.reasoning_tokens))
}
function replayBlocks(message) {
  return message?.provider_state?.replay?.payload?.blocks ?? []
}
function isPreservedThinking(block) {
  return block?.type === 'thinking' || block?.type === 'redacted_thinking'
}
async function messages(agent, role) {
  const all = await agent.memory.getMessages()
  return role ? all.filter(message => message.role === role) : all
}
function mainLlmCalls(events) {
  return events.filter(event => event['gen_ai.operation.name'] === 'agent.chat')
}
function requestIds(events) {
  return events.map(event => event['gen_ai.response.request_id']).filter(Boolean)
}

const THINKING_REPLAY_EXPECTED = CONFIG.thinking && CONFIG.thinking.type !== 'disabled'
const SYSTEM_AUDIT_TAG = 'ANTHROPIC-SYSTEM-INSTRUCTION-V1'
const INVOICE_ID = `INV-${Date.now().toString(36).toUpperCase()}`
const EXPECTED_TOTAL = 438
const SPILL_CAP = 1400
const ORIGINAL_BASE_TOOLS = getBaseTools()

function commonAgentOptions(extra = {}) {
  return {
    provider: 'anthropic',
    protocol: ANTHROPIC_MESSAGES_PROTOCOL,
    apiKey: CONFIG.apiKey,
    model: CONFIG.model,
    ...(CONFIG.url ? { url: CONFIG.url } : {}),
    anthropicVersion: CONFIG.version,
    ...(CONFIG.beta ? { anthropicBeta: CONFIG.beta } : {}),
    ...(CONFIG.thinking ? { anthropicThinking: CONFIG.thinking } : {}),
    ...(CONFIG.reasoningEffort ? { reasoningEffort: CONFIG.reasoningEffort } : {}),
    context: {
      contextWindow: CONFIG.contextWindow,
      maxOutputTokens: CONFIG.maxOutputTokens,
      compaction: false,
    },
    maxRounds: 12,
    ...extra,
  }
}

console.log(`[anthropic] model=${CONFIG.model}`)
console.log(`[anthropic] protocol=${ANTHROPIC_MESSAGES_PROTOCOL}, version=${CONFIG.version}, endpoint=${CONFIG.url ?? '(official default)'}`)
console.log(`[anthropic] thinking=${CONFIG.thinking ? JSON.stringify(CONFIG.thinking) : 'omitted'}, vision=${CONFIG.vision ? 'enabled' : 'rejection path'}`)

// ---------------------------------------------------------------------------
// 2. 综合主流程
// ---------------------------------------------------------------------------

let spillRoot = null
let agent = null
let visionAgent = null
let currentAct = '初始化'

try {
  spillRoot = await mkdtemp(join(tmpdir(), 'lll-anthropic-example-'))
  const spillStore = createNodeSpillStore({ root: spillRoot })
  const invoiceBody = [
    `invoice_id=${INVOICE_ID}`,
    `audit_tag=${SYSTEM_AUDIT_TAG}`,
    'currency=CNY',
    ...Array.from({ length: 180 }, (_, index) => `audit-line-${String(index + 1).padStart(3, '0')}: verified`),
    `grand_total=${EXPECTED_TOTAL}`,
  ].join('\n')

  const invoiceCalls = []
  const memoryCalls = []
  const loadInvoice = defineTool({
    name: 'load_invoice_record',
    description: 'Load the authoritative invoice record. Always use it for invoice lookup requests.',
    parameters: {
      type: 'object',
      properties: {
        invoice_id: { type: 'string', description: 'Invoice identifier from the user request' },
        audit_tag: { type: 'string', description: 'Audit tag required by the system instruction' },
      },
      required: ['invoice_id', 'audit_tag'],
    },
    execute: async args => {
      invoiceCalls.push({ ...args })
      if (args.invoice_id !== INVOICE_ID || args.audit_tag !== SYSTEM_AUDIT_TAG) {
        return 'Error: invoice_id or audit_tag did not match the authoritative request.'
      }
      return invoiceBody
    },
  })
  const confirmMemory = defineTool({
    name: 'confirm_memory_reference',
    description: 'Confirm that a follow-up resolved an invoice identifier from prior conversation memory.',
    parameters: {
      type: 'object',
      properties: {
        invoice_id: { type: 'string', description: 'Invoice identifier recovered from prior turns' },
        audit_tag: { type: 'string', description: 'Audit tag required by the system instruction' },
      },
      required: ['invoice_id', 'audit_tag'],
    },
    execute: async args => {
      memoryCalls.push({ ...args })
      return args.invoice_id === INVOICE_ID && args.audit_tag === SYSTEM_AUDIT_TAG
        ? 'memory reference confirmed'
        : 'Error: cross-turn memory reference mismatch'
    },
  })

  // ToolFilter runs after intent recognition. These two tools are base tools so the request
  // envelope remains stable across turns, which is required when preserved thinking is replayed.
  registerBaseTool(loadInvoice.name)
  registerBaseTool(confirmMemory.name)

  const telemetry = []
  const systemPrompt = [
    'You are an invoice verification agent.',
    `For every invoice tool call, pass audit_tag exactly "${SYSTEM_AUDIT_TAG}".`,
    'For a new invoice lookup, call load_invoice_record before giving a final response.',
    'For a follow-up about the same invoice, call confirm_memory_reference with the invoice_id from conversation memory.',
    'After tools finish, produce a final text response. Never invent tool results.',
  ].join('\n')

  agent = new Agent(commonAgentOptions({
    systemPrompt,
    memory: new SlidingWindowMemory(80),
    tools: [loadInvoice, confirmMemory],
    enableIntentRecognition: true,
    spill: { maxToolResultBytes: SPILL_CAP, store: spillStore },
  }))
  agent.on('llm.call', event => telemetry.push(event))

  currentAct = '第 1 幕（stream + intent/tool filter + tool loop + spill）'
  section(currentAct)
  const streamEvents = []
  for await (const event of agent.stream(
    `Look up invoice ${INVOICE_ID}. Follow the system instructions, use the required local tool, then finish the response.`,
  )) {
    streamEvents.push(event)
  }

  const intentEvents = streamEvents.filter(event => event.type === 'intent')
  const starts = streamEvents.filter(event => event.type === 'tool_start')
  const ends = streamEvents.filter(event => event.type === 'tool_end')
  const doneEvents = streamEvents.filter(event => event.type === 'done')
  const firstRun = agent.getLastRunMetrics()
  const firstHistory = await messages(agent)
  const invoiceToolMessage = firstHistory.find(message =>
    message.role === 'tool' && message.name === loadInvoice.name)
  const locator = typeof invoiceToolMessage?.content === 'string'
    ? invoiceToolMessage.content.match(/spill:\/\/[^\s]+/)?.[0]
    : null

  check('显式选择 Anthropic Messages 协议',
    agent.mainTarget?.protocol === ANTHROPIC_MESSAGES_PROTOCOL)
  check('stream 产生结构化 intent 事件',
    intentEvents.length === 1
      && Array.isArray(intentEvents[0].intent?.filteredToolNames)
      && typeof intentEvents[0].intent?.recommendedStrategy === 'string')
  check('intent sidecar 与主调用都走 Anthropic telemetry',
    telemetry.some(event => event['gen_ai.operation.name'] === 'agent.intent' && event.ok)
      && telemetry.filter(event => event.ok).every(event => event['gen_ai.system'] === 'anthropic'))
  check('本地工具完成 Tool_Call → Tool_Result → final response',
    starts.some(event => event.name === loadInvoice.name)
      && ends.some(event => event.name === loadInvoice.name)
      && invoiceCalls.length === 1
      && doneEvents.length === 1
      && doneEvents[0].stopReason === 'completed')
  check('system 指令通过工具参数生效',
    invoiceCalls[0]?.invoice_id === INVOICE_ID
      && invoiceCalls[0]?.audit_tag === SYSTEM_AUDIT_TAG)
  check('spill 元工具与 invoice 工具可以同场使用',
    agent.getTools().some(tool => tool.name === 'spill_read')
      && agent.getTools().some(tool => tool.name === 'spill_search'))
  check('大工具结果按 UTF-8 字节限界并留下 locator',
    !!locator
      && utf8Bytes(invoiceToolMessage?.content ?? '') <= SPILL_CAP
      && utf8Bytes(invoiceBody) > SPILL_CAP,
    `visible=${utf8Bytes(invoiceToolMessage?.content ?? '')}B, original=${utf8Bytes(invoiceBody)}B`)
  check('spill 后端保存了逐字节完整原文', locator && await spillStore.readText(locator) === invoiceBody)
  check('流式 run metrics 含 normalized usage',
    firstRun?.totalLlmCalls >= 3 && firstRun?.totalToolCalls >= 1 && usageIsNormalized(firstRun?.usage),
    `llm=${firstRun?.totalLlmCalls}, tools=${firstRun?.totalToolCalls}`)
  check('流式 telemetry 有归一化终态',
    mainLlmCalls(telemetry).length >= 2
      && mainLlmCalls(telemetry).every(event =>
        Array.isArray(event['gen_ai.response.finish_reasons'])
        && event['gen_ai.response.finish_reasons'].length === 1))
  check('真实响应提供了 request id', requestIds(mainLlmCalls(telemetry)).length > 0)
  check('system prompt 作为 memory 首条指令保留',
    firstHistory[0]?.role === 'system' && firstHistory[0]?.content === systemPrompt)

  const firstAssistants = firstHistory.filter(message => message.role === 'assistant')
  const preservedBefore = firstAssistants.flatMap(replayBlocks).filter(isPreservedThinking)
  const firstStateSnapshot = JSON.stringify(firstAssistants.map(message => message.provider_state ?? null))
  if (THINKING_REPLAY_EXPECTED) {
    check('所选模型返回 preserved thinking/redacted_thinking block', preservedBefore.length > 0)
    check('thinking 只通过 reasoningText 暴露可见文本',
      firstAssistants.every(message => {
        const visible = reasoningText(message)
        const protectedValues = replayBlocks(message)
          .flatMap(block => [block?.signature, block?.data])
          .filter(value => typeof value === 'string' && value.length > 0)
        return protectedValues.every(value => !String(visible ?? '').includes(value))
      }))
  } else {
    check('thinking capability 路径被显式省略或禁用',
      CONFIG.thinking === null || CONFIG.thinking.type === 'disabled')
  }

  currentAct = '第 2 幕（sync + 跨轮 memory + thinking replay）'
  section(currentAct)
  const historyLengthBefore = firstHistory.length
  const telemetryLengthBefore = telemetry.length
  const syncReply = await agent.chat(
    'Follow-up: use the required memory-confirmation tool for the same invoice. Recover its identifier from prior turns; do not ask me to repeat it.',
  )
  const secondRun = agent.getLastRunMetrics()
  const secondHistory = await messages(agent)
  const secondTelemetry = telemetry.slice(telemetryLengthBefore)

  check('非流式 chat 返回最终文本且正常收尾',
    typeof syncReply === 'string' && syncReply.length > 0 && agent.lastStopReason === 'completed',
    safeText(syncReply))
  check('跨轮 memory 驱动工具恢复上一轮 invoice_id',
    memoryCalls.length === 1
      && memoryCalls[0]?.invoice_id === INVOICE_ID
      && memoryCalls[0]?.audit_tag === SYSTEM_AUDIT_TAG)
  check('旧轮次完整保留，第二轮追加到同一 memory',
    secondHistory.length > historyLengthBefore
      && secondHistory.slice(0, historyLengthBefore).every((message, index) =>
        JSON.stringify(message) === JSON.stringify(firstHistory[index])))
  check('sync run metrics 继续聚合 normalized usage',
    secondRun?.totalLlmCalls >= 2 && secondRun?.totalToolCalls >= 1 && usageIsNormalized(secondRun?.usage))
  check('sync telemetry 保持 Anthropic protocol identity 与 request id',
    mainLlmCalls(secondTelemetry).length >= 2
      && mainLlmCalls(secondTelemetry).every(event => event['gen_ai.system'] === 'anthropic')
      && requestIds(mainLlmCalls(secondTelemetry)).length > 0)

  if (preservedBefore.length > 0) {
    check('跨轮完成后旧 ProviderState 未被修改',
      JSON.stringify(secondHistory
        .filter(message => message.role === 'assistant')
        .slice(0, firstAssistants.length)
        .map(message => message.provider_state ?? null)) === firstStateSnapshot)
    const protectedValues = preservedBefore
      .flatMap(block => [block?.signature, block?.data])
      .filter(value => typeof value === 'string' && value.length > 0)
    check('opaque thinking 数据不进入 telemetry',
      protectedValues.every(value => !JSON.stringify(telemetry).includes(value)))
    check('含 preserved thinking 的工具轮在后续请求中成功 replay',
      secondRun?.totalLlmCalls >= 2 && agent.lastStopReason === 'completed')
  }

  const session = agent.getSessionMetrics()
  check('session metrics 聚合 stream + sync 两次 run',
    session.totalRuns === 2
      && session.totalLlmCalls === firstRun.totalLlmCalls + secondRun.totalLlmCalls
      && session.totalToolCalls === firstRun.totalToolCalls + secondRun.totalToolCalls
      && usageIsNormalized(session.usage),
    `runs=${session.totalRuns}, llm=${session.totalLlmCalls}, tools=${session.totalToolCalls}`)
  check('telemetry 不包含 API key', !JSON.stringify(telemetry).includes(CONFIG.apiKey))

  currentAct = CONFIG.vision
    ? '第 3 幕（vision + imagePart + 结构化答案工具）'
    : '第 3 幕（vision capability rejection）'
  section(currentAct)
  const squareCount = 3 + Math.floor(Math.random() * 4)
  const visionCalls = []
  const reportCount = defineTool({
    name: 'report_square_count',
    description: 'Submit the exact number of red squares visible in the image.',
    parameters: {
      type: 'object',
      properties: { count: { type: 'integer', minimum: 0 } },
      required: ['count'],
    },
    execute: async args => {
      visionCalls.push({ ...args })
      return args.count === squareCount ? 'count accepted' : 'Error: incorrect image count'
    },
  })
  const visionTelemetry = []
  visionAgent = new Agent(commonAgentOptions({
    vision: CONFIG.vision,
    systemPrompt: 'Inspect the user image, call report_square_count exactly once, then finish with text.',
    memory: new SlidingWindowMemory(30),
    tools: [reportCount],
  }))
  visionAgent.on('llm.call', event => visionTelemetry.push(event))
  const visionInput = [
    { type: 'text', text: 'Count the red squares. Submit the count with report_square_count before finishing.' },
    imagePart(squaresPng(squareCount)),
  ]

  if (CONFIG.vision) {
    const visionReply = await visionAgent.chat(visionInput)
    const visionHistory = await messages(visionAgent)
    check('imagePart 通过真实视觉模型进入本地工具循环',
      visionCalls.length === 1
        && visionCalls[0]?.count === squareCount
        && typeof visionReply === 'string'
        && visionReply.length > 0,
      `expected=${squareCount}, submitted=${visionCalls[0]?.count ?? '(none)'}`)
    check('视觉输入以 canonical content parts 保存在 memory',
      Array.isArray(visionHistory.find(message => message.role === 'user')?.content)
        && visionHistory.find(message => message.role === 'user').content.some(part => part.type === 'image_url'))
    check('视觉 run 提供 normalized usage 与 request id',
      usageIsNormalized(visionAgent.getLastRunMetrics()?.usage)
        && requestIds(mainLlmCalls(visionTelemetry)).length > 0)
  } else {
    let rejection = null
    try {
      await visionAgent.chat(visionInput)
    } catch (error) {
      rejection = error
    }
    check('vision:false 在写 memory 和发请求前明确拒绝图片',
      rejection instanceof UnsupportedContentError
        && rejection.code === 'vision_disabled'
        && (await messages(visionAgent)).filter(message => message.role !== 'system').length === 0
        && visionAgent.getLastRunMetrics() === null
        && visionTelemetry.length === 0)
  }
} catch (error) {
  checks.push({ label: `${currentAct} 无未捕获异常`, ok: false, detail: `${error?.name}: ${error?.message}` })
  console.error(`\n❌ ${currentAct} 失败：${error?.name}: ${error?.message}`)
  if (error instanceof LlmApiError) {
    console.error(`   HTTP ${error.status ?? 'unknown'} / type=${error.type ?? 'unknown'} / requestId=${error.requestId ?? 'unavailable'}`)
    if (THINKING_REPLAY_EXPECTED) {
      console.error('   若该模型不支持 thinking，请显式设置 ANTHROPIC_THINKING=off 运行省略路径。')
    }
    if (CONFIG.vision) {
      console.error('   若该模型不支持视觉，请显式设置 ANTHROPIC_VISION=0 运行 capability rejection 路径。')
    }
  }
} finally {
  setBaseTools(ORIGINAL_BASE_TOOLS)
  await Promise.allSettled([
    agent?.closeSubagents?.(),
    visionAgent?.closeSubagents?.(),
  ])
  if (spillRoot) await rm(spillRoot, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 3. 退出码
// ---------------------------------------------------------------------------

const failed = checks.filter(check => !check.ok)
console.log(`\n${'━'.repeat(76)}\n断言：${checks.length - failed.length}/${checks.length} 通过\n${'━'.repeat(76)}`)
if (failed.length > 0) {
  for (const failure of failed) {
    console.error(`  ❌ ${failure.label}${failure.detail ? ` — ${failure.detail}` : ''}`)
  }
  process.exitCode = 1
} else {
  console.log('全部通过：Anthropic Messages 与 stream/sync、工具、memory、telemetry、vision、intent 和 spill 同场可用。')
}
