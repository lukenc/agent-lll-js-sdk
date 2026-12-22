# Anthropic Messages 协议适配机制

> 父文档：[设计说明索引](README.md) · 回到 [AGENTS.md](../../AGENTS.md)
>
> 实现入口：[`src/protocols/`](../../src/protocols/) ·
> 协议中立模型 I/O：[`src/model-io/`](../../src/model-io/) ·
> 已接受规格：[`requirements.md`](../../.kiro/specs/anthropic-messages-protocol/requirements.md) / [`design.md`](../../.kiro/specs/anthropic-messages-protocol/design.md)

本文记录已经落到代码和测试里的稳定机制。带有“**规范性不变量**”标记的条目是维护时必须守住的行为；“**设计理由（非规范）**”解释取舍，不替代代码测试，也不扩大公开 API。

---

## 1. 范围与分层

本实现把“端点选择”和“线协议选择”拆开：

- `provider` / `url` 只解析 HTTP 端点；
- `protocol` 决定认证 header、请求 JSON、响应 JSON、SSE 事件、错误清洗和 telemetry 身份；
- Agent、Plan-and-Execute、sidecar、subagent 与 MCP sampling 只处理协议中立的 `ModelRequest`、`ModelTurnResult` 和 `ModelStreamEvent`；
- Anthropic wire 形状只存在于 `src/protocols/anthropic/`；
- 当前静态 registry 登记 `'openai-chat-completions'`、`'anthropic-messages'` 与 `'openai-responses'`；Responses 的独立机制见 [openai-responses-protocol.md](openai-responses-protocol.md)。

```mermaid
flowchart LR
  Runtime[Agent / Plan / Sidecar / Subagent / MCP]
  Request[ModelRequest]
  Client[invokeModel / iterateModel]
  Registry[内置静态 protocol registry]
  OpenAI[OpenAI Chat adapter]
  Anthropic[Anthropic Messages adapter]
  Wire[(HTTP / SSE)]
  Result[ModelTurnResult / ModelStreamEvent]
  Memory[Canonical_Message + ProviderState]

  Runtime --> Request --> Client --> Registry
  Registry --> OpenAI --> Wire
  Registry --> Anthropic --> Wire
  Wire --> OpenAI --> Result --> Runtime
  Wire --> Anthropic --> Result
  Result --> Memory
```

### 1.1 规范性不变量

1. 缺省协议恒为 `'openai-chat-completions'`；provider、model、URL、redirect 和响应内容都不得改变协议。
2. registry 是模块私有静态表，不导出宿主注册或替换 adapter 的入口。
3. `ModelRequest` 不含 URL、API key 或供应商 wire 字段；endpoint、`ProtocolTarget`、request 三者分开传递。
4. runtime 控制流不得解析 `choices`、Anthropic content block、供应商 SSE 名称或未来 Responses `output`。
5. adapter 独占 wire 编解码、HTTP 错误解析、legacy 投影、visible-reasoning 和 retention/replay hooks。
6. capability preflight 只读取 adapter 声明和 `ModelRequest` 语义，不根据供应商理论能力或模型名猜测。
7. OpenAI 无 `ProviderState` 路径保持无状态快速路径，不为协议抽象增加 memory 字段。

### 1.2 设计理由（非规范）

`Canonical_Response = choices[0].message` 适合作为既有低层 API 的兼容形状，不适合作为内部执行边界。Anthropic thinking block、未知 content block，以及未来可能出现的 typed output item 都无法无损压成一个 OpenAI assistant message。先把内部边界改为协议中立对象，后续 adapter 才不需要修改每条 runtime 循环。

---

## 2. 模块职责

