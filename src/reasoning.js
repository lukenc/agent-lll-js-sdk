/**
 * 思考型模型的两件事：思考内容的保存与回传，以及 `reasoning_effort` 请求字段。
 * 机制说明见 docs/design/reasoning.md。
 *
 * OpenAI 兼容接口使用字符串 `reasoning_content` / `reasoning` 字段。协议
 * adapter 则可以把完整、不透明的 replay state 挂在 `provider_state` 上，并
 * 通过 `visibleReasoning` hook 只投影允许公开的文本。共同层不解析 replay。
 */

import {
  readProviderState,
  visibleProviderReasoning,
} from './model-io/provider-state.js'
import { resolveProtocolAdapter } from './protocols/index.js'
import {
  REASONING_FIELDS,
  fillReasoningEcho,
  stringReasoningText,
  withReasoning,
} from './reasoning-fields.js'

export {
  REASONING_FIELDS,
  fillReasoningEcho,
  withReasoning,
}

/**
 * 读一条消息上的可见思考文本。OpenAI-compatible string fields keep their
 * existing priority. When those fields are absent, opaque ProviderState is
 * routed by protocol to its owning adapter; this module never inspects replay.
 *
 * @param {object|null|undefined} message
 * @returns {string|undefined} visible reasoning text, an empty string, or undefined
 */
export function reasoningText(message) {
  const stringText = stringReasoningText(message)
  if (stringText !== undefined) return stringText
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return undefined
  }
  if (!Object.hasOwn(message, 'provider_state')) return undefined

  const providerState = readProviderState(message)
  return visibleProviderReasoning({
    providerState,
    resolveAdapter: resolveProtocolAdapter,
  })
}

/**
 * 构造期校验 `reasoningEffort`。取值集合各家不同（OpenAI none…xhigh、DeepSeek low/high/max、
 * Kimi K3 low/high/max ……），SDK 只校验形状，取值合不合法交给供应商。
 * @param {unknown} value
 * @param {string} [name]
 * @returns {string|undefined} 未配置（undefined / null）时返回 undefined
 */
export function normalizeReasoningEffort(value, name = 'reasoningEffort') {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${name} must be a non-empty string (e.g. 'low' | 'medium' | 'high'), got ${typeof value === 'string' ? '""' : typeof value}`)
  }
  return value
}

/**
 * 请求体里的 `reasoning_effort` 片段。只有显式配置了非空字符串才发 —— 不替用户决定
 * 思考强度（同 `max_tokens` 的约定）。运行时把属性改成 null / '' 即停止发送。
 * @param {unknown} effort
 * @returns {{ reasoning_effort?: string }}
 */
export function reasoningEffortParam(effort) {
  return typeof effort === 'string' && effort.length > 0 ? { reasoning_effort: effort } : {}
}
