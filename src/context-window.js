/**
 * 上下文窗口与压缩预算的推导和校验。
 *
 * 纯函数：不读全局状态（窗口从 `model-registry` 查）、不调 LLM、不碰 Agent。
 * 设计说明见 docs/design/context-control.md。
 */

import { getModelInfo } from './model-registry.js'
import {
  estimateMessageTokens,
  estimateToolsTokens,
} from './context-manager.js'

/** 默认触发阈值：窗口的 80%。 */
export const DEFAULT_THRESHOLD_RATIO = 0.8
/** 默认保留尾巴：messageBudget 的 16%。 */
export const DEFAULT_RETAIN_RATIO = 0.16
/** 默认输出预留占窗口的比例。 */
export const DEFAULT_RESERVE_RATIO = 0.1
/** 默认输出预留上限。 */
export const DEFAULT_RESERVE_CAP = 8192

const CONTEXT_KEYS = new Set([
  'contextWindow',
  'maxOutputTokens',
  'outputTokenField',
  'compaction',
])
const COMPACTION_KEYS = new Set([
  'thresholdRatio',
  'thresholdTokens',
  'retainRatio',
  'retainTokens',
  'summarizationModel',
  'maxRetries',
])
const OUTPUT_FIELDS = new Set(['max_tokens', 'max_completion_tokens'])

function assertKeys(value, allowed, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RangeError(`${name} must be an object`)
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new RangeError(`${name}: unknown key "${key}"`)
  }
}

function assertPositiveInteger(name, value) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} (${String(value)}) must be a positive integer`)
  }
}

function assertNonNegativeInteger(name, value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} (${String(value)}) must be a non-negative integer`)
  }
}

function assertRatio(name, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new RangeError(`${name} (${String(value)}) must be a number in (0, 1]`)
  }
}

/**
 * 解析 `Agent` 的 `context` 配置。
 * @param {object|false|undefined} context
 * @param {{ provider?: string, model?: string }} target
 * @returns {object} ResolvedContext
 */
export function resolveContextConfig(context, { provider, model } = {}) {
  const configured = context === undefined ? {} : context
  if (configured !== false) assertKeys(configured, CONTEXT_KEYS, 'context')

  const info = getModelInfo(provider, model ?? '')
  const contextWindow = configured.contextWindow ?? info.contextWindow
  assertPositiveInteger('context.contextWindow', contextWindow)

  const explicitReserve = configured.maxOutputTokens
  if (explicitReserve !== undefined) assertNonNegativeInteger('context.maxOutputTokens', explicitReserve)
  // 预留来源：显式配置 → 注册表声明 → min(8192, 窗口 10%)。只有显式配置才会发请求字段。
  const maxOutputTokens = explicitReserve
    ?? (info.maxOutputTokens !== undefined && configured.contextWindow === undefined
      ? Math.min(info.maxOutputTokens, contextWindow)
      : Math.min(DEFAULT_RESERVE_CAP, Math.floor(contextWindow * DEFAULT_RESERVE_RATIO)))
  if (maxOutputTokens > contextWindow) {
    throw new RangeError(
      `context.maxOutputTokens (${maxOutputTokens}) cannot exceed contextWindow (${contextWindow})`,
    )
  }

  const outputTokenField = configured.outputTokenField ?? 'max_tokens'
  if (!OUTPUT_FIELDS.has(outputTokenField)) {
    throw new RangeError(
      `context.outputTokenField (${String(outputTokenField)}) must be one of ${[...OUTPUT_FIELDS].join(', ')}`,
    )
  }

  const messageBudget = contextWindow - maxOutputTokens
  if (messageBudget <= 0) {
    throw new RangeError(
      `context: contextWindow (${contextWindow}) minus maxOutputTokens (${maxOutputTokens}) `
      + 'leaves no message budget',
    )
  }

  const compaction = configured.compaction
  let resolvedCompaction = false
  if (compaction !== false && context !== false) {
    const policy = compaction ?? {}
    assertKeys(policy, COMPACTION_KEYS, 'context.compaction')
    const hasRatio = policy.thresholdRatio !== undefined
    const hasTokens = policy.thresholdTokens !== undefined
    if (hasRatio && hasTokens) {
      throw new RangeError('context.compaction: thresholdRatio and thresholdTokens are mutually exclusive')
    }
    const hasRetainRatio = policy.retainRatio !== undefined
    const hasRetainTokens = policy.retainTokens !== undefined
    if (hasRetainRatio && hasRetainTokens) {
      throw new RangeError('context.compaction: retainRatio and retainTokens are mutually exclusive')
    }
    if (policy.thresholdTokens !== undefined) assertPositiveInteger('context.compaction.thresholdTokens', policy.thresholdTokens)
    if (policy.retainTokens !== undefined) assertNonNegativeInteger('context.compaction.retainTokens', policy.retainTokens)
    if (policy.thresholdRatio !== undefined) assertRatio('context.compaction.thresholdRatio', policy.thresholdRatio)
    if (policy.retainRatio !== undefined) assertRatio('context.compaction.retainRatio', policy.retainRatio)
    if (policy.maxRetries !== undefined) assertNonNegativeInteger('context.compaction.maxRetries', policy.maxRetries)
    if (policy.summarizationModel !== undefined
      && (typeof policy.summarizationModel !== 'string' || policy.summarizationModel.length === 0)) {
      throw new RangeError('context.compaction.summarizationModel must be a non-empty string')
    }

    // 比例阈值截到 messageBudget（预留大时自动收紧）；显式绝对阈值超出则抛错。
    const thresholdTokens = policy.thresholdTokens
      ?? Math.min(
        Math.floor(contextWindow * (policy.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO)),
        messageBudget,
      )
    const retainTokens = policy.retainTokens
      ?? Math.floor(messageBudget * (policy.retainRatio ?? DEFAULT_RETAIN_RATIO))
    if (thresholdTokens > messageBudget) {
      throw new RangeError(
        `context.compaction: threshold tokens (${thresholdTokens}) cannot exceed message budget (${messageBudget})`,
      )
    }
    if (retainTokens >= thresholdTokens) {
      throw new RangeError(
        `context.compaction: retain tokens (${retainTokens}) must be less than threshold tokens (${thresholdTokens})`,
      )
    }
    resolvedCompaction = {
      thresholdTokens,
      retainTokens,
      summarizationModel: policy.summarizationModel,
      maxRetries: policy.maxRetries ?? 1,
    }
  }

  return Object.freeze({
    contextWindow,
    maxOutputTokens,
    sendMaxTokens: explicitReserve !== undefined,
    outputTokenField,
    messageBudget,
    compaction: resolvedCompaction === false ? false : Object.freeze(resolvedCompaction),
    source: info.source,
  })
}

/**
 * 估算一次请求的压力：system（含摘要）+ 知识 + 历史 + 工具 + 本轮输入。
 * @param {object} parts
 * @returns {number}
 */
export function estimatePressure({
  systemPrompt = '',
  summary = '',
  knowledge = '',
  history = [],
  tools = [],
  userMessage = '',
  imagePricing,
} = {}) {
  let total = 0
  if (systemPrompt) total += estimateMessageTokens({ role: 'system', content: systemPrompt }, imagePricing)
  if (summary) total += estimateMessageTokens({ role: 'system', content: summary }, imagePricing)
  if (knowledge) total += estimateMessageTokens({ role: 'system', content: knowledge }, imagePricing)
  for (const message of history) total += estimateMessageTokens(message, imagePricing)
  total += estimateToolsTokens(tools)
  if (userMessage) total += estimateMessageTokens({ role: 'user', content: userMessage }, imagePricing)
  return total
}
