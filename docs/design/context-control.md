# 上下文控制设计（窗口 / 压缩时机 / 关闭压缩 / 输出预留）

> 状态：已实现（分支 `feat/context-control`）。
> 相关：[`context-manager.md`](../../design/context-manager.md) · [`improvements.md`](../../../improvements.md) 的 M-15 / F-E4

## 1. 目标

给 `lll-web-agent` 增加消费者侧的“上下文控制”能力，四项：

1. **窗口大小可设置，且有默认**。可以全局设置、按 `provider+model` 设置、运行时注入别名与自部署模型。
2. **压缩时机可控**。按窗口百分比（`thresholdRatio`）或绝对 token 数（`thresholdTokens`）指定，互斥。
3. **可以关闭压缩**。关闭后退化为裁剪，请求仍能发出。
4. **输出预留**。窗口里预留一部分给模型输出；使用方显式配置时同时作为请求体字段发给供应商。

分层思路：窗口由模型声明，压缩阈值与保留尾巴按窗口比例换算，输出预留从窗口里扣除。按本 SDK 的现有结构落地：
本仓库没有“事件日志 + surface”那套模型，压缩仍走 `SummarizingMemory` 的 sidecar 摘要，裁剪仍走 `ContextManager`。

## 2. 现状与要改的点

| 现状 | 位置 | 本设计 |
|---|---|---|
| 没有窗口概念；只有 `tokenBudget.totalTokens`，不传就完全裁剪 | `context-manager.js` | 新增 `context` 配置与模型注册表，窗口成为一等概念 |
| 压缩按**消息条数**触发（默认 20 条），与 token 无关 | `memory.js` `SummaryPolicy` | 新增 token 阈值触发，条数阈值保留为兼容配置 |
| 请求体从不发 `max_tokens` | `agent.js` / `llm-client.js` | 显式配置 `maxOutputTokens` 时才发 |
| 裁剪按 `totalTokens` 的比例切分 | `context-manager.js` | 裁剪目标改为 `messageBudget = window - reserve` |
| 摘要失败后静默滑窗（`console.warn`） | `memory.js:243-252` | 保持失败不中断，但失败必须让本轮走裁剪路径 |

## 3. 公开 API

### 3.1 `Agent` 构造参数

```js
new Agent({
  model: 'gpt-4o',
  context: {
    contextWindow: 128000,            // 可选；缺省 → 注册表 → 全局默认
    maxOutputTokens: 8192,            // 可选；扣预算 + 写入请求体
    outputTokenField: 'max_tokens',   // 可选；默认 'max_tokens'，推理模型可切 'max_completion_tokens'
    compaction: {                     // 省略 = 默认开启摘要
      thresholdRatio: 0.8,            // 与 thresholdTokens 互斥
      retainRatio: 0.16,              // 与 retainTokens 互斥
      summarizationModel: 'gpt-4o-mini',
      maxRetries: 1,
    },
  },
  tokenBudget: { totalTokens: 120000 }, // 仍可用：细分比例
})
```

- 只有一种关闭写法：`compaction: false`。关闭摘要后一律退化为裁剪；不提供第二个开关字段。
- 省略 `context` 时全部走默认：窗口来自注册表（缺失则全局默认 128000），阈值 0.8，保留尾巴 0.16，摘要开启。
- `tokenBudget` 与 `context` 同时存在时，`tokenBudget` 的比例划分生效，`totalTokens` 缺省时取 `messageBudget`。

### 3.2 模型注册表（新文件 `src/model-registry.js`）

```js
registerModel('my-alias', { contextWindow: 1_000_000, maxOutputTokens: 64_000 })
registerModel('local-llama', { contextWindow: 32_768 }, { provider: 'openai' })
registerModels({ 'gpt-4o': 128_000, 'claude-sonnet-5-5': 1_000_000 }) // 批量
getModelInfo(provider, model)   // 精确 provider+model → 仅 model → 全局默认
setDefaultContextWindow(131_072) // 全局回退，默认 128_000
```

- 内置表只收稳定的主流模型；同名的用户注入覆盖内置。
- 匹配顺序：`provider+model` 精确 → 仅 `model` → `defaultContextWindow`；最后一次 warn 按模型去重。
- 注册表是进程级单例，运行时可改；已创建的 Agent 在下一次组装时读取（不缓存），因此别名注入不需要重建 Agent。
- 内置表值是**声明**，不是硬事实：使用方可以覆盖。查询不到时不要猜模型族。

