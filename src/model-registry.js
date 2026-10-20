/**
 * 模型上下文窗口注册表。
 *
 * 内置表是「声明值」，不是硬事实：不同供应商的同一模型别名、自部署模型、
 * 以及上游升级后的窗口都可能不同，使用方可用 `registerModel` 覆盖。
 * 查不到时回退到全局默认窗口，并每个模型只 warn 一次。
 *
 * 设计说明见 docs/design/context-control.md。
 */

/** 全局默认窗口（token）。保守取值：主流模型的常见下限。 */
const DEFAULT_CONTEXT_WINDOW = 128000

/** 内置常见模型表。值可被 registerModel 覆盖。 */
const BUILTIN_MODELS = Object.freeze({
  'gpt-4o': 128000,
  'gpt-4o-mini': 128000,
  'gpt-4.1': 1047576,
  'o1': 200000,
  'o3': 200000,
  'deepseek-chat': 128000,
  'deepseek-reasoner': 128000,
  'qwen-plus': 131072,
  'qwen-max': 32768,
  'moonshot-v1-8k': 8192,
  'moonshot-v1-32k': 32768,
  'moonshot-v1-128k': 131072,
  'glm-4-plus': 131072,
  'mimo-v2.5': 131072,
  'claude-sonnet-5-5': 1000000,
  'claude-opus-5-5': 1000000,
})

/** @type {Map<string, { contextWindow: number, maxOutputTokens?: number }>} model 级条目 */
let byModel = new Map()
/** @type {Map<string, { contextWindow: number, maxOutputTokens?: number }>} provider+model 级条目 */
let byProviderModel = new Map()
let defaultContextWindow = DEFAULT_CONTEXT_WINDOW
/** 已 warn 过的模型，避免每轮刷屏 */
const warned = new Set()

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

function assertModelName(model) {
  if (typeof model !== 'string' || model.length === 0) {
    throw new RangeError('model name must be a non-empty string')
  }
}

/** 校验并复制一份条目，拒绝未知字段与非法值。 */
function normalizeInfo(info) {
  if (info === null || typeof info !== 'object' || Array.isArray(info)) {
    throw new RangeError('model info must be an object')
  }
  for (const key of Object.keys(info)) {
    if (key !== 'contextWindow' && key !== 'maxOutputTokens') {
      throw new RangeError(`model info: unknown key "${key}"`)
    }
  }
  assertPositiveInteger('model info.contextWindow', info.contextWindow)
  if (info.maxOutputTokens !== undefined) {
    assertNonNegativeInteger('model info.maxOutputTokens', info.maxOutputTokens)
  }
  return {
    contextWindow: info.contextWindow,
    ...(info.maxOutputTokens === undefined ? {} : { maxOutputTokens: info.maxOutputTokens }),
  }
}

/**
 * 注册或覆盖一个模型的窗口。不传 provider 时是 model 级（任何 provider 都可命中）。
 * @param {string} model
 * @param {{ contextWindow: number, maxOutputTokens?: number }} info
 * @param {{ provider?: string }} [opts]
 */
export function registerModel(model, info, opts = {}) {
  assertModelName(model)
  const normalized = normalizeInfo(info)
  const target = opts.provider
    ? byProviderModel
    : byModel
  const key = opts.provider ? `${opts.provider}\u0000${model}` : model
  target.set(key, normalized)
  warned.delete(model)
}

/**
 * 批量注册。值可以是数字（只给 contextWindow）或 info 对象。
 * @param {Record<string, number | { contextWindow: number, maxOutputTokens?: number }>} table
 * @param {{ provider?: string }} [opts]
 */
export function registerModels(table, opts = {}) {
  for (const [model, value] of Object.entries(table)) {
    registerModel(model, typeof value === 'number' ? { contextWindow: value } : value, opts)
  }
}

/** 注销一个模型条目；不存在时无操作。 */
export function unregisterModel(model, opts = {}) {
  assertModelName(model)
  const key = opts.provider ? `${opts.provider}\u0000${model}` : model
  ;(opts.provider ? byProviderModel : byModel).delete(key)
}

/**
 * 查模型窗口。顺序：provider+model → 仅 model → 全局默认。
 * @param {string | undefined} provider
 * @param {string} model
 * @returns {{ contextWindow: number, maxOutputTokens?: number, source: 'provider-model' | 'model' | 'default' }}
 */
export function getModelInfo(provider, model) {
  if (provider) {
    const exact = byProviderModel.get(`${provider}\u0000${model}`)
    if (exact) return { ...exact, source: 'provider-model' }
  }
  const shared = byModel.get(model)
  if (shared) return { ...shared, source: 'model' }
  if (!warned.has(model)) {
    warned.add(model)
    console.warn(
      `[model-registry] no context window for "${model}"; using default ${defaultContextWindow}. `
      + 'Call registerModel() to declare it.',
    )
  }
  return { contextWindow: defaultContextWindow, source: 'default' }
}

/** 设置查不到模型时的全局默认窗口。 */
export function setDefaultContextWindow(tokens) {
  assertPositiveInteger('defaultContextWindow', tokens)
  defaultContextWindow = tokens
}

/** @returns {number} */
export function getDefaultContextWindow() {
  return defaultContextWindow
}

/** 恢复内置表与默认值。仅供测试。 */
export function resetModelRegistry() {
  byModel = new Map(
    Object.entries(BUILTIN_MODELS).map(([model, contextWindow]) => [model, { contextWindow }]),
  )
  byProviderModel = new Map()
  defaultContextWindow = DEFAULT_CONTEXT_WINDOW
  warned.clear()
}

resetModelRegistry()
