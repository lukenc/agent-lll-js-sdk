import { DEFAULT_IMAGE_PRICING } from './content/image-tokens.js'
import { contentText } from './content/parts.js'
import {
  describeProviderBindings,
  getProviderStateRouting,
  readProviderState,
} from './model-io/provider-state.js'
import { LlmProtocolAdaptationError } from './protocols/errors.js'
import { reasoningText } from './reasoning.js'

const CHARS_PER_TOKEN = 4

/**
 * 结构开销常量。
 *
 * 密度启发式仍是 chars/4，不上真分词器；精度的改进来自这两个常量。
 * 实际发出去的不是拼接文本而是 JSON：每条消息有 role 字段和对象花括号，
 * 每个工具调用有 id/type/function 三层嵌套。不算这些会**系统性低估**，
 * 而低估的方向是危险那侧 —— 以为没超，实际超了，请求发出去才由服务端报错。
 *
 * 校准锚点：`estimateMessageTokens({role:'user', content:'abcd'})` === 9
 * （4 字符/4=1 + BLOCK 4 + ROLE 4），由 token-accounting.test.js 钉住。
 *
 * 放在本模块（而非 context-manager）是因为依赖方向：context-manager 已经
 * 依赖 memory-policy，反过来会成环。计价是底层能力，两处必须共用同一份 ——
 * 预算判断和裁剪判断用不同算法，会出现「预算说超了、裁剪认为没超」的死角。
 */
export const ROLE_OVERHEAD = 4
export const BLOCK_OVERHEAD = 4

/**
 * 给一条 OpenAI 格式的消息计价，含结构开销。
 *
 * `content` 为字符串时算法与改动前逐字节相同（校准锚点 9 不变）。为数组时逐部件
 * 计价：文本按 chars/4，图片按 `pricing.imageTokens`，每个部件一层块框架 ——
 * **base64 永不按文本计价**（1 MB 图按字符数算会得出 ~33 万 token）。
 *
 * @param {{role?:string, content?:string|object[], tool_calls?:object[]}} msg
 * @param {{ imageTokens(part: object): number }|null} [pricing] 缺省（含 null）用 mimo 公式
 * @returns {number}
 */
