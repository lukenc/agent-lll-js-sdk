/**
 * SubagentRunner —— 造子 Agent、跑、按失败类型重试、把终态渲染成 Agent_Result。
 *
 * 用**组合**而非继承：子 agent 就是一个普通的 `Agent` 实例，因此 ReAct 循环、
 * 工具执行的分类与容错、telemetry、skill / MCP 全部白拿，不复制一份必然分叉的
 * 循环代码。
 *
 * `run()` **永不 throw** —— 任何异常都被分类成 failureKind 并渲染成结构化失败
 * 结果回给主 agent，由主 agent 决定换模型 / 缩范围 / 放弃（§2）。
 *
 * **取消是一等结果，不是失败的一种。** `cancelHandle`（本模块导出，`agent_cancel`
 * 工具与 `runtime.close()` 共用）先把 handle 转到终态 `cancelled` 再 abort；
 * `_finishFailed` / `_finishSucceeded` 发现 handle 已经是 `cancelled` 时一律
 * 让位给 `_finishCancelled`——不管重试循环里兜到的异常长什么样，都不会把一次
 * 主动取消误渲染成 `status: 'failed'`。
 */
import { getAgentType, normalizeAttemptTimeoutMs } from './types.js'
import { renderContract } from './contract.js'
import { finalizeWorktree } from './isolation.js'
import { wrapMemoryForMirror } from './mirror.js'
import { SlidingWindowMemory } from '../memory.js'

// `normalizeAttemptTimeoutMs` 的**定义**在 types.js（Agent_Type 那一侧也要用它，而
// types.js 若反向 import 本模块就构成引用环 —— 见下面那条"不要静态 import Agent"的
// 注释）。这里 re-export，所以机制的公开面仍然长在 runner 这一侧，调用方按
// `import { normalizeAttemptTimeoutMs } from './runner.js'` 取用即可。
export { normalizeAttemptTimeoutMs }

// 注意：**不要**在这里静态 import `Agent` —— agent.js → runtime.js → runner.js
// 已经构成引用环，静态 import 会让求值顺序变得脆弱。默认工厂改用动态 import，
// 在第一次真正要造子 agent 时才解析。

/** 可重试的失败类型。其余重跑多半同样结果，纯烧 token。 */
export const RETRYABLE_KINDS = new Set(['rate_limited', 'llm_error', 'network', 'timeout'])

/**
 * 派生新 agent 的能力 —— 由 `Agent_Type.canSpawn` 单独把关。
 *
 * `agent` 工具自己会算 `ctx.depth + 1`（`tools.js`），因此顺着这条路往下派的
 * agent 是逐层加深的，`maxDepth` 与按深度分池的并发槽都照常成立。
 */
export const SPAWN_TOOLS = new Set(['agent'])

/**
 * 图编排工具 —— **无条件**不下发给任何子 agent，`canSpawn` 也不放行。
 *
 * 这四个工具作用于**编排者那一个**图容器：子 agent 拿到的是父 agent 的工具闭包，
 * 闭包里捕获的是父的 runtime，工具本身没有"是谁在调"的概念。于是一个子 agent 的
 * `agent_graph` 会改写父的 `activeGraphId`，它的 `graph_close` 能关掉父正在编排的
 * 任务，它起的节点全被记在 `main` 名下 —— 而 `_startNode` 写死 `depth: 1`，子 agent
 * 经由图起的孙 agent 会跟它自己抢同一个深度的并发池：一个 depth-1 的子 agent 调
 * `graph_start({ run_in_background: false })` 会 await 它自己正占着的那个池，默认
 * `maxConcurrent: 4` 下四个这样的子 agent 就把池坐死了 —— 而按深度分池本来正是为了
 * 让这种死锁不可能发生。
 *
 * 关掉或重跑**父 agent 正在编排的**那个任务，本来就不是子 agent 有依据做的决定；
 * 这里只是把那条一直写在注释里的规则真正执行到位。
 */
export const GRAPH_TOOLS = new Set([
  'agent_graph', 'graph_start', 'graph_close', 'graph_reactivate',
])

/**
 * 无论 `Agent_Type.tools` 怎么写，子 agent 都会保留的基础设施工具 ——
 * `tools` 这个字段回答的是"这个类型能干哪些*活*"，不是"它可不可以记录自己
 * 干了什么、搜历史、或者向用户求助"。一个类型写 `tools: ['read_file']` 的
 * 意思是"这个 agent 只读文件"，不是"它也不准写产物、搜历史、问用户"——
 * 后面这几件事是框架自身运转的一部分，不该被任务工具的白名单连带关掉。
 *
 * 产物轨（`artifact_write` / `artifact_list`）尤其关键：它是这套系统跨 agent
 * 安全的**主方案**（浏览器环境既没有 git worktree 也没有 `shell_exec`），一个
 * 窄类型如果因为没在 `tools` 里点名就悄悄丢了它，等于最后一道护栏被自己的
 * 配置拆掉。
 *
 * 与 `tool-filter.js` 的 `BASE_TOOLS`（commit `20617d8`）同一思路：`ToolFilter`
 * 对任何意图结果都恒定保留 `BASE_TOOLS`；这里对任何 `Agent_Type.tools` 都恒定
 * 保留 `FLOOR_TOOLS`。**不包含**编排工具 —— 能不能再往下派 agent 由 `canSpawn`
 * 单独把关，图工具则谁都拿不到，floor 不该替这两条把关做主。
 */
