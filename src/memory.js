/**
 * 对话记忆策略 — 对应 Java 框架的 fc.memory 包
 *
 * 内置 Memory 类对外保持原有接口；内部通过 RuntimeHistory 保存完整事实，
 * 再用不同策略投影出发送给模型的上下文。
 */

import { RuntimeHistory } from './runtime-history.js'
import {
  SlidingWindowPolicy,
  SummaryPolicy,
  TokenBudgetPolicy,
  adjustCutPointForRetentionBindings,
  adjustCutPointForToolPairs,
  cloneMessage,
  estimateMessageTokens,
  projectSummaryForWire,
  sliceWithoutOrphanTools,
} from './memory-policy.js'
import { contentText } from './content/parts.js'

export { adjustCutPointForToolPairs, projectSummaryForWire, sliceWithoutOrphanTools }

class RuntimeBackedMemory {
  constructor() {
    this.runtimeHistory = new RuntimeHistory()
    this._retentionResolver = undefined
    this._legacyRaw = []
    this._legacyDirty = false
    this._legacyProxy = this._createLegacyProxy(this._legacyRaw)
  }

  get messages() {
    return this._legacyProxy
  }

  set messages(value) {
    if (!Array.isArray(value)) {
      throw new TypeError('messages must be assigned an array')
    }
    this._legacyRaw = value.map(cloneMessage)
    this._legacyProxy = this._createLegacyProxy(this._legacyRaw)
    this._legacyDirty = false
    this.runtimeHistory.rebuildFromMessages(this._legacyRaw)
  }

  add(message) {
    this._syncFromLegacyIfDirty()
    this.runtimeHistory.appendMessage(message)
    this._legacyRaw.push(cloneMessage(message))
    this._refreshLegacyFromProjection()
  }

  addAll(messages) {
    this._syncFromLegacyIfDirty()
    for (const message of messages) {
      this.runtimeHistory.appendMessage(message)
      this._legacyRaw.push(cloneMessage(message))
    }
    this._refreshLegacyFromProjection()
  }

  clear() {
    this.runtimeHistory.clear()
    this._legacyRaw.length = 0
    this._legacyDirty = false
    this._onClear()
  }

  get size() {
    this._syncFromLegacyIfDirty()
    return this._projectedMessages().length
  }

  setRetentionResolver(resolveAdapter) {
    if (typeof resolveAdapter !== 'function') {
      throw new TypeError('resolveAdapter must be a function')
    }
    this._retentionResolver = resolveAdapter
    return this
  }

  _onClear() {}

  _createLegacyProxy(raw) {
    return new Proxy(raw, {
      set: (target, prop, value) => {
        target[prop] = value
        this._legacyDirty = true
        return true
      },
      deleteProperty: (target, prop) => {
        delete target[prop]
        this._legacyDirty = true
        return true
      },
    })
  }

  _syncFromLegacyIfDirty() {
    if (!this._legacyDirty) return
    this.runtimeHistory.rebuildFromMessages(this._legacyRaw.filter(Boolean))
    this._legacyDirty = false
  }

  _refreshLegacyFromProjection() {
    const projected = this._projectedMessages()
    this._legacyRaw.length = 0
    this._legacyRaw.push(...projected.map(cloneMessage))
    this._legacyDirty = false
  }

  _baseModelMessages(options = {}) {
    this._syncFromLegacyIfDirty()
    return this.runtimeHistory.projectMessages('model', options)
  }

  _projectedMessages() {
    return this._baseModelMessages({ includeSummary: true })
  }
}

// ---- SlidingWindowMemory ----

export class SlidingWindowMemory extends RuntimeBackedMemory {
  /** @param {number} maxMessages 最大消息数（不含 system prompt） */
  constructor(maxMessages = 40, { resolveAdapter } = {}) {
    super()
    this.maxMessages = maxMessages
    this._retentionResolver = resolveAdapter
    this._policy = new SlidingWindowPolicy(maxMessages, { resolveAdapter })
  }

