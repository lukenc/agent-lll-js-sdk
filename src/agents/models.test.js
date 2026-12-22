import test from 'node:test'
import assert from 'node:assert'
import { resolveModelAliases, modelEnum, resolveModel } from './models.js'
import { AgentTypeError } from './errors.js'
import { resolveProtocolAdapter } from '../protocols/index.js'
import { createMainProtocolTarget } from '../protocols/target.js'

const mainTarget = createMainProtocolTarget({
  protocol: 'anthropic-messages',
  protocolOptions: { version: '2026-10-21', lane: 'main' },
}, resolveProtocolAdapter('anthropic-messages'))
const simpleTarget = createMainProtocolTarget({
  protocol: 'openai-chat-completions',
  protocolOptions: { lane: 'simple' },
}, resolveProtocolAdapter('openai-chat-completions'))

const parent = {
  model: 'gpt-4o', apiKey: 'sk-main', url: 'https://main.example/v1/chat/completions',
  simpleModel: 'gpt-4o-mini', simpleApiKey: 'sk-simple', simpleUrl: 'https://simple.example/v1/chat/completions',
  mainTarget, simpleTarget,
}

test('未配置时默认给出 fast / main 两个别名', () => {
  const aliases = resolveModelAliases(parent, undefined)
  assert.deepStrictEqual(Object.keys(aliases), ['fast', 'main'])
  assert.deepStrictEqual(aliases.fast,
    {
      model: 'gpt-4o-mini', apiKey: 'sk-simple', url: 'https://simple.example/v1/chat/completions',
      vision: false, protocolTarget: simpleTarget,
    })
  assert.deepStrictEqual(aliases.main,
    {
      model: 'gpt-4o', apiKey: 'sk-main', url: 'https://main.example/v1/chat/completions',
      vision: false, protocolTarget: mainTarget,
    })
  assert.deepStrictEqual(modelEnum(aliases), ['fast', 'main'])
})

test('主机配置的别名替换默认表，缺失字段回退父配置', () => {
  const aliases = resolveModelAliases(parent, {
    haiku: { model: 'claude-haiku-4-5', apiKey: 'sk-anthropic', url: 'https://api.anthropic.com/v1/messages' },
    cheap: { model: 'deepseek-chat' },   // 只给 model → apiKey/url 回退父主配置
  })
  assert.deepStrictEqual(modelEnum(aliases), ['haiku', 'cheap'])
  assert.strictEqual(aliases.cheap.apiKey, 'sk-main')
  assert.strictEqual(aliases.cheap.url, 'https://main.example/v1/chat/completions')
  assert.strictEqual(aliases.haiku.model, 'claude-haiku-4-5')
  assert.strictEqual(aliases.haiku.protocolTarget.protocol, 'openai-chat-completions',
    'Anthropic-looking URL must not infer the Anthropic protocol')
  assert.strictEqual(aliases.cheap.protocolTarget.protocol, 'openai-chat-completions',
    'changing only the model without protocol must use the public default')
})

test('resolveModel 优先级：入参 > 类型 > 继承父', () => {
  const aliases = resolveModelAliases(parent, undefined)
  const type = { model: 'main' }

  const byArg = resolveModel({ requested: 'fast', type, aliases, parent })
  assert.strictEqual(byArg.alias, 'fast')
  assert.strictEqual(byArg.model, 'gpt-4o-mini')
  assert.strictEqual(byArg.protocolTarget, simpleTarget)

  const byType = resolveModel({ requested: undefined, type, aliases, parent })
  assert.strictEqual(byType.alias, 'main')
  assert.strictEqual(byType.model, 'gpt-4o')
  assert.strictEqual(byType.protocolTarget, mainTarget)

  const inherited = resolveModel({ requested: undefined, type: { model: null }, aliases, parent })
  assert.strictEqual(inherited.alias, null)
  assert.strictEqual(inherited.model, 'gpt-4o')
  assert.strictEqual(inherited.apiKey, 'sk-main')
  assert.strictEqual(inherited.protocolTarget, mainTarget)
})

