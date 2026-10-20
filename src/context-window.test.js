import { test, describe } from 'node:test'
import assert from 'node:assert'
import { resolveContextConfig, estimatePressure } from './context-window.js'
import { resetModelRegistry, registerModel } from './model-registry.js'

const base = () => ({ provider: 'openai', model: 'gpt-4o' })

describe('上下文配置推导', () => {
  test('省略 context 时使用默认窗口、默认阈值、默认预留', () => {
    resetModelRegistry()
    const r = resolveContextConfig(undefined, base())
    assert.equal(r.contextWindow, 128000)
    // 默认预留 = min(8192, 窗口 × 10%)
    assert.equal(r.maxOutputTokens, 8192)
    assert.equal(r.sendMaxTokens, false)
    assert.equal(r.outputTokenField, 'max_tokens')
    assert.equal(r.messageBudget, 128000 - 8192)
    assert.equal(r.compaction.thresholdTokens, 102400)
    assert.equal(r.compaction.retainTokens, Math.floor((128000 - 8192) * 0.16))
  })

  test('显式 maxOutputTokens 会扣预算并标记发送字段', () => {
    resetModelRegistry()
    const r = resolveContextConfig({ maxOutputTokens: 4096 }, base())
    assert.equal(r.maxOutputTokens, 4096)
    assert.equal(r.sendMaxTokens, true)
    assert.equal(r.messageBudget, 123904)
  })

  test('输出字段可切换为 max_completion_tokens', () => {
    resetModelRegistry()
    const r = resolveContextConfig({ maxOutputTokens: 1024, outputTokenField: 'max_completion_tokens' }, base())
    assert.equal(r.outputTokenField, 'max_completion_tokens')
    assert.throws(
      () => resolveContextConfig({ outputTokenField: 'max_output_tokens' }, base()),
      RangeError,
    )
  })

  test('thresholdRatio 与 thresholdTokens 互斥', () => {
    resetModelRegistry()
    assert.throws(
      () => resolveContextConfig({ compaction: { thresholdRatio: 0.8, thresholdTokens: 50000 } }, base()),
      RangeError,
    )
  })

  test('绝对阈值直接生效', () => {
    resetModelRegistry()
    const r = resolveContextConfig({ compaction: { thresholdTokens: 50000 } }, base())
    assert.equal(r.compaction.thresholdTokens, 50000)
  })

  test('retainRatio 与 retainTokens 互斥', () => {
    resetModelRegistry()
    assert.throws(
      () => resolveContextConfig({ compaction: { retainRatio: 0.2, retainTokens: 1000 } }, base()),
      RangeError,
    )
  })

  test('retain 必须小于 threshold', () => {
    resetModelRegistry()
    assert.throws(
      () => resolveContextConfig({ compaction: { retainTokens: 102400 } }, base()),
      RangeError,
    )
  })

  test('显式绝对阈值不得超过 messageBudget', () => {
    resetModelRegistry()
    assert.throws(
      () => resolveContextConfig({ maxOutputTokens: 120000, compaction: { thresholdTokens: 50000 } }, base()),
      RangeError,
    )
  })

  test('比例阈值被截到 messageBudget 而不是抛错', () => {
    resetModelRegistry()
    const r = resolveContextConfig({ maxOutputTokens: 120000 }, base())
    assert.equal(r.messageBudget, 8000)
    assert.equal(r.compaction.thresholdTokens, 8000)
    assert.equal(r.compaction.retainTokens, 1280)
  })

  test('非法数值与未知键抛 RangeError', () => {
    resetModelRegistry()
    assert.throws(() => resolveContextConfig({ contextWindow: 0 }, base()), RangeError)
    assert.throws(() => resolveContextConfig({ maxOutputTokens: -1 }, base()), RangeError)
    assert.throws(() => resolveContextConfig({ nope: 1 }, base()), RangeError)
    assert.throws(() => resolveContextConfig({ compaction: { thresholdRatio: 1.5 } }, base()), RangeError)
    assert.throws(() => resolveContextConfig({ compaction: { summary: true } }, base()), RangeError)
  })

  test('compaction:false 关闭压缩但保留窗口与预算', () => {
    resetModelRegistry()
    const r = resolveContextConfig({ compaction: false }, base())
    assert.equal(r.compaction, false)
    assert.equal(r.contextWindow, 128000)
  })

  test('窗口可以由注册表注入覆盖', () => {
    resetModelRegistry()
    registerModel('tiny-local', { contextWindow: 4096 })
    const r = resolveContextConfig(undefined, { provider: 'anything', model: 'tiny-local' })
    assert.equal(r.contextWindow, 4096)
    assert.equal(r.source, 'model')
  })
})

describe('压力估算', () => {
  test('汇总 system、摘要、知识、历史、工具、本轮输入', () => {
    const pressure = estimatePressure({
      systemPrompt: 'abcd',
      summary: 'abcd',
      knowledge: 'abcd',
      history: [{ role: 'user', content: 'abcd' }],
      tools: [{ name: 'x', description: 'y', parameters: { type: 'object', properties: {} } }],
      userMessage: 'abcd',
    })
    assert.ok(pressure > 9 * 5, `expected a full sum, got ${pressure}`)
  })

  test('空输入为 0', () => {
    assert.equal(estimatePressure({}), 0)
  })
})