### 3.3 预算推导与校验

```
messageBudget   = contextWindow − maxOutputTokens
                  （maxOutputTokens 缺省 = min(8192, floor(contextWindow * 0.10))）
thresholdTokens = min(floor(contextWindow × thresholdRatio), messageBudget)
                  （或直接使用显式 thresholdTokens）
retainTokens    = floor(messageBudget × retainRatio)
                  （或直接使用显式 retainTokens）
```

构造时校验，违反抛 `RangeError`（不降级、不静默修正，与 `artifacts.policy` 一致）：

- `thresholdRatio` 与 `thresholdTokens` 互斥；`retainRatio` 与 `retainTokens` 互斥。
- `0 < thresholdRatio ≤ 1`；`0 < retainRatio ≤ 1`；两者均须为有限数。
- `thresholdTokens ≥ 1`、`retainTokens ≥ 0`、`contextWindow ≥ 1`、`maxOutputTokens ≥ 0`，均为整数。
- `messageBudget > 0`。
- `retainTokens < thresholdTokens`。
- `maxOutputTokens ≤ contextWindow`。

## 4. 运行时行为

### 4.1 压力判定位置

每轮构造请求体**之前**（`agent.js` ReAct 循环内、`_runPipeline` / `_buildSimpleBody` 之上）执行一次：

```
pressure = system（含摘要）+ knowledge + history + tools
          （本轮用户消息进入管线前已写入 memory，算在 history 里，不再单独计入）
if (!compactionOff && pressure >= thresholdTokens) → 尝试摘要压缩
```

- 第 2 轮起的判定在 `_buildSimpleBody` 内完成（同步与流式循环共用），估算的是真正要发出的消息。
- 摘要复用现有 `SummarizingMemory.summarizer` 路径（sidecar LLM），不新增第二条调用链。
- 摘要结果必须使 `pressure` 严格下降；否则视为失败（不写入摘要，不做替换）。

### 4.2 压缩失败与关闭压缩

两种情况都进入同一条**裁剪**路径，不中断本轮：

1. `compaction: false`。
2. 摘要失败（超时、空结果、结果不比被替换内容小、sidecar 报错）。

裁剪仍由 `ContextManager` 执行，顺序 TOOLS → HISTORY → KNOWLEDGE，遵守：

- 至少保留最近一条消息（不变量 9）。
- 不拆 `tool_calls` / `tool` 配对（`sliceWithoutOrphanTools`）。
- 裁剪目标是 `messageBudget`（不是 `totalTokens`），使输出预留真正留下。

### 4.3 请求体

- 仅当显式配置 `context.maxOutputTokens` 时，才在请求体写入 `outputTokenField`（默认 `max_tokens`）。
- 未配置时不发该字段，供应商用自己的默认值。
- `outputTokenField` 只允许 `'max_tokens' | 'max_completion_tokens'`，其他值构造时抛错。

### 4.3a 实现补充（整分支 review 后）

- **压力 = 估算 + 锚差额**：有 usage 锚时加上 `max(0, anchor.totalTokens − anchor.estimatedAtAnchor)`，
  补上 CJK 等场景下 `chars/4` 的系统性低估。锚只取主对话调用（`gen_ai.operation.name === 'agent.chat'`），
  摘要 / 意图识别等 sidecar 调用不覆盖锚。
- **退避**：摘要失败、空摘要、或压缩后压力仍不低于阈值，记一次无效尝试；同一 run 内超过 `maxRetries + 1` 次
  不再调用摘要模型。新 run 与 `reset()` 清零。
- **空摘要视为失败**，不写入。**收缩守卫**比较的是「新摘要」对「旧摘要 + 本批消息」。
- **按条数触发已移除**：默认 `SummarizingMemory` 的 `threshold` 为 `Infinity`，压缩时机只由 token 阈值决定。
  显式传 `memoryOpts.threshold`（或 `new SummarizingMemory({ threshold })`）仍启用条数触发，作为兼容。
- **保留最近 N 条**：`keepRecent`（默认 5，`memoryOpts.keepRecent` 可配）仍然生效 —— token 压缩的尾巴同时满足
  「至少 `retainTokens`」与「至少 `keepRecent` 条」。
- **`compaction: false`** 时默认 `SummarizingMemory` 不带 summarizer，不会发生任何摘要。
- **注册表不缓存**：每个 run 开始时重读窗口配置；注册表条目的 `maxOutputTokens` 作为默认预留（不发请求字段，
  显式 `context.contextWindow` 时不采用）。
