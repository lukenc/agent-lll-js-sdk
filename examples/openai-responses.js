#!/usr/bin/env node
/**
 * examples/openai-responses.js —— OpenAI Responses 真实供应商综合示例
 *
 * 只使用公开 Agent API。一次运行覆盖：
 *   1. 流式对话 + instructions + intent/tool filter + 本地工具完整循环 + spill
 *   2. 非流式跨轮追问 + memory + raw output item replay
 *   3. usage / telemetry / request id 的归一化与会话聚合
 *   4. 结构化输出（protocolOptions.text.format json_schema）
 *   5. 视觉输入；模型不支持时可显式切到本地 capability rejection 路径
 *   6. 可选的 web_search server tool（OPENAI_RESPONSES_SERVER_TOOL=web_search）
 *   7. 设置 OPENAI_RESPONSES_EFFORT 时额外验证思考：reasoning summary 流式事件、
 *      encrypted reasoning item 落盘隔离与下一轮原样回放
 *
 * 运行（必须提供真实凭据与模型）：
 *
 *   OPENAI_RESPONSES_API_KEY=... OPENAI_RESPONSES_MODEL=... node examples/openai-responses.js
 *
 * 可选配置：
 *   OPENAI_RESPONSES_URL=https://api.openai.com/v1/responses
 *   OPENAI_RESPONSES_EFFORT=high
 *   OPENAI_RESPONSES_STORE=false              # 默认 false（无状态 full output item replay）
 *   OPENAI_RESPONSES_INCLUDE=reasoning.encrypted_content
 *   OPENAI_RESPONSES_REASONING_SUMMARY=auto   # off 时省略
 *   OPENAI_RESPONSES_MAX_TOKENS=4096
 *   OPENAI_RESPONSES_CONTEXT_WINDOW=128000
 *   OPENAI_RESPONSES_VISION=0                 # 明确走 vision:false 的拒绝断言
 *   OPENAI_RESPONSES_SERVER_TOOL=web_search   # 额外验证内置 server tool
 *
 * 任一机制断言失败，进程以非零状态退出。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Agent,
  OPENAI_RESPONSES_PROTOCOL,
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

let CONFIG
try {
  const apiKey = process.env.OPENAI_RESPONSES_API_KEY
  const model = process.env.OPENAI_RESPONSES_MODEL
  if (!apiKey || !model) {
    console.error('需要真实 OpenAI Responses 凭据和模型：')
    console.error('  OPENAI_RESPONSES_API_KEY=... OPENAI_RESPONSES_MODEL=... node examples/openai-responses.js')
    console.error('不会从源码、文件或其他供应商变量读取凭据，也不会替代真实调用。')
    process.exit(1)
  }

  const url = process.env.OPENAI_RESPONSES_URL?.trim() || undefined
  if (url && !/^https?:\/\//.test(url)) throw new TypeError('OPENAI_RESPONSES_URL must be an HTTP(S) URL')
  const storeRaw = (process.env.OPENAI_RESPONSES_STORE ?? 'false').trim().toLowerCase()
  if (!['true', 'false', 'on', 'off', '1', '0'].includes(storeRaw)) {
    throw new TypeError('OPENAI_RESPONSES_STORE must be true/false/on/off/1/0')
  }
  const includeRaw = (process.env.OPENAI_RESPONSES_INCLUDE ?? 'reasoning.encrypted_content').trim()
  const include = includeRaw === '' || /^(off|omit|none)$/i.test(includeRaw)
    ? undefined
    : includeRaw.split(',').map(value => value.trim()).filter(Boolean)
  const summaryRaw = (process.env.OPENAI_RESPONSES_REASONING_SUMMARY ?? 'auto').trim()
  const reasoningSummary = /^(off|omit|none)$/i.test(summaryRaw) ? undefined : summaryRaw
  if (reasoningSummary !== undefined && !['auto', 'concise', 'detailed'].includes(reasoningSummary)) {
    throw new TypeError('OPENAI_RESPONSES_REASONING_SUMMARY must be auto, concise, detailed, or off')
  }
  const serverTool = process.env.OPENAI_RESPONSES_SERVER_TOOL?.trim() || undefined
  if (serverTool !== undefined && serverTool !== 'web_search') {
    throw new TypeError('OPENAI_RESPONSES_SERVER_TOOL currently supports only web_search')
  }

  CONFIG = {
    apiKey,
    model,
    url,
    reasoningEffort: process.env.OPENAI_RESPONSES_EFFORT?.trim() || undefined,
    store: storeRaw === 'true' || storeRaw === 'on' || storeRaw === '1',
    include,
    reasoningSummary,
    maxOutputTokens: positiveInteger('OPENAI_RESPONSES_MAX_TOKENS', 4096),
    contextWindow: positiveInteger('OPENAI_RESPONSES_CONTEXT_WINDOW', 128_000, 8192),
    vision: booleanOption('OPENAI_RESPONSES_VISION', true),
    serverTool,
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
function replayItems(message) {
  return message?.provider_state?.replay?.payload?.items ?? []
}
function isReasoningItem(item) {
  return item?.type === 'reasoning'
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
function parseJsonObject(text) {
  const trimmed = String(text ?? '').trim()
  const unwrapped = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  const value = JSON.parse(unwrapped)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('structured output is not a JSON object')
  }
  return value
}
function responseOptions(extra = {}) {
  return {
    store: CONFIG.store,
    ...(CONFIG.include ? { include: CONFIG.include } : {}),
    ...(CONFIG.reasoningSummary ? { reasoningSummary: CONFIG.reasoningSummary } : {}),
    ...extra,
  }
}

const SYSTEM_AUDIT_TAG = 'RESPONSES-SYSTEM-INSTRUCTION-V1'
const INVOICE_ID = `INV-${Date.now().toString(36).toUpperCase()}`
const EXPECTED_TOTAL = 438
const SPILL_CAP = 1400
const ORIGINAL_BASE_TOOLS = getBaseTools()

function commonAgentOptions(extra = {}) {
  const { protocolOptions: extraProtocolOptions, ...rest } = extra
  return {
    provider: 'openai-responses',
    protocol: OPENAI_RESPONSES_PROTOCOL,
    apiKey: CONFIG.apiKey,
    model: CONFIG.model,
    ...(CONFIG.url ? { url: CONFIG.url } : {}),
    ...(CONFIG.reasoningEffort ? { reasoningEffort: CONFIG.reasoningEffort } : {}),
    protocolOptions: responseOptions(extraProtocolOptions),
    context: {
      contextWindow: CONFIG.contextWindow,
      maxOutputTokens: CONFIG.maxOutputTokens,
      compaction: false,
    },
    maxRounds: 12,
    ...rest,
  }
}

console.log(`[openai-responses] model=${CONFIG.model}`)
console.log(`[openai-responses] protocol=${OPENAI_RESPONSES_PROTOCOL}, endpoint=${CONFIG.url ?? '(official default)'}`)
console.log(`[openai-responses] store=${CONFIG.store}, include=${CONFIG.include?.join(',') ?? '(omitted)'}, reasoningSummary=${CONFIG.reasoningSummary ?? '(omitted)'}, vision=${CONFIG.vision ? 'enabled' : 'rejection path'}`)

// ---------------------------------------------------------------------------
// 2. 综合主流程
// ---------------------------------------------------------------------------

let spillRoot = null
let agent = null
let visionAgent = null
let structuredAgent = null
let serverToolAgent = null
let reasoningAgent = null
let currentAct = '初始化'

try {
  spillRoot = await mkdtemp(join(tmpdir(), 'lll-responses-example-'))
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

  check('显式选择 OpenAI Responses 协议',
    agent.mainTarget?.protocol === OPENAI_RESPONSES_PROTOCOL)
  check('stream 产生结构化 intent 事件',
    intentEvents.length === 1
      && Array.isArray(intentEvents[0].intent?.filteredToolNames)
      && typeof intentEvents[0].intent?.recommendedStrategy === 'string')
  check('intent sidecar 与主调用都走 Responses telemetry',
    telemetry.some(event => event['gen_ai.operation.name'] === 'agent.intent' && event.ok)
      && telemetry.filter(event => event.ok).every(event => event['gen_ai.system'] === 'openai'))
  check('本地工具完成 Tool_Call → Tool_Result → final response',
    starts.some(event => event.name === loadInvoice.name)
      && ends.some(event => event.name === loadInvoice.name)
      && invoiceCalls.length === 1
      && doneEvents.length === 1
      && doneEvents[0].stopReason === 'completed')
  check('system 指令通过 instructions + 工具参数生效',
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
  const firstStateSnapshot = JSON.stringify(firstAssistants.map(message => message.provider_state ?? null))
  const firstReplayItems = firstAssistants.flatMap(replayItems)
  check('assistant memory 保存 Responses provider_state 与 provider_content',
    firstAssistants.length >= 2
      && firstAssistants.every(message => message.provider_state?.protocol === OPENAI_RESPONSES_PROTOCOL)
      && firstAssistants.every(message =>
        JSON.stringify(message.provider_content?.items ?? null)
        === JSON.stringify(message.provider_state?.replay?.payload?.items ?? null)))
  check('replay 保留 typed output items（function_call + message）',
    firstReplayItems.some(item => item.type === 'function_call')
      && firstReplayItems.some(item => item.type === 'message'))

  const reasoningItems = firstReplayItems.filter(isReasoningItem)
  if (reasoningItems.length > 0) {
    check('reasoning item 只通过 reasoningText 暴露可见文本',
      firstAssistants.every(message => {
        const protectedValues = replayItems(message)
          .filter(isReasoningItem)
          .map(item => item.encrypted_content)
          .filter(value => typeof value === 'string' && value.length > 0)
        const visible = String(reasoningText(message) ?? '')
        return protectedValues.every(value => !visible.includes(value))
      }))
    const protectedReasoning = reasoningItems
      .map(item => item.encrypted_content)
      .filter(value => typeof value === 'string' && value.length > 0)
    check('opaque reasoning 数据不进入 telemetry',
      protectedReasoning.every(value => !JSON.stringify(telemetry).includes(value)))
  } else {
    console.log('  ℹ️  当前模型/代理未返回 reasoning item，跳过加密内容隔离断言。')
  }

  currentAct = '第 2 幕（sync + 跨轮 memory + raw output item replay）'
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
  check('sync telemetry 保持 Responses protocol identity 与 request id',
    mainLlmCalls(secondTelemetry).length >= 2
      && mainLlmCalls(secondTelemetry).every(event => event['gen_ai.system'] === 'openai')
      && requestIds(mainLlmCalls(secondTelemetry)).length > 0)
  check('跨轮完成后旧 ProviderState 未被修改',
    JSON.stringify(secondHistory
      .filter(message => message.role === 'assistant')
      .slice(0, firstAssistants.length)
      .map(message => message.provider_state ?? null)) === firstStateSnapshot)
  check('跨轮 replay 使用完整 raw output items 且未丢 tool call',
    secondHistory.some(message =>
      message.role === 'assistant'
      && replayItems(message).some(item => item.type === 'function_call')))

  const session = agent.getSessionMetrics()
  check('session metrics 聚合 stream + sync 两次 run',
    session.totalRuns === 2
      && session.totalLlmCalls === firstRun.totalLlmCalls + secondRun.totalLlmCalls
      && session.totalToolCalls === firstRun.totalToolCalls + secondRun.totalToolCalls
      && usageIsNormalized(session.usage),
    `runs=${session.totalRuns}, llm=${session.totalLlmCalls}, tools=${session.totalToolCalls}`)
  check('telemetry 不包含 API key', !JSON.stringify(telemetry).includes(CONFIG.apiKey))

  currentAct = '第 3 幕（结构化输出 text.format json_schema）'
  section(currentAct)
  const structuredSchema = {
    type: 'object',
    properties: {
      answer: { type: 'integer' },
      label: { type: 'string' },
    },
    required: ['answer', 'label'],
    additionalProperties: false,
  }
  const structuredTelemetry = []
  structuredAgent = new Agent(commonAgentOptions({
    systemPrompt: 'Return the requested structured JSON only.',
    memory: new SlidingWindowMemory(20),
    tools: [],
    protocolOptions: {
      text: {
        format: {
          type: 'json_schema',
          name: 'structured_answer',
          strict: true,
          schema: structuredSchema,
        },
      },
    },
  }))
  structuredAgent.on('llm.call', event => structuredTelemetry.push(event))
  const structuredReply = await structuredAgent.chat(
    'Compute 17 + 25. Return JSON with answer set to the integer result and label set to "sum".',
  )
  let structuredValue = null
  let structuredError = null
  try {
    structuredValue = parseJsonObject(structuredReply)
  } catch (error) {
    structuredError = error
  }
  check('text.format json_schema 产出可解析 JSON 对象',
    structuredError === null
      && structuredValue?.answer === 42
      && structuredValue?.label === 'sum',
    safeText(structuredReply))
  check('结构化输出请求仍携带 Responses protocolOptions',
    structuredAgent.mainTarget?.protocol === OPENAI_RESPONSES_PROTOCOL
      && structuredAgent.mainTarget?.protocolOptions?.text?.format?.type === 'json_schema')
  check('结构化输出 run 有 normalized usage 与 request id',
    usageIsNormalized(structuredAgent.getLastRunMetrics()?.usage)
      && requestIds(mainLlmCalls(structuredTelemetry)).length > 0)

  currentAct = CONFIG.vision
    ? '第 4 幕（vision + imagePart + 结构化答案工具）'
    : '第 4 幕（vision capability rejection）'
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

  if (CONFIG.serverTool === 'web_search') {
    currentAct = '第 5 幕（server tool: web_search + opaque item 保留）'
    section(currentAct)
    const serverTelemetry = []
    serverToolAgent = new Agent(commonAgentOptions({
      systemPrompt: 'Use web_search when asked to look something up, then answer concisely.',
      memory: new SlidingWindowMemory(20),
      tools: [],
      protocolOptions: {
        serverTools: [{ type: 'web_search' }],
      },
    }))
    serverToolAgent.on('llm.call', event => serverTelemetry.push(event))
    const serverReply = await serverToolAgent.chat(
      'Search the web for the capital of France. Answer with the city name only.',
    )
    const serverHistory = await messages(serverToolAgent)
    const serverAssistants = serverHistory.filter(message => message.role === 'assistant')
    check('web_search server tool 返回最终文本答案',
      /paris/i.test(String(serverReply ?? '')),
      safeText(serverReply))
    check('server tool 输出以 opaque item 保留在 ProviderState',
      serverAssistants.some(message =>
        replayItems(message).some(item => item.type === 'web_search_call')))
    check('server tool run 有 normalized usage 与 request id',
      usageIsNormalized(serverToolAgent.getLastRunMetrics()?.usage)
        && requestIds(mainLlmCalls(serverTelemetry)).length > 0)
  }
  if (CONFIG.reasoningEffort) {
    currentAct = '第 6 幕（思考：reasoning summary + encrypted item 回放）'
    section(currentAct)
    const reasoningTelemetry = []
    const reasoningAgentOpts = commonAgentOptions({
      systemPrompt: 'Think carefully before answering. Reply concisely.',
      memory: new SlidingWindowMemory(30),
      tools: [],
      reasoningEffort: CONFIG.reasoningEffort,
      protocolOptions: {
        reasoningSummary: 'detailed',
      },
    })
    reasoningAgent = new Agent(reasoningAgentOpts)
    reasoningAgent.on('llm.call', event => reasoningTelemetry.push(event))
    const reasoningPrompt = '请仔细思考并推理：三个人 A、B、C 中只有一个人说真话。A 说“B 在说谎”，B 说“C 在说谎”，C 说“A 和 B 都在说谎”。谁说了真话？只回答名字。'
    const reasoningEvents = []
    for await (const event of reasoningAgent.stream(reasoningPrompt)) {
      reasoningEvents.push(event)
    }
    const reasoningStreamText = reasoningEvents
      .filter(event => event.type === 'reasoning')
      .map(event => event.content)
      .join('')
    const reasoningHistory = await messages(reasoningAgent)
    const reasoningAssistants = reasoningHistory.filter(message => message.role === 'assistant')
    const reasoningReplayItems = reasoningAssistants.flatMap(replayItems).filter(isReasoningItem)
    const reasoningEncrypted = reasoningReplayItems
      .map(item => item.encrypted_content)
      .filter(value => typeof value === 'string' && value.length > 0)
    const reasoningVisible = reasoningAssistants
      .map(message => String(reasoningText(message) ?? ''))
      .join('')
    const reasoningDone = reasoningEvents.find(event => event.type === 'done')
    check('reasoning summary 以流式 reasoning 事件到达',
      reasoningEvents.some(event => event.type === 'reasoning')
        && reasoningStreamText.trim().length > 0
        && reasoningDone?.stopReason === 'completed',
      `summaryChars=${reasoningStreamText.length}`)
    check('assistant memory 保存 encrypted reasoning item 与可见 summary',
      reasoningReplayItems.length > 0
        && reasoningEncrypted.length > 0
        && reasoningVisible.trim().length > 0
        && reasoningEncrypted.every(value => !reasoningVisible.includes(value)),
      `items=${reasoningReplayItems.length}, encrypted=${reasoningEncrypted.length}, visible=${reasoningVisible.length}`)
    check('reasoning run 有 normalized usage 与 request id',
      usageIsNormalized(reasoningAgent.getLastRunMetrics()?.usage)
        && requestIds(mainLlmCalls(reasoningTelemetry)).length > 0)
    check('encrypted reasoning 不进入 telemetry',
      reasoningEncrypted.every(value => !JSON.stringify(reasoningTelemetry).includes(value)))

    // Use a public-API follow-up; assert the prior reasoning item stays replayable.
    const followupBefore = reasoningReplayItems.length
    const followupReply = await reasoningAgent.chat('上一题谁说了真话？只回答名字。')
    const followupAssistants = (await messages(reasoningAgent)).filter(message => message.role === 'assistant')
    const followupItems = followupAssistants.flatMap(replayItems).filter(isReasoningItem)
    check('下一轮原样回放 reasoning item 并正常完成',
      followupReply.length > 0
        && reasoningAgent.lastStopReason === 'completed'
        && followupItems.length >= followupBefore
        && followupItems.some(item => typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0),
      `reply=${safeText(followupReply, 80)}`)
  }

} catch (error) {
  checks.push({ label: `${currentAct} 无未捕获异常`, ok: false, detail: `${error?.name}: ${error?.message}` })
  console.error(`\n❌ ${currentAct} 失败：${error?.name}: ${error?.message}`)
  if (error instanceof LlmApiError) {
    console.error(`   HTTP ${error.status ?? 'unknown'} / type=${error.type ?? 'unknown'} / requestId=${error.requestId ?? 'unavailable'}`)
    if (CONFIG.vision) {
      console.error('   若该模型不支持视觉，请显式设置 OPENAI_RESPONSES_VISION=0 运行 capability rejection 路径。')
    }
  }
} finally {
  setBaseTools(ORIGINAL_BASE_TOOLS)
  await Promise.allSettled([
    agent?.closeSubagents?.(),
    visionAgent?.closeSubagents?.(),
    structuredAgent?.closeSubagents?.(),
    serverToolAgent?.closeSubagents?.(),
    reasoningAgent?.closeSubagents?.(),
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
  console.log('全部通过：OpenAI Responses 与 stream/sync、工具、memory、telemetry、结构化输出、vision、intent、spill、思考（可选）同场可用。')
}