export function estimateMessageTokens(msg, pricing) {
  if (!msg || typeof msg !== 'object') return ROLE_OVERHEAD
  const p = pricing ?? DEFAULT_IMAGE_PRICING
  let tokens = Array.isArray(msg.content)
    ? contentPartsTokens(msg.content, p) + BLOCK_OVERHEAD + ROLE_OVERHEAD
    : Math.ceil(String(msg.content ?? '').length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD + ROLE_OVERHEAD
  // 思考内容随 assistant 回传（`reasoning_content` 或 `reasoning`），同样占输入窗口。
  // 两个字段同时出现时按一份计（服务端只拼一份进上下文）。没有思考字段的消息计价不变
  // （不变量 5 的 9-token 锚点不受影响）。
  const reasoning = reasoningText(msg)
  if (reasoning) tokens += Math.ceil(reasoning.length / CHARS_PER_TOKEN)
  // 工具调用：函数名与参数是独立计费的字符串，外加一层 JSON 框架
  if (Array.isArray(msg.tool_calls)) {
    for (const call of msg.tool_calls) {
      const fn = call?.function ?? {}
      tokens += Math.ceil(String(fn.name ?? '').length / CHARS_PER_TOKEN)
        + Math.ceil(String(fn.arguments ?? '').length / CHARS_PER_TOKEN)
        + BLOCK_OVERHEAD
    }
  }
  // tool 结果比同长度的普通消息多一层块框架（tool_call_id + 嵌套 content）
  if (msg.role === 'tool') tokens += BLOCK_OVERHEAD
  return tokens
}

function contentPartsTokens(parts, pricing) {
  let tokens = 0
  for (const part of parts) {
    tokens += part?.type === 'image_url'
      ? pricing.imageTokens(part) + BLOCK_OVERHEAD
      : Math.ceil(String(part?.text ?? '').length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
  }
  return tokens
}

export function projectSummaryForWire(messages) {
  const summaryTexts = []
  const rest = []
  for (const m of messages) {
    if (m && m.role === 'system' && m._isSummary === true) {
      if (m.content) summaryTexts.push(m.content)
    } else {
      rest.push(m)
    }
  }
  if (summaryTexts.length === 0) return rest.map(cloneMessage)
  const summaryBlock = summaryTexts.join('\n\n')
  const firstSysIdx = rest.findIndex(m => m && m.role === 'system')
  if (firstSysIdx === -1) return [{ role: 'system', content: summaryBlock }, ...rest.map(cloneMessage)]
  const out = rest.map(cloneMessage)
  const base = out[firstSysIdx].content ?? ''
  out[firstSysIdx] = { ...out[firstSysIdx], content: base ? `${base}\n\n${summaryBlock}` : summaryBlock }
  delete out[firstSysIdx]._isSummary
  return out
}

export function adjustCutPointForToolPairs(nonSystem, cutIndex) {
  if (cutIndex <= 0 || cutIndex >= nonSystem.length) return cutIndex
  const originalCutIndex = cutIndex
  while (cutIndex > 0 && nonSystem[cutIndex].role === 'tool') cutIndex--
  if (nonSystem[cutIndex].role === 'assistant' && nonSystem[cutIndex].tool_calls?.length > 0) {
    return cutIndex
  }
  return originalCutIndex
}

export function sliceWithoutOrphanTools(nonSystem, cutIndex) {
  const adjusted = adjustCutPointForToolPairs(nonSystem, cutIndex)
  const sliced = nonSystem.slice(adjusted).map(cloneMessage)
  let stripFrom = 0
  while (stripFrom < sliced.length && sliced[stripFrom].role === 'tool') stripFrom++
  return stripFrom === 0 ? sliced : sliced.slice(stripFrom)
}

const EMPTY_HISTORY_RETENTION_BINDINGS = Object.freeze([])
const RETENTION_CONFLICT_MESSAGE = 'History reduction cannot satisfy the token budget, minimum-message rule, tool-call pairing, and provider replay prefix integrity. Increase the context budget or start a new conversation.'

/**
 * Collect protocol-neutral binding ranges from ProviderState owners.
 *
 * Common memory code reads only ProviderState routing fields and the returned
 * range descriptors. Replay payloads remain opaque and are opened exclusively
 * by the owning adapter hook.
 */
export function collectProviderRetentionBindings(entries, { resolveAdapter } = {}) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array')

  let bindings = null
  for (let messageIndex = 0; messageIndex < entries.length; messageIndex++) {
    const entry = entries[messageIndex]
    if (
      entry === null
      || typeof entry !== 'object'
      || !Object.hasOwn(entry, 'provider_state')
      || entry.provider_state === undefined
      || entry.provider_state === null
    ) {
      continue
    }

    const providerState = readProviderState(entry)
    const { protocol } = getProviderStateRouting(providerState)
    const described = describeProviderBindings({
      entries,
      providerState,
      messageIndex,
      resolveAdapter,
    })
    if (described.length === 0) continue
    bindings ??= []
    for (const binding of described) {
      bindings.push(Object.freeze({ ...binding, protocol }))
    }
  }

  return bindings === null
    ? EMPTY_HISTORY_RETENTION_BINDINGS
    : Object.freeze(bindings)
}

/**
 * Apply provider binding ranges after the existing assistant/tool cut-point
 * correction. Ranges use inclusive `start` and exclusive `end` indexes.
 *
 * A `requiresPrefix` range may only be retained from cut 0 or removed at/after
 * its end. An `atomic` range may only be kept or removed as a whole. When a
 * provider binding makes the original cut invalid, forward cuts are preferred
 * so count/token reductions remain reductions; a backward cut is used only
 * when it still satisfies the supplied budget predicate (or the historical
 * one-message floor).
 *
 * `withinBudget` receives the cloned retained suffix and its effective cut.
 * Task 9.4 wires concrete ContextManager/SummarizingMemory token predicates;
 * keeping this seam generic avoids protocol-specific memory logic.
 */
export function adjustCutPointForRetentionBindings(entries, cutIndex, {
  resolveAdapter,
  withinBudget,
  minimumMessages = 1,
  allowOneMessageOverBudget = true,
} = {}) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array')
  if (!Number.isSafeInteger(cutIndex) || cutIndex < 0 || cutIndex > entries.length) {
    throw new TypeError('cutIndex must be a safe integer within entries')
  }
  if (!Number.isSafeInteger(minimumMessages) || minimumMessages < 1) {
    throw new TypeError('minimumMessages must be a positive safe integer')
  }
  if (withinBudget !== undefined && typeof withinBudget !== 'function') {
    throw new TypeError('withinBudget must be a function')
  }
  if (typeof allowOneMessageOverBudget !== 'boolean') {
    throw new TypeError('allowOneMessageOverBudget must be a boolean')
  }

  const toolAdjustedCut = effectiveToolCutPoint(entries, cutIndex)
  const bindings = collectProviderRetentionBindings(entries, { resolveAdapter })
  // Preserve the established OpenAI/no-ProviderState path exactly: no adapter
  // resolution, no budget callback, and the same assistant/tool correction.
  if (bindings.length === 0) return toolAdjustedCut

  const isViable = candidate => {
    if (effectiveToolCutPoint(entries, candidate) !== candidate) return false
    if (!cutPreservesBindings(candidate, bindings)) return false

    const retained = sliceWithoutOrphanTools(entries, candidate)
    if (retained.length < minimumMessages) return false
    if (withinBudget === undefined || withinBudget(retained, candidate) === true) return true
    // Existing invariant: a budget may be exceeded only to retain exactly the
    // one most-recent message. Summary-tail constraints opt out because
    // `keepRecent` and `retainTokens` are lower bounds rather than a max budget.
    return allowOneMessageOverBudget && retained.length === 1
  }

  if (isViable(toolAdjustedCut)) return toolAdjustedCut
  for (let candidate = toolAdjustedCut + 1; candidate < entries.length; candidate++) {
    if (isViable(candidate)) return candidate
  }
  for (let candidate = toolAdjustedCut - 1; candidate >= 0; candidate--) {
    if (isViable(candidate)) return candidate
  }

  throw providerRetentionConflict(bindings[0].protocol)
}