| 模块 | 稳定职责 |
|---|---|
| [`src/model-io/model-request.js`](../../src/model-io/model-request.js) | Canonical history → ordered instructions / message / local tool call / local tool result / provider replay；构造 credential-free `ModelRequest` |
| [`src/model-io/model-result.js`](../../src/model-io/model-result.js) | normalized output item、local tool call、termination、usage 与 `ModelTurnResult` |
| [`src/model-io/stream-events.js`](../../src/model-io/stream-events.js) | `item.start` / `item.delta` / `item.done` / `usage` / 唯一 `result`；legacy 流投影 |
| [`src/model-io/provider-state.js`](../../src/model-io/provider-state.js) | opaque `ProviderState` 的复制、路由与 adapter hook 调度；共同层不打开 payload |
| [`src/model-io/attach-turn.js`](../../src/model-io/attach-turn.js) | 将 normalized turn 落成 Canonical assistant memory entry，再防御性附加 state |
| [`src/protocols/index.js`](../../src/protocols/index.js) | 协议常量、封闭 registry、adapter resolver |
| [`src/protocols/target.js`](../../src/protocols/target.js) | 创建和派生冻结的 `ProtocolTarget` |
| [`src/protocols/capabilities.js`](../../src/protocols/capabilities.js) | 冻结 capability 声明；从 request 提取需求并做 preflight |
| [`src/protocols/adapter.js`](../../src/protocols/adapter.js) | adapter hook 形状；OpenAI no-op retention |
| [`src/protocols/stable-json.js`](../../src/protocols/stable-json.js) | JSON 语义下的稳定序列化与跨运行时 SHA-256 |
| [`src/protocols/anthropic/config.js`](../../src/protocols/anthropic/config.js) | Anthropic version / beta / thinking 规范化和 header |
| [`src/protocols/anthropic/request.js`](../../src/protocols/anthropic/request.js) | `ModelRequest` → Messages POST envelope；图片、工具结果、replay 与 prefix digest |
| [`src/protocols/anthropic/response.js`](../../src/protocols/anthropic/response.js) | Messages JSON → normalized result；usage、termination、ProviderState 和 compatibility view |
| [`src/protocols/anthropic/stream.js`](../../src/protocols/anthropic/stream.js) | named SSE 解析、严格生命周期 accumulator 和 semantic events |
| [`src/protocols/anthropic/errors.js`](../../src/protocols/anthropic/errors.js) | 非 2xx / stream error 的白名单 header、清洗和兼容 `LlmApiError` |
| [`src/llm-client.js`](../../src/llm-client.js) | fetch、重试、AbortSignal、SSE framing、telemetry；不解释供应商 payload |

---

## 3. `ProtocolTarget`、配置和 capability

### 3.1 目标形状

```js
{
  protocol: 'openai-chat-completions' | 'anthropic-messages',
  protocolOptions: Readonly<Record<string, unknown>>,
}
```

**规范性不变量：**

- target 在构造边界做防御性深拷贝并冻结；
- target 及其嵌套 options 禁止出现 `url`、`apiKey`、`api_key` 或 `model`；
- `protocolOptions` 必须是普通对象，只能包含可复制的 plain data，不能有循环引用或非有限数；
- 无效 protocol 在任何 HTTP 之前同步抛 `TypeError`，错误列出当前三个公开值；
- Anthropic convenience option 与同名 generic option 可以同时提供，但规范化后必须相等，否则构造失败。

### 3.2 Anthropic options

当前 Anthropic codec 解释以下值：

| 配置 | 规范化结果 |
|---|---|
| `protocolOptions.version` / `anthropicVersion` | trim 后非空字符串；缺省 `2026-10-21` |
| `protocolOptions.beta` / `anthropicBeta` | 非空字符串或数组；逐项 trim、按首次出现顺序去重；header 以逗号连接 |
| `protocolOptions.thinking` / `anthropicThinking` | `{type:'adaptive', display?}`、`{type:'enabled', budget_tokens, display?}`、`{type:'between_tools'}`、`{type:'disabled'}` |

`enabled.budget_tokens` 必须是安全整数，且 `1024 <= budget_tokens < effective max_tokens`。SDK 只校验字段形状，不维护 model → thinking 能力表；模型是否接受某个 type 由 Anthropic API 回答。

Anthropic target 中未知的 plain-data option 会被防御性保存，但当前 request codec 只消费 `version`、`beta`、`thinking`。这不等于未声明的 wire 能力已经可用。

### 3.3 main、sidecar、subagent、MCP 的派生