test('协议目标优先级：同目标继承，改目标默认 OpenAI，显式协议与选项优先', () => {
  const aliases = resolveModelAliases(parent, {
    inherited: {},
    sameValues: { model: parent.model, url: parent.url, apiKey: parent.apiKey },
    changedKey: { apiKey: 'sk-other' },
    explicitAnthropic: {
      model: 'claude-sonnet',
      apiKey: 'sk-anthropic',
      url: 'https://api.anthropic.com/v1/messages',
      protocol: 'anthropic-messages',
      protocolOptions: { version: 'custom-version', beta: ['tool-beta'] },
    },
    explicitOpenAI: { protocol: 'openai-chat-completions', protocolOptions: { dialect: 'strict' } },
    inheritedWithOptions: { protocolOptions: { childOnly: true } },
  })

  assert.strictEqual(aliases.inherited.protocolTarget, mainTarget)
  assert.strictEqual(aliases.sameValues.protocolTarget, mainTarget,
    'actual model/URL/key equality, not field presence, controls inheritance')
  assert.strictEqual(aliases.changedKey.protocolTarget.protocol, 'openai-chat-completions')
  assert.deepStrictEqual(aliases.changedKey.protocolTarget.protocolOptions, {})

  assert.strictEqual(aliases.explicitAnthropic.protocolTarget.protocol, 'anthropic-messages')
  assert.deepStrictEqual(aliases.explicitAnthropic.protocolTarget.protocolOptions, {
    version: 'custom-version', beta: ['tool-beta'],
  })
  assert.strictEqual(Object.isFrozen(aliases.explicitAnthropic.protocolTarget), true)
  assert.strictEqual(Object.isFrozen(aliases.explicitAnthropic.protocolTarget.protocolOptions.beta), true)

  assert.strictEqual(aliases.explicitOpenAI.protocolTarget.protocol, 'openai-chat-completions')
  assert.deepStrictEqual(aliases.explicitOpenAI.protocolTarget.protocolOptions, { dialect: 'strict' })
  assert.strictEqual(aliases.inheritedWithOptions.protocolTarget.protocol, 'anthropic-messages')
  assert.deepStrictEqual(aliases.inheritedWithOptions.protocolTarget.protocolOptions, {
    version: '2026-10-21', lane: 'main', childOnly: true,
  })
})

test('协议目标解析在构造期拒绝未知协议，且 target 不含 endpoint/model/凭据', () => {
  assert.throws(
    () => resolveModelAliases(parent, { bad: { protocol: 'openai-responses-preview' } }),
    /openai-chat-completions, anthropic-messages, openai-responses/,
  )

  const [resolved] = Object.values(resolveModelAliases(parent, {
    safe: { apiKey: 'sentinel-secret', protocol: 'anthropic-messages' },
  }))
  assert.deepStrictEqual(Object.keys(resolved.protocolTarget), ['protocol', 'protocolOptions'])
  assert.strictEqual('url' in resolved.protocolTarget, false)
  assert.strictEqual('model' in resolved.protocolTarget, false)
  assert.strictEqual('apiKey' in resolved.protocolTarget, false)
  assert.strictEqual(JSON.stringify(resolved.protocolTarget).includes('sentinel-secret'), false)
})

test('未知别名抛 AgentTypeError 且消息列出可用别名', () => {
  const aliases = resolveModelAliases(parent, undefined)
  assert.throws(
    () => resolveModel({ requested: 'opus', type: { model: null }, aliases, parent }),
    (err) => err instanceof AgentTypeError && err.message.includes('fast') && err.message.includes('main'),
  )
})

test('解析结果不把 apiKey 暴露在 alias 枚举里', () => {
  const aliases = resolveModelAliases(parent, undefined)
  assert.ok(!JSON.stringify(modelEnum(aliases)).includes('sk-'))
})

test('别名携带 vision：main 继承 vision，fast 取 simpleVision，宿主别名可显式声明', () => {
  const p = { ...parent, vision: true, simpleVision: false }
  const d = resolveModelAliases(p, undefined)
  assert.strictEqual(d.main.vision, true)
  assert.strictEqual(d.fast.vision, false)

  const c = resolveModelAliases(p, {
    inherit: {},                          // 不指定 model → 继承父模型 → 继承 vision
    other: { model: 'text-only-model' },  // 换了模型又没声明 → false
    eyes: { model: 'vl-model', vision: true },
  })
  assert.deepStrictEqual([c.inherit.vision, c.other.vision, c.eyes.vision], [true, false, true])

  assert.strictEqual(resolveModel({ requested: undefined, type: null, aliases: d, parent: p }).vision, true)
  assert.strictEqual(resolveModel({ requested: 'fast', type: null, aliases: d, parent: p }).vision, false)
})