export const FLOOR_TOOLS = new Set([
  'artifact_write', 'artifact_list', 'history_search', 'history_get', 'send_message', 'ask_user',
])

/**
 * 单次 attempt 截止时间的默认值（毫秒）—— 10 分钟。
 *
 * 这个数不是新拍的：子 agent 系统的设计当初写的就是
 * `retry = { maxAttempts = 3, attemptTimeoutMs = 600000 }`，设计里有、实现里漏了，
 * 而 0.9.0 的 CHANGELOG 把这次漏掉追认成了"刻意留白"。它还与 `keepAliveTimeoutMs`
 * 默认同值 —— 编排者愿意为一次等待花的上限，正好是它愿意为一个子任务花的上限。
 */
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 600000

/** `AttemptTimeoutError.code`，也是 `attemptDeadline` 到点时 abort reason 上带的那个 code。 */
export const ATTEMPT_TIMEOUT_CODE = 'SUBAGENT_ATTEMPT_TIMEOUT'

/**
 * `setTimeout` 的上限（2^31-1，约 24.8 天）。超过它 Node 会**立即**触发表 —— 一个
 * 想表达"几乎不设界"的大数于是变成"当场超时"，所以上限要钳到这个数。
 */
export const MAX_TIMER_DELAY_MS = 2147483647

/**
 * 单次 attempt 到点时 abort 的那个 reason。
 *
 * 带 `_failureKind = 'timeout'` 走的是 `MaxRoundsError` 那套既有惯例 —— `classifyFailure`
 * 优先采信它，比读消息正则可靠；消息里仍然写着 "timed out"，所以两条路指向同一个结论，
 * 改文案不会让分类静默退化成不可重试的 `tool_error`。
 *
 * 可观测字段是 `name` / `code` / `timeoutMs` 三个。
 */
export class AttemptTimeoutError extends Error {
  constructor(timeoutMs, code = ATTEMPT_TIMEOUT_CODE) {
    super(`subagent attempt timed out after ${timeoutMs}ms`)
    this.name = 'AttemptTimeoutError'
    this.code = code
    this.timeoutMs = timeoutMs
    this._failureKind = 'timeout'
  }
}

/**
 * 给一次 attempt 装一张截止表，与调用方的 signal 融合。
 *
 * **不用 `AbortSignal.any` 也不用 `using`/`Symbol.dispose`** —— 本包的支持下限是 Node 18（`package.json` 的
 * `engines.node: ">=18.0.0"`，且不做任何转译），而 `AbortSignal.any` 是 Node 20.3.0+。
 * 仓内已有同一个取舍的先例：`src/mcp/transports/sse.js` 的 `combineSignals`，它的注释写着
 * "Node 18+ 有 `AbortSignal.any(...)`，但为兼容更老的语义与测试环境我们手动实现"。
 * `[Symbol.dispose]` 同理换成显式 `clear()` + `try/finally`。
 *
 * 语义（逐条由 `runner-attempt-timeout.test.js` 钉住）：
 *   - **先到者胜**：上游（调用方取消 / `agent_cancel` / `closeSubagents()`）先 abort 就把
 *     它的 reason 原样转发，`timedOut()` 是 `undefined` —— 一次刻意的取消不该被读成
 *     "这个子 agent 出故障了"；我们的表先到则 `timedOut()` 返回那个错误，之后上游再
 *     abort 是 no-op。
 *   - 上游**预先已 aborted** → 当场转发且不装表（一个已经取消的 attempt 没有再等十分钟的
 *     余地）。
 *   - `timeoutMs` 为 `null` / `<= 0` / 非数 → **不装表**，`signal` 就是上游本身（没有上游
 *     则是 `undefined`），`clear()` 是空操作。
 *
 * `timedOut()` 用**闭包身份**判定而不是按 code 扫 signal 的 reason：
 * 这样更强一层。一个**父** attempt 的截止表 abort 了子 agent 的融合 signal 时，子这一侧的
 * `fired` 仍是 `null`，于是它被分类成 `aborted` 而不是 `timeout` —— 父超时会连带停掉子，
 * 但那是父的账，不该让子背上"我自己超时了"并去重试。按 code 扫 reason 只在远处读
 * 一个裸 signal、没有闭包可用时才需要。
 *
 * `clear()` 两件事都做，少一件都是一个真实缺陷：
 *   - `clearTimeout` —— 漏掉的话每次 attempt 都给宿主进程留下一个最长 10 分钟的活表，
 *     Node 的事件循环要等它触发才退出，README「后台 agent 跨 `chat()` 存活，全部 settle
 *     之后进程自然退出」那条承诺就变成"跑完了也不退出"。
 *   - `removeEventListener` —— `{ once: true }` 只在**真的 abort** 时自摘。每次 attempt
 *     都往同一个调用方 signal 上融一张新表，三次重试就是三个常驻监听器，`maxAttempts`
 *     再大一点就是 `MaxListenersExceededWarning`（`agent-keepalive.test.js` 已经为
 *     `nextEvent` 钉过同一个回归形状）。
 *
 * @param {AbortSignal|undefined|null} upstream 调用方的 signal（`run()` 收到的那个）
 * @param {number|null|undefined} timeoutMs
 * @returns {{ signal: AbortSignal|undefined, timedOut: () => AttemptTimeoutError|undefined, clear: () => void }}
 */
