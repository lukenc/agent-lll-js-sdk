/**
 * 模型别名解析。
 *
 * `agent` 工具的 `model` 入参形状恒为 `{ type: 'string', enum: [...] }`，
 * 但 enum 内容由主机配置的别名表生成 —— 本 SDK 是多供应商的，
 * 写死某一家的型号对 DeepSeek / Qwen 用户毫无意义。
 *
 * 默认两个别名：
 *   fast → Agent 的 simpleModel / simpleApiKey / simpleUrl（既有 sidecar 三件套）
 *   main → Agent 的 model / apiKey / url
 */
import { AgentTypeError } from './errors.js'
import { normalizeReasoningEffort } from '../reasoning.js'
import { resolveProtocolAdapter } from '../protocols/index.js'
import { createMainProtocolTarget, deriveSubagentProtocolTarget } from '../protocols/target.js'

/**
 * Resolve the parent target used by one built-in alias. Real Agent instances
 * always expose both targets; the fallback keeps internal test doubles and
 * older embedders on the public OpenAI default without inferring from URLs.
 */
function parentProtocolTarget(parent, targetKey = 'mainTarget') {
  const target = parent?.[targetKey] ?? parent?.mainTarget
  if (target) return target
  const adapter = resolveProtocolAdapter()
  return createMainProtocolTarget({}, adapter)
}

/**
 * Resolve a configured alias target after its endpoint/model tuple is known.
 *
 * - Unchanged tuple + no protocol override inherits the exact parent target.
 * - Any changed model/URL/key starts from a fresh target. Without an explicit
 *   protocol that fresh target is the public OpenAI default.
 * - Explicit protocol/options are interpreted only by the selected adapter.
 */
function resolveAliasProtocolTarget(parent, spec, { model, apiKey, url }) {
  const inherited = parentProtocolTarget(parent)
  const hasProtocol = spec != null && spec.protocol !== undefined
  const hasOptions = spec != null && spec.protocolOptions !== undefined
  const changed = model !== parent.model || apiKey !== parent.apiKey || url !== parent.url

  const overrides = {
    ...(hasProtocol ? { protocol: spec.protocol } : {}),
    ...(hasOptions ? { protocolOptions: spec.protocolOptions } : {}),
  }

  if (!changed) {
    if (!hasProtocol && !hasOptions) return inherited
    const adapter = resolveProtocolAdapter(hasProtocol ? spec.protocol : inherited.protocol)
    return deriveSubagentProtocolTarget(inherited, overrides, adapter)
  }

  // A changed endpoint/model/credential is a new invocation target. Derive
  // without parent options so protocol defaults and endpoint-specific options
  // are applied by the child runtime rather than leaking from the old target.
  const adapter = resolveProtocolAdapter(hasProtocol ? spec.protocol : undefined)
  return deriveSubagentProtocolTarget(
    inherited,
    { ...overrides, protocol: adapter.protocol },
    adapter,
    { inheritParentOptions: false },
  )
}

/**
 * @param {{ model: string, apiKey: string, url: string,
 *           simpleModel: string, simpleApiKey: string, simpleUrl: string,
 *           mainTarget?: object, simpleTarget?: object,
 *           vision?: boolean, simpleVision?: boolean }} parent
 * @param {Record<string, { model?: string, apiKey?: string, url?: string, vision?: boolean,
 *           reasoningEffort?: string|null, protocol?: string, protocolOptions?: object }>|undefined} configured
 * @returns {Record<string, { model: string, apiKey: string, url: string, vision: boolean,
 *           protocolTarget: object, reasoningEffort?: string|null }>}
 *   `reasoningEffort` 只在宿主显式声明时出现（null = 显式不发）；未声明时派生那一刻按
 *   "同模型同端点则继承父级"解析，见 `resolveModel`。
 */
export function resolveModelAliases(parent, configured) {
  if (!configured || Object.keys(configured).length === 0) {
    return {
      fast: {
        model: parent.simpleModel,
        apiKey: parent.simpleApiKey,
        url: parent.simpleUrl,
        vision: parent.simpleVision === true,
        protocolTarget: parentProtocolTarget(parent, 'simpleTarget'),
      },
      main: {
        model: parent.model,
        apiKey: parent.apiKey,
        url: parent.url,
        vision: parent.vision === true,
        protocolTarget: parentProtocolTarget(parent),
      },
    }
  }
  /** @type {Record<string, { model: string, apiKey: string, url: string, vision: boolean, protocolTarget: object, reasoningEffort?: string|null }>} */
  const out = {}
  for (const [alias, spec] of Object.entries(configured)) {
    const resolved = {
      model: spec?.model ?? parent.model,
      apiKey: spec?.apiKey ?? parent.apiKey,
      url: spec?.url ?? parent.url,
    }
    out[alias] = {
      ...resolved,
      // 视觉能力跟着模型走：没换模型就继承；换了模型却没声明，按不收图处理（与 Agent 默认一致）。
      vision: typeof spec?.vision === 'boolean' ? spec.vision : (spec?.model == null ? parent.vision === true : false),
      protocolTarget: resolveAliasProtocolTarget(parent, spec, resolved),
      // 非法取值在构造期抛（与 Agent 的 reasoningEffort 同一校验），不拖到派生时才炸。
      ...(spec != null && 'reasoningEffort' in spec
        ? { reasoningEffort: normalizeReasoningEffort(spec.reasoningEffort, `subagents.modelAliases.${alias}.reasoningEffort`) ?? null }
        : {}),
    }
  }
  return out
}

/** 别名键数组，用于 `agent` / `graph_start` 工具 schema 的 enum。不含任何凭据。 */
export function modelEnum(aliases) {
  return Object.keys(aliases)
}

/**
 * 子 agent 的思考强度。显式声明优先（null = 不发）；否则只有解析出的模型与端点都同父级
 * 时才继承父级 —— 取值集合各家不同，换了模型照抄父级的值可能被新供应商拒绝。
 * 在派生那一刻读父级，宿主中途改 `agent.reasoningEffort` 对之后派出的子 agent 生效。
 */
function childReasoningEffort(spec, parent) {
  if (spec != null && 'reasoningEffort' in spec) return spec.reasoningEffort ?? undefined
  const sameTarget = spec == null || (spec.model === parent.model && spec.url === parent.url)
  return sameTarget && typeof parent.reasoningEffort === 'string' && parent.reasoningEffort
    ? parent.reasoningEffort
    : undefined
}

/**
 * 优先级：调用入参 `model` > `Agent_Type.model` > 继承父模型。
 * @returns {{ alias: string|null, model: string, apiKey: string, url: string, vision: boolean,
 *   protocolTarget: object, reasoningEffort?: string }}
 *   `reasoningEffort` 只在要发时出现。
 */
export function resolveModel({ requested, type, aliases, parent }) {
  const alias = requested ?? type?.model ?? null
  if (alias == null) {
    const effort = childReasoningEffort(null, parent)
    return {
      alias: null, model: parent.model, apiKey: parent.apiKey, url: parent.url, vision: parent.vision === true,
      protocolTarget: parentProtocolTarget(parent),
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    }
  }
  const spec = aliases[alias]
  if (!spec) {
    throw new AgentTypeError(
      `unknown model alias "${alias}". Available: ${modelEnum(aliases).join(', ')}`,
    )
  }
  const effort = childReasoningEffort(spec, parent)
  return {
    alias, model: spec.model, apiKey: spec.apiKey, url: spec.url, vision: spec.vision === true,
    protocolTarget: spec.protocolTarget ?? resolveAliasProtocolTarget(parent, spec, spec),
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
  }
}