/** Return a defensive suffix after tool and provider retention constraints. */
export function sliceWithRetentionBindings(entries, cutIndex, options) {
  const adjusted = adjustCutPointForRetentionBindings(entries, cutIndex, options)
  return sliceWithoutOrphanTools(entries, adjusted)
}

function providerRetentionConflict(protocol) {
  return new LlmProtocolAdaptationError(RETENTION_CONFLICT_MESSAGE, {
    protocol,
    code: 'provider_retention_conflict',
    contentType: 'provider-replay-retention',
  })
}

function effectiveToolCutPoint(entries, cutIndex) {
  const adjusted = adjustCutPointForToolPairs(entries, cutIndex)
  if (adjusted !== cutIndex) return adjusted

  // Match sliceWithoutOrphanTools for malformed leading orphan tools, but keep
  // the existing parent-pullback behavior for well-formed tool groups.
  let effective = adjusted
  while (effective < entries.length && entries[effective]?.role === 'tool') effective++
  return effective
}

function cutPreservesBindings(cutIndex, bindings) {
  for (const binding of bindings) {
    if (binding.requiresPrefix && cutIndex > 0 && cutIndex < binding.end) return false
    if (binding.atomic && cutIndex > binding.start && cutIndex < binding.end) return false
  }
  return true
}

export class SlidingWindowPolicy {
  constructor(maxMessages = 40, { resolveAdapter } = {}) {
    this.maxMessages = maxMessages
    this.resolveAdapter = resolveAdapter
  }

  apply(messages, { resolveAdapter = this.resolveAdapter } = {}) {
    const system = messages.filter(m => m.role === 'system').map(cloneMessage)
    const nonSystem = messages.filter(m => m.role !== 'system')
    if (nonSystem.length <= this.maxMessages) return [...system, ...nonSystem.map(cloneMessage)]
    const cutIndex = nonSystem.length - this.maxMessages
    return [
      ...system,
      ...sliceWithRetentionBindings(nonSystem, cutIndex, {
        resolveAdapter,
        withinBudget: retained => retained.length <= this.maxMessages,
      }),
    ]
  }
}

