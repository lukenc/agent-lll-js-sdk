# OpenAI Responses 协议适配机制

> 父文档：[设计说明索引](README.md) · 回到 [AGENTS.md](../../AGENTS.md)
>
> 实现入口：[`src/protocols/openai-responses/`](../../src/protocols/openai-responses/) ·
> 协议中立模型 I/O：[`src/model-io/`](../../src/model-io/) ·
> 相邻文档：[Anthropic Messages 协议](anthropic-messages-protocol.md)

本文记录已经落到代码和测试里的稳定机制。带有“**规范性不变量**”标记的条目是维护时必须守住的行为；“**设计理由（非规范）**”解释取舍，不替代代码测试，也不扩大公开 API。

---

## 1. 范围与分层

OpenAI Responses 是第三个内置静态协议 adapter，与 Anthropic adapter 并列，复用同一套协议中立边界：

- `provider` / `url` 只解析 HTTP 端点；
- `protocol: 'openai-responses'` 决定 `Authorization: Bearer <apiKey>`、`POST /v1/responses` 请求 JSON、响应 JSON、具名 SSE、错误清洗和 telemetry 身份；
- Agent、Plan-and-Execute、sidecar、subagent 与 MCP sampling 只处理 `ModelRequest` / `ModelTurnResult` / `ModelStreamEvent`；
- Responses wire 形状只存在于 `src/protocols/openai-responses/`。

```mermaid
flowchart LR
  Runtime[Agent / Plan / Sidecar / Subagent / MCP]
  Request[ModelRequest]
  Client[invokeModel / iterateModel]
  Registry[内置静态 protocol registry]
  Adapter[OpenAI Responses adapter]
  Wire[(POST /v1/responses · named SSE)]
  Result[ModelTurnResult / ModelStreamEvent]
  Memory[Canonical_Message + ProviderState]

  Runtime --> Request --> Client --> Registry --> Adapter --> Wire
  Wire --> Adapter --> Result --> Runtime
  Result --> Memory
```

### 1.1 规范性不变量

1. 缺省协议恒为 `'openai-chat-completions'`；provider、model、URL、redirect 与响应内容都不得改变协议。
2. registry 仍是模块私有静态表，不导出宿主注册或替换 adapter 的入口；`LLM_PROTOCOLS` 冻结数组包含三个协议。
3. `ModelRequest` 不含 URL、API key 或供应商 wire 字段；endpoint、`ProtocolTarget`、request 三者分开传递。
4. runtime 控制流不得解析 `choices`、Anthropic content block、Responses `output` 或供应商 SSE 名称。
5. adapter 独占 wire 编解码、HTTP 错误解析、legacy 投影、visible-reasoning 和 retention/replay hooks。
6. capability preflight 只读取 adapter 声明和 `ModelRequest` 语义，不根据供应商理论能力或模型名猜测。
7. Responses 跨轮状态不依赖服务端存储：`store` 默认可省略，回放始终携带完整历史与原始 output items。

### 1.2 设计理由（非规范）

Responses 的输出不是单个 `choices[0].message`，而是有序 output item 列表（`message`、`function_call`、`reasoning`、服务端工具调用等），且 `reasoning` 项携带必须原样回传的 `encrypted_content`。因此适配器保留每个原始 output item（1:1 归一化 + 不透明项），把它作为 `ProviderState` 挂在 canonical assistant memory entry 上，在下一轮作为 `input` 原样回放；这样 `store: false` 时也能保持多轮推理一致，不需要 `previous_response_id` 或 Conversations 服务端状态。

---

## 2. 模块职责

| 模块 | 稳定职责 |
|---|---|
| [`config.js`](../../src/protocols/openai-responses/config.js) | 规范化 `protocolOptions` / convenience aliases、sidecar/subagent 派生规则、Bearer headers |
| [`request.js`](../../src/protocols/openai-responses/request.js) | `ModelRequest` → `instructions` + `input` + `tools` + generation/options；图片校验；ProviderState replay 校验 |
| [`response.js`](../../src/protocols/openai-responses/response.js) | Responses JSON → normalized result / items / usage / termination；ProviderState、canonical/legacy 投影、visible reasoning、retention bindings |
| [`stream.js`](../../src/protocols/openai-responses/stream.js) | 具名 SSE frame 解析、严格生命周期 accumulator、delta 累积与 terminal 解码 |
| [`errors.js`](../../src/protocols/openai-responses/errors.js) | 非 2xx / 流内 error 的标量白名单、凭据清洗、request id 提取 |
| [`index.js`](../../src/protocols/openai-responses/index.js) | 冻结 adapter、capabilities、telemetry 身份与 finish reason 映射 |