- **plan_and_execute**：执行前做同样的压力判定，交给策略的历史按 `messageBudget` 裁剪。
- **子 Agent**：只继承父级**显式**的 `tokenBudget`；同模型继承整份 `context`，换模型只继承与窗口无关的压缩字段
  （`summarizationModel` / `maxRetries` / 比例），绝对 token 数不下传。

### 4.4 与既有机制的关系

- `plan_and_execute` 下压缩照常工作；它不依赖 ReAct 轮边界（与 `AGENTS.md` 不变量 3 的 keep-alive / 注入机制无关）。
- `reset()` 同时清除本轮的压力状态（不缓存上一会话的估算）。
- 意图识别造成的工具集抖动会让下一次估算变化，这是正确行为，不做平滑。

## 5. 非目标

- 不改 `chars/4` 估算启发式本身（F-E4 另议）。
- 不做“压缩前先修剪已入历史的工具结果”，本次范围外。
- 不改 `SummarizingMemory` 的并发缺陷（M-1 / M-2 / M-6），只保证新触发路径不与它们叠加出新问题。
- 不引入 serving 侧的 tokenizer 依赖（零新增运行时依赖）。
- 不发 `max_tokens` 的默认值；避免给用户静默截断回复。

## 6. 测试

### 6.1 单元测试

- `src/model-registry.test.js`
  - 匹配顺序：`provider+model` → 仅 model → 全局默认。
  - 用户注入覆盖内置同名项。
  - `provider` 限定的条目不会被另一 provider 命中。
  - 非法值（0、负数、非整数、非数）抛错。
- `src/context-window.test.js`
  - 预算推导：ratio / 绝对值两条路径；默认 `maxOutputTokens` 的两种取值。
  - 互斥与越界校验逐条覆盖，断言 `RangeError`。
  - `retainTokens < thresholdTokens` 的边界。
- `src/context-manager.test.js`（扩展）
  - 裁剪目标使用 `messageBudget` 而非 `totalTokens`。
  - 关闭压缩时仍保留最近一条消息、不拆 tool 配对。
- `src/memory.test.js` / `agent.test.js`（扩展）
  - token 阈值触发摘要；条数阈值仍可作为兼容触发。
  - 摘要失败回退到裁剪，且本轮请求正常发出。
  - `maxOutputTokens` 是否写入请求体（两条断言）。

### 6.2 集成（Definition of Done，必须真实执行）

- `examples/context-window.js`：混合用例。至少覆盖（a）默认窗口 + 百分比阈值触发摘要，（b）绝对阈值触发，（c）`compaction: false` 只裁剪不摘要，（d）`maxOutputTokens` 出现在请求体中，（e）与 memory、工具调用、意图识别或子 Agent 同场，证明旧功能未回归。
- `demo/`：Node 侧 `demo/server.js` 与浏览器侧页面接入，实际启动、实际对话；浏览器路径改动先 `npm run build`。
- 真实供应商（`OPENAI_API_KEY` / `DEEPSEEK_API_KEY` 或 `LLM_URL`）。**没有 key 就如实报告未覆盖，不构造 stub。**
- 新增不变量候选：写入 `AGENTS.md` 前先在本 spec 列出，实现完成时补——「显式配置才发 `max_tokens`」「裁剪目标是 `messageBudget`」「摘要必须使压力严格下降」。

## 7. 风险

| 风险 | 缓解 |
|---|---|
| 默认开启改变老用户行为（摘要时机、请求体多字段） | 默认窗口偏保守（128k）；`maxOutputTokens` 默认**不**发；`memoryOpts.threshold` 与自定义 `memory` 仍然优先 |
| 内置窗口表过期 | 注册表可覆盖；查不到落保守默认；文档标注“声明值” |
| 估算误差导致过早/过晚压缩 | 沿用 usage 锚；阈值偏保守（0.8）；`context.assembled` 暴露 `tokenConfidence` |
| 摘要调用本身可能超限 | 摘要输入走裁剪后的历史；失败回退裁剪，不中断 |

## 8. 分期

1. 模型注册表 + 预算推导 + 校验（纯函数，先测）。
2. `Agent` 接线：压力判定、请求体字段、裁剪目标切换。
3. 摘要触发从“条数”扩展到“token 阈值”，保留兼容。
4. `examples/` 与 `demo/` 集成，跑满 DoD。