  getMessages() {
    this._syncFromLegacyIfDirty()
    return this._policy.apply(
      this.runtimeHistory.projectMessages('model', { includeSummary: true }),
      { resolveAdapter: this._retentionResolver },
    )
  }

  /** 返回非 system 消息（用于 ContextManager 的 history 输入） */
  getHistory() {
    return this.getMessages().filter(m => m.role !== 'system')
  }

  _projectedMessages() {
    return this.getMessages()
  }

  _trim() {
    this._refreshLegacyFromProjection()
  }
}

// ---- SummarizingMemory ----

/**
 * 摘要记忆 — 超过阈值时通过 summarizer 函数压缩旧消息。
 * 对应 Java 框架的 fc.memory.SummarizingMemory。
 */
export class SummarizingMemory extends RuntimeBackedMemory {
  /**
   * @param {object} opts
   * @param {number} [opts.threshold=Infinity] - 按消息条数触发摘要的阈值。默认不按条数触发 ——
   *   压缩时机由 Agent 的 `context.compaction`（token 阈值）决定；显式传数字才启用旧的条数触发（兼容用）。
   * @param {number} [opts.keepRecent=5] - 摘要时至少原样保留的最近消息条数（条数触发与 token 压缩都遵守）
   * @param {((text: string) => Promise<string>) | ((text: string, ctx: object|null) => Promise<string>)} opts.summarizer - 摘要函数。
   * @param {(protocol: string) => object} [opts.resolveAdapter] - ProviderState retention hook resolver。
   */
  constructor({ threshold = Infinity, keepRecent = 5, summarizer, resolveAdapter } = {}) {
    super()
    this.threshold = threshold
    this.keepRecent = keepRecent
    this.summarizer = summarizer
    this._retentionResolver = resolveAdapter
    /** @type {string|null} 上一次摘要内容 */
    this.lastSummary = null
    /** @type {Promise<void>|null} 正在进行的摘要压缩 Promise */
    this._summarizePromise = null
    /** @type {object|null} 当前运行的 TelemetryContext */
    this._summaryCtx = null
    this._summaryPolicy = new SummaryPolicy({ threshold, keepRecent, resolveAdapter })
    /** @type {Promise<boolean>|null} 正在进行的 token 阈值压缩 */
    this._pressurePromise = null
    /** @type {Error|null} 最近一次 token 阈值压缩的失败原因 */
    this.lastCompactError = null
  }

  /**
   * 注入当前运行的 `TelemetryContext`，后续 `_doSummarize` 会把它
   * 作为第二个实参传给 `summarizer`。
   * @param {object|null} ctx
   */
  setSummaryContext(ctx) {
    this._summaryCtx = ctx ?? null
  }

  /**
   * 获取消息列表。如果超过阈值且有 summarizer，自动触发摘要压缩。
   * 返回值是可直接送入 LLM 的 wire-safe 投影，不泄漏 `_isSummary`。
   * @returns {Promise<object[]>}
   */
  async getMessages() {
    await this._maybeSummarize()
    return projectSummaryForWire(this.runtimeHistory.projectMessages('model', { includeSummary: true }))
  }

  /** 同步获取（不触发摘要），同样做摘要合并 / 剥除。 */
  getMessagesSync() {
    this._syncFromLegacyIfDirty()
    return projectSummaryForWire(this.runtimeHistory.projectMessages('model', { includeSummary: true }))
  }

  /**
   * 返回对话历史（供 ContextManager 使用）。保留 `_isSummary` 标记，
   * 让 ContextManager 能把摘要合并进最终 system prompt。
   */
  async getHistory() {
    await this._maybeSummarize()
    return this.runtimeHistory
      .projectMessages('model', { includeSummary: true })
      .filter(m => m.role !== 'system' || m._isSummary === true)
  }

  _onClear() {
    this.lastSummary = null
    this._summarizePromise = null
    this._pressurePromise = null
    this.lastCompactError = null
  }