- main target 由 `Agent` 构造期创建，后续响应不能切换它。
- `simpleProtocol` 缺省继承 main protocol。
- Anthropic sidecar 默认只继承 `version` 和 `beta`；main thinking 与 `reasoningEffort` 不进入 intent、summarizer 或 skill filter。`simpleAnthropicThinking` 可显式给 sidecar 独立配置。
- subagent alias 未改变 model、URL、API key 且没有 override 时，继承父 target；改变任一调用目标字段而未声明 protocol 时，回到公开默认 OpenAI protocol，不从新 URL 猜测。
- MCP sampling 借用 Agent 模型时携带 main target；MCP 层只做 MCP ↔ canonical/runtime 语义转换。

### 3.4 当前 capability 声明

两个内置 adapter 都声明：

- `historyModes: ['full-history']`；
- `continuationIds: false`；
- local function tools 可用，server tools 不可用；
- input 与 tool result 支持 text/image；
- semantic stream 支持 item lifecycle、text、reasoning 和 local-tool arguments delta。

差异是 OpenAI Chat 的 opaque replay 为 `none`、无 retention hook；Anthropic 为 `turn-bound`、有 retention hook。

**规范性不变量：** continuation、server tool、未声明 modality、过强 replay mode 或未声明 stream 语义必须在 fetch 前失败。

---

## 4. 协议中立数据流

### 4.1 请求构造

`buildOrderedModelInput()` 保持 Canonical history 的顺序：

- 前导 `system` / `developer` envelope → conversation instructions；
- 中途 `system` → 原位置的 message entry；
- user/assistant → message entry；
- assistant `tool_calls` → ordered local tool call entries；
- tool role → local tool result entry；
- assistant 有 `provider_state` 时，该 state 是权威来源，整轮变成一个 provider replay entry，不再从兼容 text/tool 字段猜原始 block。

若同时存在 `provider_content`，构造器只让 owning adapter 校验它是否与 `provider_state` 一致。共同层不读取其中的 block 或 digest。

### 4.2 结果和执行决策

`ModelTurnResult` 向 runtime 提供：ordered normalized items、`text`、`toolCalls`、termination、usage、model/request ids 和可选 ProviderState。

**规范性不变量：**

- 只有 `termination.kind === 'local_tool_calls'` 且 `NormalizedToolCall.executable === true` 的本地函数调用可以执行宿主 `Tool_Def`；
- 非对象参数、截断 JSON、opaque item、未知供应商 item 和 server-tool-like item 都不能进入本地执行；
- 无效 local call 仍写入配对的错误 Tool_Result，让下一轮可以纠正；
- memory 落盘统一走 `attachModelTurn()`，runtime 不从 legacy `choices` 反解析结果。

### 4.3 流事件

内部事件只有：

```text
item.start → item.delta* → item.done
usage*
result（成功流恰好一个，且为终态）
```

Agent 只把 text/reasoning/tool arguments 投影到现有公共事件；opaque delta 和 lifecycle-only event 不泄漏到公共流。`iterateModel()` 吸收 adapter 的终态 result，完成 telemetry 后向 runtime 发出唯一 result。

---

## 5. Anthropic request codec

### 5.1 HTTP envelope

Anthropic 请求使用：

```text
POST <configured endpoint>
Content-Type: application/json
x-api-key: <apiKey>
anthropic-version: <normalized version>
anthropic-beta: <comma-joined betas>   # 仅配置时
anthropic-dangerous-direct-browser-access: true  # 仅实际带 Origin 的浏览器请求
```

Node runtime 明确省略 direct-browser header。codec 不发送 `Authorization: Bearer`。

请求体的稳定规则：