---

## 3. 协议选项

`normalizeOpenAIResponsesProtocolOptions` 接受普通对象，拒绝非普通对象、非有限数字、循环引用和非 plain data；未知字段会防御性复制（允许未来字段透传），已知字段做严格校验：

- `store`（boolean）、`include`（字符串或字符串数组，trim + 去重）、`reasoningSummary`（`auto` / `concise` / `detailed`）、`parallelToolCalls`（boolean）、`truncation`（`auto` / `disabled`）、`serviceTier` / `promptCacheKey` / `safetyIdentifier` / `user`（非空字符串）、`metadata`（字符串到字符串普通对象）、`topP`（0..1 有限数）、`text`（普通对象，结构化输出等）、`maxToolCalls`（正整数）、`serverTools`（数组；每项普通对象且 `type` 非空，拒绝 `type: 'function'`）。
- Convenience aliases：`openaiResponsesStore` / `openaiResponsesInclude` / `openaiResponsesReasoningSummary`。与 `protocolOptions` 同名项同时出现时，规范化后必须 `stableJsonStringify` 相等，否则构造期抛 `TypeError`；未知 convenience key 抛 `TypeError`。
- 派生：`deriveOpenAIResponsesProtocolOptions` 对 sidecar 只继承 `store` / `truncation` / `serviceTier`；对 subagent 与 MCP sampling 继承全部父选项。显式 overrides / convenience 覆盖继承值。
- `target.js` 把三个 convenience key 列入允许的 Agent target 选项并转发给 adapter；OpenAI Chat adapter 只拒绝 Responses convenience keys，不改变既有 Anthropic legacy alias 被忽略的行为。

---

## 4. 请求编码

- 前导 instructions（system/developer 文本）合并为顶层 `instructions` 字符串（instructions 之间 `\n\n`，text part 之间 `\n`）；instructions 中不允许图片（`UnsupportedContentError`，`code: 'image_in_role'`，`role: 'system'`）。
- 非前导 system 消息留在 `input` 原位置。消息编码：
  - user/system 文本 → `input_text`；assistant 文本 → `output_text`（Responses 要求 assistant 输入使用 `output_text`）；assistant 图片在 HTTP 前拒绝。
  - 图片 → `input_image`（data URL 或 HTTP(S) URL；data URL 校验媒体类型与 base64）。`ModelRequest` 不携带 `detail`，因此不发送。
- 本地工具 → `{ type: 'function', name, description, parameters }`；`serverTools` 追加在本地工具之后。`tool_choice` / `parallel_tool_calls` 只在存在工具时发送。
- assistant `tool_calls` → `{ type: 'function_call', call_id, name, arguments }`；工具结果 → `{ type: 'function_call_output', call_id, output }`：纯文本为字符串，纯文本数组以 `\n` 连接，图文数组保留 `input_text` / `input_image`。`isError` 不单独传输。
- 生成参数：仅当 `generation.maxOutputTokens` 显式定义时发送 `max_output_tokens`（不替用户决定默认上限，见 AGENTS.md 不变量 10a）；`temperature` → `temperature`；`protocolOptions.topP` → `top_p`；`stopSequences` 不发送。
- 推理：`reasoningEffort` → `reasoning.effort`，`reasoningSummary` → `reasoning.summary`；两者都未设置时省略 `reasoning`。
- 其余：`text`、`store`、`include`、`truncation`、`max_tool_calls`、`service_tier`、`metadata`、`prompt_cache_key`、`safety_identifier`、`user`；流式请求写 `stream: true`。
- `prepareOpenAIResponsesModelRequest` 在返回前通过 `validateProviderReplay` 校验捕获的 ProviderState；缺失 validator 或校验失败抛 `LlmProtocolAdaptationError`（`code: 'openai_responses_invalid_provider_replay'`）。错误字段白名单只含 `protocol`、`code`、`role`、`contentType`、`messageIndex`、`toolCallId`。

---

## 5. 响应解码与 ProviderState

### 5.1 items 与 termination

- `normalizeOpenAIResponsesOutputItem` 1:1 映射原始 `output` item：
  - `message`：content 中 `output_text` / `refusal` 合并为文本项；保留原始 item 以便回放。
  - `function_call`：合法项映射为本地工具调用（`call_id`、`name`、`arguments`）；畸形项退化为不透明项，不会变成可执行工具。
  - `reasoning`：提取 `summary_text`（优先）或 `reasoning_text` 作为可见推理文本，`encrypted_content` 只留在原始项中。
  - 未知服务端工具 item（如 `web_search_call`）作为不透明项保留。