  /**
   * 按 token 预算压缩历史：保留最近 `retainTokens` 的尾巴，把更早的消息
   * 交给 summarizer。摘要必须严格小于被替换的内容，否则拒绝写入 ——
   * 否则每轮都会重新压缩、压力永远降不下来。失败向上抛，由 Agent 退化为裁剪。
   *
   * @param {{ retainTokens: number, signal?: AbortSignal }} opts
   * @returns {Promise<boolean>} true = 写入了新摘要
   */
  async compactForPressure({ retainTokens, signal } = {}) {
    if (this._pressurePromise) return await this._pressurePromise
    this._pressurePromise = this._doCompactForPressure(retainTokens, signal).finally(() => {
      this._pressurePromise = null
    })
    return await this._pressurePromise
  }

  async _doCompactForPressure(retainTokens, signal) {
    signal?.throwIfAborted()
    this._syncFromLegacyIfDirty()

    const previousSummaryIds = this.runtimeHistory
      .getEvents('model')
      .filter(event => event.type === 'summary')
      .flatMap(event => event.sourceEventIds ?? [])
    const alreadyCovered = new Set(previousSummaryIds)
    const candidates = this.runtimeHistory
      .getEvents('model')
      .filter(event => event.type === 'message')
      .filter(event => !alreadyCovered.has(event.id))
      .filter(event => event.message?.role !== 'system')

    // 从尾部累加，保留至少 retainTokens 的尾巴；候选切点先满足 keepRecent，
    // 再由通用 retention helper 同时校正 tool 配对与 provider binding。
    let keptTokens = 0
    let cutIndex = candidates.length
    for (let i = candidates.length - 1; i >= 0; i--) {
      keptTokens += estimateMessageTokens(candidates[i].message)
      cutIndex = i
      if (keptTokens >= retainTokens) break
    }
    // 尾巴同时满足「至少 retainTokens」与「至少 keepRecent 条」。
    cutIndex = Math.min(cutIndex, Math.max(0, candidates.length - this.keepRecent))
    if (cutIndex <= 0) return false

    const candidateMessages = candidates.map(event => event.message)
    const minimumMessages = Math.max(1, Math.min(this.keepRecent, candidateMessages.length))
    cutIndex = adjustCutPointForRetentionBindings(candidateMessages, cutIndex, {
      resolveAdapter: this._retentionResolver,
      minimumMessages,
      allowOneMessageOverBudget: false,
      withinBudget: retained => retained.length >= minimumMessages
        && retained.reduce((sum, message) => sum + estimateMessageTokens(message), 0) >= retainTokens,
    })
    if (cutIndex <= 0) return false

    const toSummarize = candidates.slice(0, cutIndex)
    // 新摘要替换的是「旧摘要 + 这批消息」：投影只保留最新一条摘要。
    const removedTokens = toSummarize
      .reduce((sum, event) => sum + estimateMessageTokens(event.message), 0)
      + (this.lastSummary ? estimateMessageTokens({ role: 'system', content: this.lastSummary }) : 0)
    const prevBlock = this.lastSummary
      ? `[Previous summary]\n${this.lastSummary}\n\n[New messages]\n`
      : ''
    const text = prevBlock + toSummarize
      .map(event => `[${event.message.role}]: ${contentText(event.message.content)}`)
      .join('\n')

    try {
      if (!this.summarizer) throw new Error('SummarizingMemory: no summarizer configured')
      const summary = await this.summarizer(text, this._summaryCtx ?? null)
      signal?.throwIfAborted()
      // 空摘要只有结构开销，必然「更小」—— 不拦住就会把被覆盖的历史永久抹掉。
      if (typeof summary !== 'string' || summary.trim() === '') {
        throw new Error('SummarizingMemory: summarizer returned an empty summary')
      }
      const summaryTokens = estimateMessageTokens({ role: 'system', content: summary })
      if (summaryTokens >= removedTokens) {
        throw new Error(
          'SummarizingMemory: summary is not smaller than the replaced history '
          + `(${summaryTokens} >= ${removedTokens} tokens)`,
        )
      }
      this.lastSummary = summary
      this.runtimeHistory.appendSummary({
        content: summary,
        sourceEventIds: [...new Set([...previousSummaryIds, ...toSummarize.map(event => event.id)])],
      })
      this._refreshLegacyFromProjection()
      this.lastCompactError = null
      return true
    } catch (error) {
      this.lastCompactError = error
      throw error
    }
  }