export function attemptDeadline(upstream, timeoutMs) {
  const live = upstream && typeof upstream.addEventListener === 'function' ? upstream : null
  const armed = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0

  if (!armed) {
    // 不装表：逐字节等同没有这个特性时的行为。
    return { signal: live ?? undefined, timedOut: () => undefined, clear: () => {} }
  }

  const controller = new AbortController()
  /** 只有**我们的表**赢了才非 null —— 分类的唯一依据。 */
  let fired = null
  let forward = null
  let timer = null
  let cleared = false

  const clear = () => {
    if (cleared) return
    cleared = true
    if (timer != null) { clearTimeout(timer); timer = null }
    if (live && forward) {
      try { live.removeEventListener('abort', forward) } catch { /* 非标准 signal 实现 */ }
      forward = null
    }
  }

  if (live?.aborted) {
    try { controller.abort(live.reason) } catch { controller.abort() }
    return { signal: controller.signal, timedOut: () => undefined, clear }
  }

  if (live) {
    forward = () => {
      try { controller.abort(live.reason) } catch { controller.abort() }
    }
    live.addEventListener('abort', forward, { once: true })
  }

  timer = setTimeout(() => {
    timer = null
    fired = new AttemptTimeoutError(timeoutMs)
    controller.abort(fired)
  }, Math.min(timeoutMs, MAX_TIMER_DELAY_MS))

  return { signal: controller.signal, timedOut: () => fired ?? undefined, clear }
}

export function classifyFailure(err) {
  if (!err) return 'tool_error'
  // _runOnce 抛的 MaxRoundsError 自带分类，优先采信。
  if (typeof err._failureKind === 'string') return err._failureKind
  const status = typeof err.status === 'number' ? err.status : null
  if (status === 429) return 'rate_limited'
  if (status != null && status >= 500) return 'llm_error'
  if (err.name === 'LlmStreamIncompleteError') return 'llm_error'
  if (err.name === 'AbortError') return 'aborted'
  if (err.name === 'TimeoutError') return 'timeout'
  const message = String(err.message ?? '')
  if (/timed out/i.test(message)) return 'timeout'
  if (/fetch failed|ECONNRESET|ENOTFOUND|ECONNREFUSED|network/i.test(message)) return 'network'
  return 'tool_error'
}

/**
 * 取消一个 handle 的**唯一**入口 —— `agent_cancel` 工具与 `runtime.close()` 都
 * 必须走这里，不能各自转态 + abort。
 *
 * 原因：两处若各写各的 `abort()` 用法就会分叉——裸 `controller.abort()` 让
 * `signal.reason` 落成一个标准 `DOMException`（name 为 `AbortError`），而
 * `controller.abort(someString)` 会让 fetch 之类的调用点把那个字符串原样
 * reject 出去，字符串没有 `.name`，`classifyFailure` 就误判成 `tool_error`——
 * 一次刻意的取消于是被下游读成了"这个子 agent 出故障了"。这里统一构造一个
 * `name: 'AbortError'` 的 `Error` 当 abort reason，两条路径此后行为一致；人类
 * 可读的取消理由挂在 `.message` 上，因此还能顺着 `classifyFailure` 之后的
 * `lastError` 一路带到 `agent.cancelled` 事件与渲染出的 Agent_Result 里。
 *
 * 同时把 handle 转到终态 `cancelled`——这是让 `_finishFailed` 不再把已取消的
 * handle 误判成失败的前提：转态发生在 `abort()` 调用之前，因此无论 abort 传导
 * 进子 agent 要花多久，`handle.state` 在那之前就已经是 `cancelled` 了。
 *
 * 给了 `ask` 时还会 settle 掉这个 agent 全部待答提问：abort 信号要等当前那次工具
 * 调用返回才被看见，而阻塞在 `ask_user` 里的 agent 正卡在一次工具调用里 —— 不
 * settle 它的提问，这次取消就只是改了个状态，agent 本人还在等人回答。
 *
 * @param {import('./handle.js').AgentHandle} handle
 * @param {{ reason?: string|null, emit?: (type: string, payload: object) => void, ask?: import('./ask.js').AskRegistry|null }} [opts]
 * @returns {boolean} 是否真的执行了取消（handle 已经是终态时为 false，不做任何事）
 */
export function cancelHandle(handle, { reason = null, emit = () => {}, ask = null } = {}) {
  if (handle.isTerminal()) return false
  const humanReason = reason ?? 'cancelled'
  handle._cancelReason = humanReason
  handle.transition('cancelled')
  handle._abort?.abort(makeAbortError(humanReason))
  ask?.cancelByAgent(handle.agentId, humanReason)
  emit('agent.cancelled', {
    agentId: handle.agentId, agentName: handle.name, parentAgentId: handle.parentAgentId,
    reason: humanReason,
  })
  return true
}

function makeAbortError(reason) {
  const err = new Error(reason)
  err.name = 'AbortError'
  return err
}

