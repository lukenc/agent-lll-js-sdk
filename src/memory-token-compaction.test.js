import { test, describe } from 'node:test'
import assert from 'node:assert'
import { SummarizingMemory } from './memory.js'
import { estimateMessageTokens } from './memory-policy.js'

function makeMemory(summarizer) {
  return new SummarizingMemory({ threshold: 999, keepRecent: 1, summarizer })
}

describe('token 阈值压缩', () => {
  test('保留尾巴达标后压缩更早的消息', async () => {
    let seen = ''
    const memory = makeMemory(async (text) => { seen = text; return 's' })
    for (let i = 0; i < 6; i++) {
      memory.add({ role: 'user', content: `message number ${i} with some body text` })
      memory.add({ role: 'assistant', content: `reply number ${i} with some body text` })
    }
    const changed = await memory.compactForPressure({ retainTokens: 50 })
    assert.equal(changed, true)
    assert.match(seen, /message number 0/)
    assert.ok(estimateMessageTokens({ role: 'user', content: memory.lastSummary }) > 0)
    await memory.getMessages()
    const kept = await memory.getHistory()
    assert.ok(kept.some(m => String(m.content).includes('message number 5')))
  })

  test('历史太短、保留尾巴已覆盖全部时不压缩', async () => {
    const memory = makeMemory(async () => 's')
    memory.add({ role: 'user', content: 'only one' })
    assert.equal(await memory.compactForPressure({ retainTokens: 100000 }), false)
  })

  test('摘要不严格变小则拒绝写入', async () => {
    const memory = makeMemory(async () => 'x'.repeat(5000))
    for (let i = 0; i < 8; i++) {
      memory.add({ role: 'user', content: `msg ${i}` })
      memory.add({ role: 'assistant', content: 'ok' })
    }
    await assert.rejects(() => memory.compactForPressure({ retainTokens: 10 }), /not smaller/)
    assert.equal(memory.lastSummary, null)
  })

  test('摘要函数抛错时向上传递，且不写入', async () => {
    const memory = makeMemory(async () => { throw new Error('upstream down') })
    for (let i = 0; i < 8; i++) {
      memory.add({ role: 'user', content: `msg ${i}` })
      memory.add({ role: 'assistant', content: 'ok' })
    }
    await assert.rejects(() => memory.compactForPressure({ retainTokens: 10 }), /upstream down/)
    assert.equal(memory.lastSummary, null)
  })

  test('并发调用共享同一个在途压缩', async () => {
    let calls = 0
    const memory = makeMemory(async () => { calls++; return 's' })
    for (let i = 0; i < 8; i++) {
      memory.add({ role: 'user', content: `msg ${i}` })
      memory.add({ role: 'assistant', content: 'ok' })
    }
    const [a, b] = await Promise.all([
      memory.compactForPressure({ retainTokens: 10 }),
      memory.compactForPressure({ retainTokens: 10 }),
    ])
    assert.equal(a, true)
    assert.equal(b, true)
    assert.equal(calls, 1)
  })

  test('signal 已 aborted 时不调用摘要', async () => {
    let calls = 0
    const memory = makeMemory(async () => { calls++; return 's' })
    for (let i = 0; i < 8; i++) {
      memory.add({ role: 'user', content: `msg ${i}` })
      memory.add({ role: 'assistant', content: 'ok' })
    }
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await assert.rejects(
      () => memory.compactForPressure({ retainTokens: 10, signal: controller.signal }),
      /cancelled/,
    )
    assert.equal(calls, 0)
  })
})