  /**
   * 幂等的摘要触发入口：并发调用会共享同一个在途 Promise。
   */
  _maybeSummarize() {
    if (this._summarizePromise) return this._summarizePromise
    this._summarizePromise = this._doSummarize().finally(() => {
      this._summarizePromise = null
    })
    return this._summarizePromise
  }

  async _doSummarize() {
    this._syncFromLegacyIfDirty()
    const previousSummaryIds = this.runtimeHistory
      .getEvents('model')
      .filter(event => event.type === 'summary')
      .flatMap(event => event.sourceEventIds ?? [])
    const alreadyCovered = new Set(previousSummaryIds)
    const messageEvents = this.runtimeHistory
      .getEvents('model')
      .filter(event => event.type === 'message')
      .filter(event => !alreadyCovered.has(event.id))
    const plan = this._summaryPolicy.plan(messageEvents, this.lastSummary, {
      resolveAdapter: this._retentionResolver,
    })
    if (!plan || !this.summarizer) return

    try {
      const summary = await this.summarizer(plan.text, this._summaryCtx ?? null)
      if (typeof summary !== 'string' || summary.trim() === '') {
        throw new Error('SummarizingMemory: summarizer returned an empty summary')
      }
      const sourceIds = new Set(plan.sourceEventIds)
      const removedTokens = messageEvents
        .filter(event => sourceIds.has(event.id))
        .reduce((sum, event) => sum + estimateMessageTokens(event.message), 0)
        + (this.lastSummary
          ? estimateMessageTokens({ role: 'system', content: this.lastSummary })
          : 0)
      const summaryTokens = estimateMessageTokens({ role: 'system', content: summary })
      if (summaryTokens >= removedTokens) {
        throw new Error(
          'SummarizingMemory: summary is not smaller than the replaced history '
          + `(${summaryTokens} >= ${removedTokens} tokens)`,
        )
      }
      this.lastSummary = summary
      this.runtimeHistory.appendSummary({
        content: summary,
        sourceEventIds: [...new Set([...previousSummaryIds, ...plan.sourceEventIds])],
      })
      this._refreshLegacyFromProjection()
    } catch (e) {
      console.warn('[SummarizingMemory] Summarization failed:', e.message)
      const fallback = new SlidingWindowPolicy(
        Math.max(this.threshold, this.keepRecent),
        { resolveAdapter: this._retentionResolver },
      ).apply(
        this.runtimeHistory.projectMessages('model', { includeSummary: true }),
        { resolveAdapter: this._retentionResolver },
      )
      this.messages = fallback
    }
  }

  _projectedMessages() {
    return this.getMessagesSync()
  }
}

// ---- TokenAwareMemory ----

/**
 * Token 感知记忆 — 按 token 预算裁剪，而非消息数量。
 * 对应 Java 框架的 AdaptiveMemory 的 token 感知部分。
 */
export class TokenAwareMemory extends RuntimeBackedMemory {
  /**
   * @param {number} [maxTokens=50000] - 最大 token 预算
   */
  constructor(maxTokens = 50000, { resolveAdapter, imagePricing } = {}) {
    super()
    this.maxTokens = maxTokens
    this._retentionResolver = resolveAdapter
    this._imagePricing = imagePricing
    this._policy = new TokenBudgetPolicy(maxTokens, { resolveAdapter, imagePricing })
  }

  getMessages() {
    this._syncFromLegacyIfDirty()
    return this._policy.apply(
      this.runtimeHistory.projectMessages('model', { includeSummary: true }),
      { resolveAdapter: this._retentionResolver, imagePricing: this._imagePricing },
    )
  }

  getHistory() {
    return this.getMessages().filter(m => m.role !== 'system')
  }

  _estimateTokens(msg) {
    return estimateMessageTokens(msg, this._imagePricing)
  }

  _projectedMessages() {
    return this.getMessages()
  }

  _trim() {
    this._refreshLegacyFromProjection()
  }
}