export class SubagentRunner {
  /**
   * 子 Agent 继承的上下文配置。
   *
   * - `tokenBudget`：只传父级**显式**给的那份。父级默认的 totalTokens 是按父模型窗口
   *   算的 messageBudget，钉给子级会让小窗口子模型按大窗口裁剪。
   * - `context`：子级与父级同一模型时原样继承（自部署模型的显式窗口必须跟过去）；
   *   换了模型只继承压缩策略，窗口与预留交给子模型自己的注册表条目。
   * 不是真 Agent 的父级（测试替身）没有这两个字段，退回旧行为：原样传 tokenBudget。
   *
   * @param {object} parent
   * @param {string} childModel
   * @returns {{ tokenBudget?: object, context?: object|false }}
   */
  static inheritContextOptions(parent, childModel) {
    if (!('_tokenBudgetOption' in parent)) return { tokenBudget: parent.tokenBudget }
    const out = {}
    if (parent._tokenBudgetOption) out.tokenBudget = parent._tokenBudgetOption
    const ctx = parent._contextOption
    if (ctx === undefined) return out
    if (childModel === parent.model || ctx === false) {
      out.context = ctx
    } else {
      // 绝对 token 数是按父模型窗口定的，换模型后可能超出子级预算、让子 Agent 构造即抛；
      // 只带比例与模型无关的字段。
      const compaction = ctx.compaction
      if (compaction === false) out.context = { compaction: false }
      else if (compaction && typeof compaction === 'object') {
        const { thresholdTokens: _t, retainTokens: _r, ...relative } = compaction
        out.context = { compaction: relative }
      }
    }
    return out
  }

  constructor({
    parent, registry, artifacts, sharedHistory, aliases, opts = {}, emit = () => {},
    createAgent = async (options) => {
      const { Agent } = await import('../agent.js')
      return new Agent(options)
    },
    ask = null, mailbox = null,
  }) {
    this.parent = parent
    this.registry = registry
    this.artifacts = artifacts
    this.sharedHistory = sharedHistory
    this.aliases = aliases
    this.opts = opts
    this.emit = emit
    this.createAgent = createAgent
    this.ask = ask
    this.mailbox = mailbox
    /** 最近一次渲染出的契约，便于调试与测试断言。 */
    this.lastRenderedContract = null
  }

  /**
   * 派生子 agent 的构造参数。独立成方法便于测试断言继承关系。
   */
  buildChildOptions(handle, { prompt, inputs }) {
    const type = getAgentType(handle.type)
    const parent = this.parent

    // 显式数组这一支是 floor 与 spawn capability 生效的地方：`type.tools` 只列出
    // *任务*工具，`FLOOR_TOOLS` 里的基础设施工具即使没被点名也留在继承结果里；
    // `canSpawn: true` 同样独立授予 `agent`，不要求宿主把框架能力重复写进任务工具
    // 白名单。两者都与 parent.tools 取交集，绝不凭空造出 parent 没有的工具（比如
    // parent 没接 `hooks.onAskUser` 时 `ask_user` 压根不在 parent.tools 里，这里也
    // 不会替它生造一个）。
    const inherited = type.tools === '*'
      ? parent.tools
      : parent.tools.filter(t => type.tools.includes(t.name)
        || FLOOR_TOOLS.has(t.name)
        || (type.canSpawn && SPAWN_TOOLS.has(t.name)))
    // 两道剔除，把关的东西不同：图工具无条件掉（它们操作的是父 agent 那一个图容器），
    // `agent` 由 `canSpawn` 决定。
    const orchestrationFree = inherited.filter(t => !GRAPH_TOOLS.has(t.name))
    const tools = type.canSpawn
      ? orchestrationFree
      : orchestrationFree.filter(t => !SPAWN_TOOLS.has(t.name))

    const contract = renderContract({
      description: handle.description,
      prompt,
      inputs,
      cwd: handle.isolation?.path ?? null,
    })
    this.lastRenderedContract = contract

    return {
      // Agent 构造函数要求 provider 必填（它用来解析默认 URL）。父 Agent 在
      // Task 9 里记住了自己的 provider 名，这里原样传下去；url 显式覆盖，因此
      // 别名可以指向另一个供应商的端点。
      provider: this.parent._providerName,
      url: handle.model.url,
      apiKey: handle.model.apiKey,
      model: handle.model.model,
      systemPrompt: type.systemPrompt,
      tools,
      strategy: 'react',
      maxRounds: type.maxRounds,
      temperature: type.temperature,
      enableIntentRecognition: type.enableIntentRecognition,
      knowledgeBase: parent.knowledgeBase,
      ...SubagentRunner.inheritContextOptions(parent, handle.model.model),
      validateStreamCompletion: parent.validateStreamCompletion,
      // ProtocolTarget 已在 alias 解析时按 endpoint/model/key 规则确定。Agent 仍通过
      // 公开 protocol/options 入口重建自己的冻结 target；runner 不解释 adapter 私有配置。
      ...(handle.model.protocolTarget
        ? {
            protocol: handle.model.protocolTarget.protocol,
            protocolOptions: handle.model.protocolTarget.protocolOptions,
          }
        : {}),
      // 视觉能力跟着解析出的模型走（别名表里的 vision）；图片上限沿用父级。
      vision: handle.model.vision === true,
      // 思考强度同理：同模型同端点继承父级，别名可显式声明（解析见 models.js）。
      ...(handle.model.reasoningEffort !== undefined ? { reasoningEffort: handle.model.reasoningEffort } : {}),
      imageLimits: parent.imageLimits,
      maxImageBytes: parent.maxImageBytes,
      hooks: this._childHooks(handle),
      // 给假实例/调试用的归属信息（Agent 会忽略未知选项）
      _agentId: handle.agentId,
      _agentName: handle.name,
      _contract: contract,
    }
  }