- `model` 来自 `ModelRequest.model`；
- `max_tokens` 总是正安全整数：显式 `generation.maxOutputTokens` 优先，否则 4096；
- 前导 conversation instructions 和前导 system message 进入顶层 `system` blocks；
- `2026-10-21` 下，中途 system message 保留在 `messages` 原位置；
- 相邻相同 role 合并 block，不重排内容；
- local tool 映射为 `{name, description, input_schema}`；
- local tool call 映射为 `tool_use`；连续 tool results 聚合在后续同一个 user turn，位于随后 user 文本之前；
- `reasoningEffort` 唯一 wire 位置是 `output_config.effort`；
- thinking 只在 target 中配置时发送；
- `temperature`、`top_p`、`top_k`、`reasoning_effort`、`stream_options`、OpenAI function 包装和顶层 `effort` 不进入 Anthropic body；
- stream 调用增加 `stream: true`；同步调用省略该字段。

### 5.2 图片

- data URL → `{type:'image', source:{type:'base64', media_type, data}}`；
- HTTP(S) URL → `{type:'image', source:{type:'url', url}}`；
- OpenAI `detail` 不发送；
- tool image 保留在匹配的 `tool_result.content`，不走 OpenAI 的 tool-image 拆分投影；
- assistant/system 图片在 HTTP 前按现有 `UnsupportedContentError` 语义拒绝。

图片入口校验、token 计价和量子卸载仍遵守 [multimodal.md](multimodal.md)。Anthropic request codec 只消费协议中立 image content，不再调用 OpenAI 专用 `toWireMessages()`。

### 5.3 只读转换

成功和失败的 request adaptation 都不得修改调用方的 messages、entries、tools、schema、options 或 ProviderState。wire body 中会发生变化的分支均为副本。

---

## 6. Response codec、termination 与 usage

非流式 response codec 按原顺序处理 `content`：

- 所有 text block 顺序拼接为 `result.text`；
- 合法 `tool_use.input` 必须已经是 JSON object，才生成 executable local call；字符串即使能再次 parse，也仍是不可执行参数；
- thinking、redacted thinking 和未知 block 在非流式 normalized items 中保持为 opaque reference，并完整保存在 ProviderState；streaming thinking block 的生命周期可以产生 reasoning item/delta；
- unknown block/字段不影响已知文本、工具和 usage 的投影。

termination 映射：

| Anthropic `stop_reason` | normalized kind | legacy `finish_reason` |
|---|---|---|
| `end_turn`, `stop_sequence` | `stop` | `stop` |
| `max_tokens`, `model_context_window_exceeded` | `length` | `length` |
| `tool_use` | `local_tool_calls` | `tool_calls` |
| `pause_turn` | `paused` | `null` |
| `refusal` | `refusal` | `null` |
| 未知值 | `unknown`，保留 provider reason | `null` |

Anthropic usage 的归一化规则：

```text
input_tokens = input_tokens
             + cache_creation_input_tokens
             + cache_read_input_tokens
output_tokens    = raw output_tokens
cached_tokens    = raw cache_read_input_tokens
reasoning_tokens = raw output_tokens_details.thinking_tokens
```

某一可选字段不是有限非负数时按缺失处理；没有任何有效输入字段时 normalized input 为 `null`。raw usage 仍保存在 provider metadata。token anchor 只加 normalized input + output，不再次加 cached tokens。

request id 从安全的 `request-id` response header 提取，进入 result/provider metadata/error/telemetry；不合规标识在共同 telemetry 边界再次过滤。

---

## 7. ProviderState、thinking replay 与 prefix digest

### 7.1 单一真源

每个 Anthropic turn 的权威 replay 状态是：

```js
{
  protocol: 'anthropic-messages',
  mode: 'full-history',
  replay: {
    kind: 'anthropic-content-blocks',
    payload: {
      blocks: [/* 原始、保序的完整 content blocks */],
      integrity: { prefixDigest },
    },
  },
}
```

共同层只允许读取 `protocol` / `mode` 以选择 adapter。`replay` 和预留的 `continuation` payload 只做 structured clone、持久化和路由。

Canonical memory 上的 `provider_content = {protocol, blocks, prefix_digest}` 是 Anthropic adapter 从 state 派生的兼容视图，不是第二个可修改的状态源；两者不一致时在 HTTP 前失败。

### 7.2 thinking 可见性