- `normalizeOpenAIResponsesUsage`：`input_tokens` / `output_tokens`，并从 `input_tokens_details.cached_tokens`、`output_tokens_details.reasoning_tokens` 投影缓存与推理 token；不把缓存 token 重复加到 token 锚（不变量 6）。
- `normalizeOpenAIResponsesTermination(status, ...)`：`completed` → 有本地工具调用 `local_tool_calls`，否则有 refusal `refusal`，否则 `stop`；`incomplete` 按 `incomplete_details.reason` 映射 `max_output_tokens` → `length`、`content_filter` → `refusal`，其余 `incomplete`；`failed` → `failed`；`cancelled` → `cancelled`；`queued` / `in_progress` → `incomplete`；未知状态 → `unknown`。

### 5.2 ProviderState 与全历史回放

- ProviderState 的 replay kind 为 `openai-responses-output-items`，payload 为 `{ items: rawOutput }`，由 `projectOpenAIResponsesProviderReplay` 从 canonical memory entry 取出并交给 `request.js` 原样回放。
- 原始 output items（含 reasoning 的加密内容、服务端工具调用项）按顺序作为 `input` 重放，不依赖 `store` 或服务端会话。
- `describeOpenAIResponsesProviderBindings` 把 assistant entry 与其后的 tool entries 视为一个原子 retention range；`requiresPrefix: false`（与 Anthropic 的前缀完整性不同，Responses 回放只依赖被保留的 assistant 输出项本身）。空 items 返回空绑定。
- `validateOpenAIResponsesProviderReplay` 校验 items 形状与回放位置，不合法时在 HTTP 前抛错。
- `projectOpenAIResponsesTurnToCanonicalMemory` 在落盘时附加并校验 `provider_content`；`providerMetadata` 记录 `protocol`、`response_id`、`request_id`、`status`、`incomplete_details`、`error`、`usage`。
- `reasoningText` 只读可见推理文本；不暴露 `encrypted_content`。`projectOpenAIResponsesModelResultToLegacy` 为兼容视图提供 `choices` 形状。

---

## 6. 流式解码

`stream.js` 处理 Responses 具名 SSE：

- 事件帧由 `llm-client.js` 的 `_iterateSseFrames` 拆出 `{ event, data }`；`parseOpenAIResponsesSseFrame` 解析并校验 JSON。
- 生命周期：`response.created` / `in_progress` / `queued` 启动；`response.output_item.added` → `item.start`；`response.content_part.*` 与 `output_text.delta` / `refusal.delta` / `function_call_arguments.delta` / `reasoning_summary_text.delta` / `reasoning_text.delta` → `item.delta`；`response.output_item.done` → `item.done`（若 `done` 未带完整内容，则用已累积 delta 补齐）；终态 `response.completed` / `incomplete` / `failed` / `cancelled` 解码 response（若终态 response 缺少 `output`，用已 done 的 items 重建），产出可选 usage 事件和唯一 `result`。
- `error` 事件抛清洗后的 `OpenAIResponsesApiError`；顶层 `{ type: 'error', code, message, param }` 与嵌套 `{ error: { type, ... } }` 都识别。
- 未知具名事件忽略，`[DONE]` 容忍忽略；已知事件的畸形 payload 或生命周期违规抛 `OpenAIResponsesStreamProtocolError`（`invalid_frame`、`invalid_lifecycle`、`invalid_index`、`invalid_event_data`、`invalid_delta`、`event_type_conflict`）；失败状态是粘性的。
- EOF 没有终态事件 → `LlmStreamIncompleteError`。
- `createOpenAIResponsesLegacyStreamProjector` / `projectOpenAIResponsesModelStreamEventsToLegacy` 把 normalized 流事件投影回 legacy 形状；`toLegacyStreamEvent` 在 Agent 公共路径返回 `undefined`（Agent 直接消费 normalized 事件）。

---

## 7. 错误与重试

- `OpenAIResponsesApiError extends LlmApiError`，`protocol: 'openai-responses'`；只接受标量白名单字段（`status`、`type`、`code`、`param`、`message`、`requestId`，以及安全的 header 标量：`contentType`、request-id 头、`shouldRetry`、`retryAfter`、`retryAfterMs`、`x-ratelimit-*`）。
- `sanitizeOpenAIResponsesErrorText` 清洗 Bearer 凭据、API key、`data:` URL、base64、`encrypted_content`、`gAAAA...` 与长 token。
- request id 优先级：`request-id` > `x-request-id` > `x-oneapi-request-id`。
- `llm-client.js` 的 `providerRetryDirective` 对 `anthropic-messages` 与 `openai-responses` 都遵守 `x-should-retry`，其次沿用网络错误、408、409、429、5xx 与 `retry-after` 的有界重试；流式已产生增量后不自动重放。