  _childHooks(handle) {
    const parentHooks = this.parent.hooks ?? {}
    const hooks = {}
    // 转发主机的工具管控策略 —— 不转发等于子 agent 绕过了主机的安全边界。
    if (parentHooks.beforeToolCall) hooks.beforeToolCall = parentHooks.beforeToolCall
    if (parentHooks.afterToolCall) hooks.afterToolCall = parentHooks.afterToolCall
    if (parentHooks.onError) hooks.onError = parentHooks.onError
    if (this.ask) {
      hooks.onAskUser = (question) => this.ask.ask({
        agentId: handle.agentId,
        agentName: handle.name,
        parentAgentId: handle.parentAgentId,
        nodeId: handle.nodeId,
        taskDescription: handle.description,
        question,
      })
    } else if (parentHooks.onAskUser) {
      hooks.onAskUser = parentHooks.onAskUser
    }
    if (this.mailbox) hooks.onRoundStart = () => this._deliverMail(handle)
    return hooks
  }

  /**
   * 轮边界收件：把这个 agent 收件箱里的信封排进它自己的待注入队列。
   *
   * 挂在 `onRoundStart` 上而不是在工具执行中间投递 —— `Agent` 每轮先调
   * `onRoundStart` 再 `_drainPendingInjections()`，所以这里 enqueue 的消息在**同一轮**
   * 就会落进 memory，且落点一定在上一轮的 `assistant(tool_calls)` 与其全部 `tool`
   * 结果之后（那个配对不变量是裁剪逻辑的前提）。
   *
   * 子 agent 实例还没造好（或是不支持注入的测试替身）时**不排空** —— 排空了信就丢了。
   */
  _deliverMail(handle) {
    const child = handle._child
    if (!child || typeof child.enqueueMessage !== 'function') return
    for (const envelope of this.mailbox.drain(handle.agentId)) {
      child.enqueueMessage({ role: 'user', content: this.mailbox.formatForInjection(envelope) })
    }
  }

  /**
   * 重试前的退避时长。默认指数退避（2s / 4s / 8s 上限）。
   * `opts.retry.backoffMs` 显式给数字时直接采用它 —— 测试要把这里压成 0，否则
   * 光是等退避就能让一个测试文件多跑十几秒。
   */
  _backoffMs(attempt) {
    const configured = this.opts.retry?.backoffMs
    if (typeof configured === 'number' && Number.isFinite(configured)) return Math.max(0, configured)
    return Math.min(2 ** attempt * 1000, 8000)
  }

  /**
   * 单次 attempt 的截止时间。优先级 `subagents.retry.attemptTimeoutMs` >
   * `Agent_Type.attemptTimeoutMs` > `DEFAULT_ATTEMPT_TIMEOUT_MS`，与 `maxAttempts` 同形。
   *
   * **必须用显式判 `undefined` 而不是 `??` 收尾**：`null` 是"显式不设截止"，
   * `null ?? DEFAULT` 会把它吞成 600000 —— 一个写了 `attemptTimeoutMs: null` 的宿主
   * 会拿到它刚刚明确关掉的那张表，而且没有任何迹象。
   *
   * 默认值只在这里解析一次。`runtime.js` **不得** eager 填 `retry.attemptTimeoutMs`
   * （它把 `retry` 原样展开传给本类，`runtime.test.js` 钉住了那次展开）—— 谁在那里填了
   * 默认值，类型级配置就永远不可达，`maxAttempts` 已经踩过一次这个坑。
   */
  _attemptTimeoutMs(type) {
    const configured = this.opts.retry?.attemptTimeoutMs
    if (configured !== undefined) return configured
    if (type && type.attemptTimeoutMs !== undefined) return type.attemptTimeoutMs
    return DEFAULT_ATTEMPT_TIMEOUT_MS
  }

  /**
   * @returns {Promise<string>} Agent_Result 字符串。永不 reject。
   */
  async run(handle, { prompt, inputs = [], signal } = {}) {
    // 罕见竞态：`spawn()` 里 `await registry.acquireSlot(...)` 让出过一次微任务，
    // `agent_cancel`/`close()` 可能正好在这个缺口里把 handle 转成了 cancelled——
    // 这里若继续往下走 `transition('running')`，会因终态无出边而抛错，违反
    // "run() 永不 throw"。已经是终态（此刻只可能是 cancelled）就直接按取消收尾。
    if (handle.isTerminal()) {
      await this._finalizeIsolation(handle)
      return this._finishCancelled(handle, 'aborted', handle._cancelReason)
    }

    const type = getAgentType(handle.type)
    const maxDepth = this.opts.maxDepth ?? 2
    const maxAttempts = this.opts.retry?.maxAttempts ?? type.maxAttempts ?? 3

    if (handle.depth > maxDepth) {
      handle.transition('queued'); handle.transition('running')
      handle.beginAttempt()
      handle.endAttempt({ failureKind: 'depth_exceeded', error: `depth ${handle.depth} exceeds maxDepth ${maxDepth}` })
      await this._finalizeIsolation(handle)
      return this._finishFailed(handle, 'depth_exceeded', `depth ${handle.depth} exceeds maxDepth ${maxDepth}`)
    }

    this.emit('agent.spawn', {
      agentId: handle.agentId, agentName: handle.name, parentAgentId: handle.parentAgentId,
      type: handle.type, description: handle.description, depth: handle.depth,
      nodeId: handle.nodeId, model: handle.model?.alias ?? null,
      isolation: handle.isolation ? handle.isolation.mode : null,
    })

    if (handle.state === 'pending') handle.transition('queued')
    handle.transition('running')
    this._emitState(handle, 'queued', 'running')

    let lastKind = 'tool_error'
    let lastError = 'unknown error'

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      handle.beginAttempt()
      try {
        const text = await this._runOnce(handle, { prompt, inputs, signal })
        handle.endAttempt({})
        // 收尾必须在渲染之前：结果字符串里要交代 worktree 是收掉了还是留着。
        // `_finalizeIsolation` 自己吞掉全部异常，因此放在 try 里也不会被误当成
        // 一次可重试的失败。
        await this._finalizeIsolation(handle)
        return this._finishSucceeded(handle, text)
      } catch (err) {
        const kind = classifyFailure(err)
        lastKind = kind
        lastError = String(err?.message ?? err)
        handle.endAttempt({ failureKind: kind, error: lastError })

        const retryable = RETRYABLE_KINDS.has(kind) && attempt < maxAttempts && !signal?.aborted
        if (!retryable) break

        const delayMs = this._backoffMs(attempt)
        this.emit('agent.retry', {
          agentId: handle.agentId, agentName: handle.name, parentAgentId: handle.parentAgentId,
          attempt, failureKind: kind, delayMs,
        })
        try {
          await sleep(delayMs, signal)
        } catch (abortErr) {
          // 退避期间被取消：按 aborted 收尾，而不是继续下一次尝试。
          lastKind = classifyFailure(abortErr)
          lastError = String(abortErr?.message ?? abortErr)
          break
        }
      }
    }