- `thinking`、空 thinking、signature、`redacted_thinking.data`、未知字段和 block 位置都原样保存及重放；
- `reasoningText(message)` 通过 adapter 的 `visibleReasoning` hook 只拼接 thinking 文本；
- signature 和 redacted data 永不进入可见 reasoning、公共流、错误或 telemetry；
- 只有 redacted/omitted state 时，可见 reasoning 为 `undefined` 或空文本，state 仍保留。

### 7.3 digest 覆盖与验证

`stableJsonStringify()` 对对象键排序、数组保序，并维持 JSON.stringify 的值语义。digest 使用实际投影后的：

```text
system + tools + replay turn 之前的 messages
```

它不包含凭据、model、generation controls、thinking config、stream flag 或 response metadata。

新 response 把当前完整请求前缀的 SHA-256 记录进 state。重放含 preserved thinking 的 turn 前，adapter 根据本次实际 wire system/tools/earlier messages 重算 digest；缺失、畸形或不相等统一抛 `anthropic_thinking_prefix_mismatch`，且零 HTTP。

**规范性不变量：** digest 约束只对含 `thinking` 或 `redacted_thinking` 的 replay 生效。纯 text/tool replay 可以在安全的历史图片投影后继续发送，不会因旧 digest 被无条件钉死。

### 7.4 设计理由（非规范）

只保存 signature 不能证明它绑定的 system、tools 和先前消息仍是原前缀。把实际 wire 投影纳入 digest，可以在本地识别摘要、动态工具、MCP instructions、skill note、图片卸载或宿主改写历史造成的前缀漂移，而不需要共同层理解 Anthropic block。

---

## 8. Retention 与上下文控制

Anthropic retention hook 只为含 preserved thinking 的 state 返回 binding：

```js
{
  start: assistantTurnIndex,
  end: indexAfterFollowingToolResults,
  atomic: true,
  requiresPrefix: true,
}
```

共同 memory policy 只处理这个范围描述：

1. 先应用既有 assistant(tool_calls) / tool pairing cut correction；
2. 再检查 provider bindings；
3. 候选 cut 要么保留完整 prefix，要么越过整个 bound assistant/tool group；
4. 优先向前推进 cut 以继续减小历史；只有仍满足预算/最小消息约束时才向后扩展保留；
5. 没有合法 cut 时抛 `provider_retention_conflict`，不得发送损坏请求。

接入面包括：

- `ContextManager.trimHistory()`；
- `TokenBudgetPolicy` 与 `SlidingWindowPolicy`；
- `SummaryPolicy` / `SummarizingMemory` 的候选摘要边界与失败回退；
- `projectHistoryImages()` 对历史图片的文本替换与量子卸载。

图片投影在改写前调用 `assertProviderRetentionRewriteAllowed()`。如果改写会触碰 bound prefix 或 atomic range，就失败而不是静默换占位。没有 ProviderState 或 binding 时保持既有 OpenAI/no-state 快速路径和裁剪结果。

ContextManager 的既有规则仍成立：至少保留最近一条、tool pair 不拆、摘要必须严格缩小、失败退化为裁剪、usage anchor 只算 input + output。详见 [context-manager.md](context-manager.md)、[context-control.md](context-control.md) 和 [multimodal.md](multimodal.md)。

---

## 9. Streaming codec

### 9.1 SSE framing

transport 只拆 SSE frame：支持 LF/CRLF、UTF-8 任意 chunk、多个 `data:` 行、注释和末尾 residual buffer。event/data 的 JSON 和 Anthropic 事件名一致性由 adapter 校验。

### 9.2 严格生命周期

```text
message_start
  → (content_block_start → content_block_delta* → content_block_stop)*
  → message_delta（可多次，usage 为累计快照）
  → message_stop
```

- 每个 block index 必须连续，且同一时刻只能有一个 open block；
- `text_delta` 立即生成 text item delta；
- 非空 `thinking_delta` 立即生成 reasoning delta；空 delta 只保留 block 存在；
- `signature_delta` 只更新 replay block；
- `redacted_thinking` 整块保存，不产生可见 data；
- `input_json_delta` 追加 partial JSON，在 block stop 时解析一次；非 object 或非法 JSON 生成不可执行 call；
- `message_delta.usage` 由后来的累计字段覆盖先前字段，不做相加；
- ping 与未知 named event 忽略；未知 block delta 只生成 opaque internal delta；
- 只有 `message_stop` 生成成功 result；EOF 前没有 stop 抛 `LlmStreamIncompleteError`；
- HTTP 200 后的 `event:error` 变成清洗后的 `LlmApiError`，不伪造 result/done。