export class TokenBudgetPolicy {
  constructor(maxTokens = 50000, { resolveAdapter, imagePricing } = {}) {
    this.maxTokens = maxTokens
    this.resolveAdapter = resolveAdapter
    this.imagePricing = imagePricing
  }

  apply(messages, {
    resolveAdapter = this.resolveAdapter,
    imagePricing = this.imagePricing,
  } = {}) {
    const system = messages.filter(m => m.role === 'system').map(cloneMessage)
    const nonSystem = messages.filter(m => m.role !== 'system')
    let totalTokens = system.reduce((sum, m) => sum + estimateMessageTokens(m, imagePricing), 0)
    const kept = []
    for (let i = nonSystem.length - 1; i >= 0; i--) {
      const tokens = estimateMessageTokens(nonSystem[i], imagePricing)
      if (totalTokens + tokens > this.maxTokens) break
      kept.unshift(nonSystem[i])
      totalTokens += tokens
    }
    // 保底：一条都装不下时仍然保留最近一条。加上结构开销后单条最低就要
    // BLOCK+ROLE=8 tokens，预算配得小一点就会一条都留不住 —— 模型连用户
    // 刚说的话都看不到，比略微超预算糟糕得多。与 context-manager 的
    // trimHistory 同一取舍：请求有效性优先于严格预算。
    if (kept.length === 0 && nonSystem.length > 0) {
      kept.unshift(nonSystem[nonSystem.length - 1])
    }
    const cutIndex = nonSystem.length - kept.length
    const retained = sliceWithRetentionBindings(nonSystem, cutIndex, {
      resolveAdapter,
      withinBudget: suffix => system.reduce(
        (sum, message) => sum + estimateMessageTokens(message, imagePricing),
        0,
      ) + suffix.reduce(
        (sum, message) => sum + estimateMessageTokens(message, imagePricing),
        0,
      ) <= this.maxTokens,
    })
    return [...system, ...retained]
  }
}

export class SummaryPolicy {
  constructor({ threshold = 20, keepRecent = 5, resolveAdapter } = {}) {
    this.threshold = threshold
    this.keepRecent = keepRecent
    this.resolveAdapter = resolveAdapter
  }

  plan(messageEvents, previousSummary, { resolveAdapter = this.resolveAdapter } = {}) {
    const nonSystemEvents = messageEvents.filter(event =>
      event.type === 'message' && event.message?.role !== 'system'
    )
    if (nonSystemEvents.length <= this.threshold) return null
    const messages = nonSystemEvents.map(event => event.message)
    const minimumMessages = Math.max(1, Math.min(this.keepRecent, messages.length))
    const initialCutIndex = messages.length - this.keepRecent
    if (initialCutIndex <= 0) return null
    const cutIndex = adjustCutPointForRetentionBindings(messages, initialCutIndex, {
      resolveAdapter,
      minimumMessages,
      allowOneMessageOverBudget: false,
      withinBudget: retained => retained.length >= minimumMessages,
    })
    if (cutIndex <= 0) return null
    const toSummarize = nonSystemEvents.slice(0, cutIndex)
    const toKeep = sliceWithoutOrphanTools(messages, cutIndex)
    const prevBlock = previousSummary
      ? `[Previous summary]\n${previousSummary}\n\n[New messages]\n`
      : ''
    const text = prevBlock + toSummarize
      // 文本投影：摘要走简单模型、本就只收文本；图片压缩后只剩占位，这是接受的信息损失。
      .map(event => `[${event.message.role}]: ${contentText(event.message.content)}`)
      .join('\n')
    return {
      text,
      sourceEventIds: toSummarize.map(event => event.id),
      keepMessages: toKeep,
    }
  }
}

export function cloneMessage(message) {
  if (message == null || typeof message !== 'object') return message
  if (Array.isArray(message)) return message.map(cloneMessage)
  const out = Object.create(Object.getPrototypeOf(message))
  for (const key of Object.keys(message)) {
    Object.defineProperty(out, key, {
      value: cloneMessage(message[key]),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return out
}