    await this._finalizeIsolation(handle)
    return this._finishFailed(handle, lastKind, lastError)
  }

  /**
   * worktree 收尾。**只在这里做**，因此成功 / 失败 / 取消三条终态路径拿到的
   * 待遇一样 —— 一个失败的子 agent 留下的半成品改动，比一个成功的更需要被主
   * agent 看见。
   *
   * 幂等（`send_message` 续跑会第二次走到终态收尾），且**永不抛** —— git 出问题
   * 最多是留下一个待人工清理的目录，不该把一次跑完的子任务翻成失败。
   */
  async _finalizeIsolation(handle) {
    const iso = handle.isolation
    if (!iso || iso.mode !== 'worktree' || handle._isolationFinalized) return
    handle._isolationFinalized = true
    try {
      const { removed, changedFiles, branchRemoved } = await finalizeWorktree({
        path: iso.path, branch: iso.branch, cwd: iso.repoRoot, exec: this.opts.isolation?.exec,
      })
      iso.removed = removed
      iso.branchRemoved = branchRemoved
      iso.changedFiles = changedFiles
      iso.dirty = !removed && changedFiles > 0
    } catch {
      // finalizeWorktree 按契约不抛；真抛了（主机注入了个坏 exec）就按最保守的
      // 事实记账：什么都没动过。
      iso.removed = false
    }
  }

  async _runOnce(handle, { prompt, inputs, signal }) {
    const options = this.buildChildOptions(handle, { prompt, inputs })
    // `createAgent` 默认是异步的（动态 import 打破引用环）；测试注入的同步工厂
    // 被 await 一视同仁。
    const child = await this.createAgent({
      ...options,
      memory: this._makeChildMemory(handle),
    })
    handle._child = child
    handle.metrics = { rounds: 0, llmCalls: 0, toolCalls: 0, usage: null, wallClockMs: 0 }
    // `nodeId` / `attempt` 必须在这里给全：`artifact_write` 读的就是它们。少给的
    // 后果是静默的 —— 每条产物记录都记成 `{ nodeId: null, attempt: 1 }`，图节点的
    // 归属丢了，而一个重试过的 agent 会为同一个 key 留下两条无法区分的记录（
    // `formatResult` 与 `artifact_list` 里那句 `attempt > 1` 的标注也就永远不触发）。
    // `handle.attempt` 由 `run()` 的 `beginAttempt()` 每次尝试前自增，因此这里取到
    // 的恒是**这一次**尝试的序号。
    child._toolContextExtra = {
      agentId: handle.agentId, agentName: handle.name,
      depth: handle.depth, cwd: handle.isolation?.path ?? null,
      nodeId: handle.nodeId ?? null, attempt: handle.attempt,
    }
    this._forwardTelemetry(handle, child)

    // 单次 attempt 的截止时间。融合后的 signal **只在这一次 `child.chat` 上使用，绝不
    // 写回**`signal`（也不去 abort `handle._abort`）：`run()` 收到的 `signal` 就是
    // `handle._abort.signal`（`runtime.js` 的 `spawn`），而它的重试闸门读的是
    // `!signal?.aborted`。写回去的话第一次超时就等于宣告"调用方取消了"，重试当场失效
    // —— 这个字段也就只剩"把挂死变成失败"，而没有"再试一次"。
    // 孙辈照样会被停掉：融合 signal 顺着 `child.chat` → `tool.execute(ctx.signal)` →
    // 孙 `spawn` 的转发链一路传下去。
    const deadline = attemptDeadline(signal, this._attemptTimeoutMs(getAgentType(handle.type)))
    let text
    try {
      text = await child.chat(options._contract, { signal: deadline.signal })
    } catch (err) {
      // 只在**错误路径**上看表。一次跑完的 attempt 手里是完整报告，与截止时刻擦肩也照收
      // —— 丢掉它去重跑是纯烧 token，还会把已经干完的活再干一遍。成功返回的结果是完整
      // 报告而不是被掐断的半截输出，没有理由把它换成超时结果。
      throw deadline.timedOut() ?? err
    } finally {
      // 表与上游监听器都必须摘干净：漏 `clearTimeout` 会让宿主进程在每个跑完的子 agent
      // 之后多挂最长 attemptTimeoutMs；漏 `removeEventListener` 会在重试路径上堆积监听器。
      deadline.clear()
    }
    if (child.lastStopReason === 'max_rounds') {
      const err = new Error('subagent exhausted its round budget')
      err.name = 'MaxRoundsError'
      err._failureKind = 'max_rounds'
      throw err
    }
    const metrics = child.getLastRunMetrics?.()
    if (metrics) {
      handle.metrics = {
        rounds: metrics.totalRounds ?? 0,
        llmCalls: metrics.totalLlmCalls ?? 0,
        toolCalls: metrics.totalToolCalls ?? 0,
        usage: metrics.usage ?? null,
        wallClockMs: metrics.wallClockMs ?? 0,
      }
    }
    return text
  }

  /**
   * 子 agent 的 memory：全新实例 + 镜像包装（不继承父上下文）。
   * 用 SlidingWindowMemory 而非默认的 SummarizingMemory —— 子 agent 的任务已经
   * 收窄，让它为了压缩再去打一轮 sidecar LLM 不划算。
   */
  _makeChildMemory(handle) {
    const inner = new SlidingWindowMemory(60)
    return wrapMemoryForMirror(inner, { sharedHistory: this.sharedHistory, agentId: handle.agentId })
  }

  _forwardTelemetry(handle, child) {
    if (typeof child.on !== 'function') return
    for (const eventType of ['llm.call', 'tool.call', 'round.start', 'round.end']) {
      child.on(eventType, (payload) => {
        // Capture progress before publishing the event, so a host querying
        // agent_status from its listener sees the same completed work.
        if (!handle.isTerminal() && handle._child === child && !payload.agentId) {
          if (eventType === 'round.start') handle.metrics.rounds = payload.round + 1
          if (eventType === 'llm.call' && payload.ok) handle.metrics.llmCalls += 1
          if (eventType === 'tool.call') {
            if (payload.ok) handle.metrics.toolCalls += 1
            handle.lastToolCallAt = Date.now()
          }
        }
        this.emit(eventType, {
          ...payload,
          agentId: handle.agentId,
          agentName: handle.name,
          parentAgentId: handle.parentAgentId,
        })
      })
    }
  }

  _emitState(handle, from, to) {
    this.emit('agent.state', {
      agentId: handle.agentId, agentName: handle.name, parentAgentId: handle.parentAgentId, from, to,
    })
  }

  _collectArtifacts(handle) {
    const records = this.artifacts?.list?.({ agentId: handle.agentId }) ?? []
    handle.artifactKeys = [...new Set(records.map(r => r.key))]
    return records
  }

  _finishSucceeded(handle, text) {
    // 子 agent 在被取消的同一时刻碰巧跑完并返回了结果：`handle.state` 早已被
    // `cancelHandle` 转成终态 `cancelled`，这里再 `transition('succeeded')` 只会
    // 抛出非法迁移错误（终态无出边）。取消发生在先就该按取消收尾，不管子 agent
    // 事后是不是"来得及"返回一个看似成功的文本——那份文本对已经放弃这个任务
    // 的主 agent 而言没有意义。
    if (handle.state === 'cancelled') return this._finishCancelled(handle, 'aborted', handle._cancelReason)
    const records = this._collectArtifacts(handle)
    handle.result = { status: 'succeeded', text }
    handle.transition('succeeded')
    this._emitState(handle, 'running', 'succeeded')
    this.registry.settle(handle)
    this.emit('agent.succeeded', {
      agentId: handle.agentId, agentName: handle.name, parentAgentId: handle.parentAgentId,
      rounds: handle.metrics.rounds, usage: handle.metrics.usage,
      wallClockMs: handle.metrics.wallClockMs, artifactKeys: handle.artifactKeys,
    })
    return this.formatResult(handle, { text, records })
  }

  _finishFailed(handle, failureKind, lastError) {
    // 同一个竞态的另一半：重试循环里捕获到的异常可能只是"取消导致的连锁反应"
    // （比如上面 `_finishSucceeded` 里那次非法迁移被这层 catch 兜住，重新分类成
    // 了看似无关的 `tool_error`）。只要 handle 已经被标记为 cancelled，就不再
    // 采信这里传入的 failureKind/lastError，一律按取消渲染——这正是这次要修的
    // 缺陷：cancelled 状态 + failed 结果自相矛盾。
    if (handle.state === 'cancelled') return this._finishCancelled(handle, 'aborted', handle._cancelReason ?? lastError)
    const records = this._collectArtifacts(handle)
    handle.result = { status: 'failed', failureKind, lastError }
    if (!handle.isTerminal()) handle.transition('failed')
    this._emitState(handle, 'running', 'failed')
    this.registry.settle(handle)
    this.emit('agent.failed', {
      agentId: handle.agentId, agentName: handle.name, parentAgentId: handle.parentAgentId,
      failureKind, attempts: handle.attempt, lastError,
    })
    return this.formatResult(handle, { records })
  }

  /**
   * 取消收尾。**不**在这里 transition 或 emit `agent.cancelled`——`cancelHandle`
   * 早在 abort 传导进来之前就已经做过这两件事了；这里只负责把 handle.result
   * 定成 `{ status: 'cancelled', ... }`（而不是 'failed'）、结算并发槽/保留窗口、
   * 渲染结果。三个调用点（`run()` 顶部的终态短路、`_finishSucceeded` 的竞态
   * 兜底、`_finishFailed` 的竞态兜底）进来时 `handle.state` 都已经是
   * `cancelled`，所以这里不需要再判断。
   */
  _finishCancelled(handle, failureKind = 'aborted', lastError = null) {
    const records = this._collectArtifacts(handle)
    handle.result = { status: 'cancelled', failureKind, lastError: lastError ?? handle._cancelReason ?? 'cancelled' }
    this.registry.settle(handle)
    return this.formatResult(handle, { records })
  }

  /**
   * 渲染 Agent_Result（§2）。头部机器可读，正文人可读 —— 主 agent 的后续决策
   * 完全依赖这个头部。
   */
  formatResult(handle, { text = null, records = null } = {}) {
    // 声明的接口是 `formatResult(handle)` —— 只给 handle 也必须能渲染出完整结果。
    // 正文回落到 `handle.result.text`（成功时 _finishSucceeded 已存进去），否则
    // Task 8 里为一个已完成的 handle 补渲染结果会静默丢掉报告正文。
    const body = text ?? handle.result?.text ?? ''
    const rows = records ?? this.artifacts?.list?.({ agentId: handle.agentId }) ?? []
    const artifactLine = rows.length > 0
      ? rows.map(r => `${r.key} (sha:${r.sha}${r.attempt > 1 ? `, attempt=${r.attempt}` : ''})`).join(' · ')
      : null

    if (handle.result?.status === 'succeeded') {
      const m = handle.metrics
      const usage = m.usage ?? {}
      const lines = [
        `[agent:${handle.name} succeeded] type=${handle.type} model=${handle.model?.alias ?? 'inherited'} `
        + `attempts=${handle.attempt} rounds=${m.rounds}`,
        `usage: in=${usage.input_tokens ?? 0} out=${usage.output_tokens ?? 0}  wall=${(m.wallClockMs / 1000).toFixed(1)}s`,
        body,
      ]
      if (artifactLine) lines.push(`--- artifacts (${rows.length}) ---`, artifactLine)
      lines.push(...worktreeLines(handle))
      return lines.join('\n')
    }

    // 取消是一等结果，不是失败的一种：不重试、不建议重试，头部与
    // succeeded/failed 同风格（机器可读），供主 agent 直接分支判断。
    if (handle.result?.status === 'cancelled' || (!handle.result && handle.state === 'cancelled')) {
      const failureKind = handle.result?.failureKind ?? 'aborted'
      const lastError = handle.result?.lastError ?? handle._cancelReason ?? 'cancelled'
      const lines = [
        `[agent:${handle.name} cancelled] failureKind=${failureKind} attempts=${handle.attempt}`,
        `reason: ${lastError}`,
      ]
      if (artifactLine) lines.push(`--- partial artifacts (${rows.length}) ---`, artifactLine)
      lines.push(...worktreeLines(handle))
      return lines.join('\n')
    }

    const { failureKind, lastError } = handle.result ?? {}
    const retried = handle.attempt > 1 ? ` (retried ${handle.attempt - 1}x)` : ''
    const lines = [
      `[agent:${handle.name} failed] failureKind=${failureKind} attempts=${handle.attempt}${retried}`,
      `lastError: ${lastError}`,
    ]
    if (artifactLine) lines.push(`--- partial artifacts (${rows.length}) ---`, artifactLine)
    lines.push(...worktreeLines(handle))
    lines.push('下一步由你决定：换 model 重发、缩小任务范围重发、或跳过该任务继续。')
    return lines.join('\n')
  }
}