**规范性不变量：** 一个成功流恰好一个内部 result；已经交付给消费者的 semantic event 之后发生错误时不得自动重放。

---

## 10. Runtime 调用链边界

| 调用方 | 稳定边界 |
|---|---|
| Agent sync ReAct | `_createMainModelRequest()` → `invokeModel()`；根据 normalized termination/calls 执行工具；`attachModelTurn()` 落盘 |
| Agent stream ReAct | `iterateModel()`；只消费 semantic events 和唯一 result；现有 `delta/reasoning/tool_call/tool_start/tool_end/done` 契约不变 |
| Plan-and-Execute | planner、step、replan、synthesis 共用 `_callLlm()` 和同一 target；Plan 不读 provider blocks |
| intent / summarizer / skill filter | 使用 simple target，只发送 `contentText` 文本投影，只读取 normalized `result.text` |
| subagent | alias 解析 endpoint/model/key/vision/reasoning/target；runner 通过普通 `new Agent()` 重建冻结 target，不解释 adapter options |
| MCP sampling | MCP ↔ canonical/runtime 转换后调用 `invokeModel()`；MCP `tool_use` 是 MCP 输入语义，不是 Anthropic response 解析 |

工具循环的既有横切顺序不变：`beforeToolCall → execute → afterToolCall → spill → memory`。Anthropic adapter 不改变 spill、hook、telemetry 或 tool-pair 机制；Plan 路径仍不获得 ReAct-only 的 spill/skill listing/pending injection/keep-alive 行为。

依赖边界由 [`src/extension-seam.test.js`](../../src/extension-seam.test.js) 静态检查：runtime 控制流出现供应商 response 字段、Anthropic event/header、replay payload、Responses output 或直接 adapter import 都会失败。

### 10.1 当前低层兼容边界

`invokeModel()` / `iterateModel()` 已支持两个内置协议，Agent 及上述 runtime 都走这条内部边界。当前代码中的公共 legacy body facade `syncChat()` / `streamChat()` / `streamChatIter()` 仍由 `_assertLegacyProtocol()` 限制为 OpenAI Chat；虽然 Anthropic adapter 已实现 terminal legacy response projector，但该 facade 尚未开放 Anthropic body/options 转换。

这是一项当前实现缺口，不是 Anthropic 协议的设计非目标。本文不把未接通的低层 facade 记成已实现能力。

---

## 11. 重试、取消、错误与 telemetry

### 11.1 重试与 AbortSignal

- Anthropic `x-should-retry:false|true` 优先于 status 默认值；
- 没有 directive 时，仅网络形状错误、408、409、429、5xx 可重试；
- `retry-after-ms` 优先于 `retry-after`，其次才是有界指数退避；服务端等待上限 60 秒，普通退避上限 8 秒；
- backoff、fetch、response body parse 和 stream read 都响应 AbortSignal；
- `AbortError` 与 `LlmStreamIncompleteError` 不重试；
- stream 仅在尚未 yield consumer-visible semantic event 时允许连接级重试，已经交付增量后绝不重放。

### 11.2 错误安全

`LlmProtocolAdaptationError` 只接收白名单标量：protocol、code、role、contentType、messageIndex、toolCallId。`AnthropicApiError` 同样只从枚举标量和安全 response headers 构造，并保留兼容的 `status/body/headers`。

诊断会固定替换 credential、Bearer/x-api-key、data URL/base64、thinking signature、redacted data 和可疑长 token。raw Agent options、request body、response headers 或 ProviderState 不得进入错误对象。

### 11.3 telemetry

Anthropic adapter 对任意 URL 都报告：

```text
gen_ai.system = anthropic
```

