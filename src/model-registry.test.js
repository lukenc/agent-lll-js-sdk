import { test, describe } from 'node:test'
import assert from 'node:assert'
import {
  registerModel,
  registerModels,
  unregisterModel,
  getModelInfo,
  setDefaultContextWindow,
  getDefaultContextWindow,
  resetModelRegistry,
} from './model-registry.js'

describe('模型窗口注册表', () => {
  test('内置表可查到，且标明来源', () => {
    resetModelRegistry()
    assert.equal(getModelInfo(undefined, 'gpt-4o').contextWindow, 128000)
    assert.equal(getModelInfo(undefined, 'gpt-4o').source, 'model')
  })

  test('provider+model 精确匹配优先于仅 model', () => {
    resetModelRegistry()
    registerModel('gpt-4o', { contextWindow: 64000 }, { provider: 'custom' })
    assert.equal(getModelInfo('custom', 'gpt-4o').contextWindow, 64000)
    assert.equal(getModelInfo('custom', 'gpt-4o').source, 'provider-model')
    assert.equal(getModelInfo('openai', 'gpt-4o').contextWindow, 128000)
  })

  test('provider 限定条目不命中其他 provider', () => {
    resetModelRegistry()
    registerModel('my-alias', { contextWindow: 1000000 }, { provider: 'openai' })
    assert.equal(getModelInfo('deepseek', 'my-alias').source, 'default')
    assert.equal(getModelInfo('openai', 'my-alias').contextWindow, 1000000)
  })

  test('用户注入覆盖同名内置项', () => {
    resetModelRegistry()
    registerModel('gpt-4o', { contextWindow: 64000 })
    assert.equal(getModelInfo(undefined, 'gpt-4o').contextWindow, 64000)
  })

  test('批量注入接受数字与对象两种形式', () => {
    resetModelRegistry()
    registerModels({ 'a-model': 32768, 'b-model': { contextWindow: 65536, maxOutputTokens: 4096 } })
    assert.equal(getModelInfo(undefined, 'a-model').contextWindow, 32768)
    assert.equal(getModelInfo(undefined, 'b-model').maxOutputTokens, 4096)
  })

  test('未知模型回退全局默认值', () => {
    resetModelRegistry()
    setDefaultContextWindow(131072)
    const info = getModelInfo(undefined, 'never-heard-of-it')
    assert.equal(info.contextWindow, 131072)
    assert.equal(info.source, 'default')
  })

  test('非法值抛 RangeError', () => {
    resetModelRegistry()
    assert.throws(() => registerModel('x', { contextWindow: 0 }), RangeError)
    assert.throws(() => registerModel('x', { contextWindow: 1.5 }), RangeError)
    assert.throws(() => registerModel('x', { contextWindow: 100, maxOutputTokens: -1 }), RangeError)
    assert.throws(() => setDefaultContextWindow(0), RangeError)
    assert.throws(() => registerModel('', { contextWindow: 100 }), RangeError)
  })

  test('注销后回退到默认', () => {
    resetModelRegistry()
    registerModel('temp-model', { contextWindow: 12345 })
    unregisterModel('temp-model')
    assert.equal(getModelInfo(undefined, 'temp-model').source, 'default')
  })

  test('默认窗口为 128000', () => {
    resetModelRegistry()
    assert.equal(getDefaultContextWindow(), 128000)
  })
})