/**
 * 结果里的 worktree 交代。**只在还有东西留在盘上时出现** —— 干净收掉的 worktree
 * 没有任何需要主 agent 决策的余留，多一行只是噪声。
 *
 * @param {import('./handle.js').AgentHandle} handle
 * @returns {string[]}
 */
function worktreeLines(handle) {
  const iso = handle.isolation
  if (!iso || iso.mode !== 'worktree') return []
  if (!iso.removed) {
    return ['--- worktree ---',
      `path=${iso.path} branch=${iso.branch} `
      + `changed=${iso.changedFiles} files (已保留，未自动清理)`]
  }
  // 目录收掉了但分支没删掉 = 分支上有未合并的提交，git 拒绝丢弃它们。
  if (iso.branchRemoved === false) {
    return ['--- worktree ---',
      `branch=${iso.branch} 保留（有未合并的提交），worktree 目录已移除。`]
  }
  return []
}

async function sleep(ms, signal) {
  if (ms <= 0) return
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    if (signal) {
      // `signal.reason` 优先：`cancelHandle` 把人类可读的取消理由挂在这里
      // （§ classifyFailure 仍然认得出来，因为那也是一个 name=AbortError 的
      // Error）。裸 `AbortController.abort()`（没人传 reason）时 `signal.reason`
      // 是运行时自动生成的标准 DOMException，也照样有 name=AbortError，兜底的
      // `abortError()` 只在 `signal.reason` 意外为空时才用得上。
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? abortError()) }, { once: true })
    }
  })
}

function abortError() {
  const err = new Error('subagent retry aborted')
  err.name = 'AbortError'
  return err
}