共享 client 记录 request/response model、normalized termination、normalized usage、duration、trace/span、operation name 和可选安全 request id。失败事件只包含分类后的错误类型与清洗消息。Agent 的 run/session 聚合和 token anchor 不添加协议分支。

---

## 12. 浏览器安全

**规范性不变量：**

1. 只有浏览器请求实际携带 Origin 时才发送 `anthropic-dangerous-direct-browser-access: true`；Node 与无 Origin 的显式 runtime 省略。
2. direct-browser header 只表示调用方明确选择浏览器直连，不绕过 Anthropic 组织/workspace CORS 策略。
3. API key 只存在于 endpoint/header，不进入 ProtocolTarget、ModelRequest、ProviderState、telemetry 或错误。
4. 浏览器宿主应把 key 限制在会话范围；生产部署优先通过服务端 Agent/backend，避免把长期 Developer API key 暴露给页面脚本。
5. 组织策略拒绝浏览器直连时，宿主 UI 应提示改用服务端路径，不应把它误报成“更换 key 即可”。

稳定 JSON digest 在浏览器使用 WebCrypto；Node 缺少 global WebCrypto 时才动态 import `node:crypto`。协议实现没有新增运行时依赖或静态 Node-only import。

---

## 13. 测试与属性覆盖

自动化测试均使用 mock HTTP，不需要真实 API key。行为契约由 `node:test`、`node:assert` 和现有 devDependency `fast-check` 钉住。

### 13.1 23 条 correctness properties

| Property | 主题 | 主要文件 |
|---:|---|---|
| 1 | 协议选择封闭、显式、与 provider/URL 无关 | `src/protocols/protocol-selection.property.test.js` |
| 2 | subagent target precedence | `src/agents/models.property.test.js` |
| 3 | protocol options 原子规范化、冻结与冲突拒绝 | `src/protocols/target-options.property.test.js` |
| 4 | Anthropic request envelope 字段集合 | `src/protocols/anthropic/request-envelope.property.test.js` |
| 5 | OpenAI 默认编码精确兼容 | `src/protocols/openai-compat.property.test.js` |
| 6 | system/role/order 规范化 | `src/protocols/anthropic/request-role-normalization.property.test.js` |
| 7 | request 确定性、无凭据、输入不变 | `src/protocols/anthropic/request-determinism.property.test.js` |
| 8 | 不安全诊断不泄露 protected content | `src/protocols/anthropic/unsafe-diagnostics.property.test.js` |
| 9 | tool schema/call/result 配对与顺序 | `src/protocols/anthropic/tool-structure.property.test.js` |
| 10 | 只有合法 normalized local call 可执行 | `src/protocols/anthropic/tool-input.property.test.js` |
| 11 | 图片 source 与 tool-result ownership | `src/protocols/anthropic/image-mapping.property.test.js` |
| 12 | response block 完整保留 | `src/protocols/anthropic/response-preservation.property.test.js` |
| 13 | 支持子集的 conversation round-trip | `src/protocols/anthropic/conversation-roundtrip.property.test.js` |
| 14 | SSE transport chunk partition invariance | `src/protocols/anthropic/stream.property.test.js` |
| 15 | thinking block 精确、保序、默认不公开 | `src/protocols/anthropic/thinking-privacy.property.test.js` |
| 16 | history reduction 不产生断裂 replay prefix | `src/protocols/anthropic/history-retention.property.test.js` |
| 17 | usage 保守、null-safe、cache 不重复计数 | `src/protocols/anthropic/usage-normalization.property.test.js` |
| 18 | retry directive、status 与 delay 上限 | `src/llm-retry.property.test.js` |
| 19 | request id 与 protocol telemetry 身份 | `src/telemetry-protocol.property.test.js` |
| 20 | Tool_Def/provider registration 与 protocol 解耦 | `src/protocol-neutral-registration.property.test.js` |
| 21 | stable JSON round-trip | `src/protocols/stable-json.property.test.js` |
| 22 | capability-only preflight | `src/protocols/capabilities.property.test.js` |
| 23 | legacy projection 确定性 | `src/model-io/legacy-projection.property.test.js` |

### 13.2 单元与 mock integration

