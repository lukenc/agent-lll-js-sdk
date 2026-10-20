import { test, describe } from 'node:test'
import assert from 'node:assert'
import * as sdk from './index.js'

describe('上下文控制公开导出', () => {
  test('注册表与配置推导可从包入口拿到', () => {
    for (const name of [
      'registerModel',
      'registerModels',
      'unregisterModel',
      'getModelInfo',
      'setDefaultContextWindow',
      'resolveContextConfig',
      'estimatePressure',
    ]) {
      assert.equal(typeof sdk[name], 'function', `${name} must be exported`)
    }
  })
})