---

## 8. 接线

- `src/protocols/index.js`：注册第三个 adapter，导出 `OPENAI_RESPONSES_PROTOCOL = 'openai-responses'` 与 `dispatchValidateProviderReplay`。
- `src/protocols/capabilities.js`：`OPENAI_RESPONSES_CAPABILITIES` = 公共能力 + providerState（turn-bound、retentionHook）；`tools.server` 仍为 false，因为 `ModelRequest` 无法表达 server tools——服务端工具通过 `protocolOptions.serverTools` 扩展。
- `src/protocols/target.js`：允许并转发 Responses convenience options。
- `src/agent.js`：主 target 转发 `openaiResponsesStore/Include/ReasoningSummary`，sidecar 转发 `simpleOpenaiResponses*`；JSDoc protocol union 增加 `'openai-responses'`。
- `src/providers.js`：注册 `'openai-responses'` 默认 URL `https://api.openai.com/v1/responses`。
- `src/llm-client.js`：重试指令对 Responses 生效；legacy facade 仍只接受 OpenAI Chat。
- `demo/`：服务端与浏览器端模型配置均支持 `openai-responses` provider/protocol 与 Responses 选项（`OPENAI_RESPONSES_*` 环境变量 / 页面字段）。

---

## 9. 已知非目标与当前边界

- 不实现 `previous_response_id`、Conversations API、provider-managed continuation、fork/reset/跨进程恢复。
- 不实现 background mode、WebSocket mode、Realtime、Batch API。
- 不执行服务端工具：`serverTools` 只是透传定义，返回的 server tool item 作为不透明项保留与回放；不会转成本地可执行工具。
- 不提供完整 typed output item 公共 API；`ModelTurnResult.items` 只暴露归一化项与不透明项。
- 不实现 file/audio/video 输入、供应商输出图片。
- `syncChat` / `streamChat` / `streamChatIter` legacy facade 只接受 OpenAI Chat。
- capability 声明是“供应商协议 × 当前 runtime 可保真语义”的交集，不是供应商产品能力清单。

---

## 10. 相关测试

- `src/protocols/openai-responses/config.test.js`：选项规范化、冲突检测、派生规则、headers。
- `src/protocols/openai-responses/request.test.js`：instructions/messages/图片/工具/工具结果/回放/生成参数/错误字段白名单。
- `src/protocols/openai-responses/response.test.js`：items、usage、termination、ProviderState、visible reasoning、retention bindings、canonical/legacy 投影。
- `src/protocols/openai-responses/stream.test.js`：具名 SSE 生命周期、delta 累积、终态重建、错误与 EOF、legacy 投影。
- `src/protocols/openai-responses/errors.test.js`：HTTP/流内错误解析、清洗、request id 优先级。
- `src/agent-openai-responses.test.js`：Agent 同步工具循环、回放、telemetry、reasoning、流式、重试指令、sidecar、convenience aliases、plan_and_execute。
- `src/protocols/index.test.js`、`src/protocols/capabilities.test.js`、`src/protocols/protocol-selection.property.test.js`、`src/extension-seam.test.js`、`src/index.test.js`、`src/agent-anthropic-target.test.js`、`src/plan-model-boundary.test.js`、`src/llm-client-model.test.js`、`src/agents/models.test.js`：三协议 registry、导出边界、seam 与协议选择守卫。
- `examples/openai-responses.test.js` 与 `examples/openai-responses.js`：真实供应商综合集成用例（流式 + 意图识别 + 工具 + spill、跨轮回放、结构化输出、视觉、可选 `web_search`）。
- `demo/lib/server-model-config.test.js`、`demo/lib/browser-model-config.test.js`：demo 两侧 Responses 配置解析、页面接线。

## 11. 官方资料

- [Responses create reference](https://developers.openai.com/api/reference/resources/responses/methods/create)
- [Conversation state](https://developers.openai.com/api/docs/guides/conversation-state?api-mode=responses)
- [Function calling](https://developers.openai.com/api/docs/guides/function-calling)
- [Tools](https://developers.openai.com/api/docs/guides/tools?api-mode=responses)
- [Reasoning](https://developers.openai.com/api/docs/guides/reasoning)
- [Streaming events](https://developers.openai.com/api/reference/resources/responses/streaming-events)
- [Structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs)
- [Web search](https://developers.openai.com/api/docs/guides/tools-web-search)