重点测试：

- `src/protocols/anthropic/{config,request,response,stream,errors,replay-integrity,thinking-replay}.test.js`：wire codec、生命周期、replay、digest 与安全错误；
- `src/llm-client-anthropic.test.js`：sync/stream transport、retry、abort、request id；
- `src/agent-anthropic*.test.js`：sync/stream 工具循环、memory、ProviderState、图片、usage、telemetry；
- `src/plan-anthropic.test.js`、`src/sidecar-model-boundary.test.js`、`src/agents/anthropic-integration.test.js`、`src/mcp/sampling.test.js`：全调用链 target；
- `src/provider-retention-integration.test.js`、`src/memory-policy.test.js`、`src/context-manager.test.js`：裁剪、摘要、最小消息、tool pair 与 provider bindings；
- `src/llm-client-openai-golden.test.js`、`src/openai-runtime-baseline.test.js`、`src/cross-protocol-runtime.test.js`：OpenAI 精确兼容和同一 normalized control flow；
- `src/extension-seam.test.js`：静态 registry、测试专用 adapter seam 和供应商解析边界。

真实供应商 example 和两个 demo 页面属于最终集成验收，不由本文档或 mock 测试代替。

---

## 14. 已知非目标与当前边界

以下能力没有因 adapter seam 的存在而被实现：

- 隐藏开关（`'openai-responses'` 已作为独立协议实现，见 [openai-responses-protocol.md](openai-responses-protocol.md)）；
- `previous_response_id`、Conversations API、provider-managed continuation、fork/reset/跨进程恢复语义；
- Anthropic server tools、OpenAI built-in/server tools、background mode、WebSocket mode；
- file/audio/video、完整 typed item 公共 API、供应商输出图片；
- Anthropic Files API、Batch API、Message Threads、官方 compaction/context editing 或 mid-conversation tool-change beta；
- 第三方 protocol adapter 公共注册 API；
- 根据 provider/model/URL 猜协议，或根据 model 名维护本地 thinking 能力表；
- 把未知 provider item 转为本地可执行工具。

capability 声明是“供应商协议 × 当前 runtime 可保真语义”的交集，不是供应商产品能力清单。未来扩展某项能力时，必须同时补 runtime 语义、preflight、state/retention、公开配置、测试、文档和真实集成验收。

---

## 15. 官方资料

Anthropic Messages 实现基线：

- [Messages API](https://platform.claude.com/docs/en/api/messages)
- [Streaming Messages](https://platform.claude.com/docs/en/build-with-claude/streaming)
- [Tool use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview)
- [API versioning](https://platform.claude.com/docs/en/api/versioning)
- [Migrating to API version 2026-10-21](https://platform.claude.com/docs/en/api/migration-2026-10-21)
- [Effort configuration](https://platform.claude.com/docs/en/build-with-claude/effort)
- [Per-message effort and mid-conversation system messages](https://platform.claude.com/docs/en/build-with-claude/effort-per-message)
- [Thinking with tools](https://platform.claude.com/docs/en/build-with-claude/thinking-tool-workflows)
- [Preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking)
- [Prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)
- [Authentication and browser requests](https://platform.claude.com/docs/en/manage-claude/authentication)
- [Vision](https://platform.claude.com/docs/en/build-with-claude/vision)
- [API errors](https://platform.claude.com/docs/en/api/errors)

Responses 实现基线（机制见 [openai-responses-protocol.md](openai-responses-protocol.md)）：

- [OpenAI Responses create](https://developers.openai.com/api/reference/resources/responses/methods/create)
- [Conversation state](https://developers.openai.com/api/docs/guides/conversation-state?api-mode=responses)
- [Function calling](https://developers.openai.com/api/docs/guides/function-calling)
- [Responses tools](https://developers.openai.com/api/docs/guides/tools?api-mode=responses)
- [Reasoning](https://developers.openai.com/api/docs/guides/reasoning)
- [Streaming events](https://developers.openai.com/api/reference/resources/responses/streaming-events)
- [WebSocket mode](https://developers.openai.com/api/docs/guides/websocket-mode)
