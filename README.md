# lll-web-agent

开箱即用的 LLM Agent SDK — 配个 API Key 就能跑。

内置完整 Runtime 管线：意图识别 → 工具过滤 → 上下文管理（token 预算） → ReAct 循环，
外加四个可选子系统：**MCP Client**、**Skill 系统**、**Subagent 系统**、**Telemetry**。
每个子系统未配置时零开销 —— 不注入工具、不发事件、行为与不带它时一致。

## 目录

- [安装](#安装) · [快速开始](#快速开始) · [线协议与协议适配器](#线协议与协议适配器) · [多模态（图片输入）](#多模态图片输入) · [流式对话](#流式对话) · [架构](#架构)
- **核心模块**：[Agent 配置](#agent) · [Hooks](#hooks) · [IntentRecognizer](#intentrecognizer) ·
  [KnowledgeBase](#knowledgebase) · [ContextManager](#contextmanager) ·
  [Memory 策略](#memory-策略) · [RuntimeHistory 与轨道](#runtimehistory-与轨道) ·
  [ToolFilter](#toolfilter) · [PlanAndExecute](#planandexecute-执行策略)
- **可选子系统**：[可观测性 / Telemetry](#可观测性--telemetry) ·
  [MCP Client](#mcp-clientmodel-context-protocol) ·
  [运行时动态工具管理](#运行时动态工具管理) ·
  [Skill 系统](#skill-系统) · [Subagent 系统](#subagent-系统)
- [浏览器使用](#浏览器使用) · [示例与 demo](#示例与-demo) · [License](#license)

## 安装

```bash
npm install lll-web-agent
```

## 快速开始

### 基础用法（10 行代码）

```js
import { Agent, defineTool } from 'lll-web-agent'

const readFile = defineTool({
  name: 'read_file',
  description: '读取文件内容',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  execute: async ({ path }) => (await import('fs/promises')).readFile(path, 'utf-8'),
})

const agent = new Agent({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4',
  tools: [readFile],
})

const reply = await agent.chat('读取 package.json 并告诉我项目名称')
console.log(reply)
```

### Runtime 模式（完整管线）

```js
import { Agent, KnowledgeBase, createKnowledgeEntry } from 'lll-web-agent'

// 1. 构建知识库
const kb = new KnowledgeBase()
kb.addEntry(createKnowledgeEntry('ARCHITECTURE', '项目架构', '本项目使用 monorepo 结构...'))
kb.addEntry(createKnowledgeEntry('ERROR_PATTERN', '常见错误', '避免在循环中使用 await...'))

// 2. 创建 Agent（启用 Runtime 管线）
const agent = new Agent({
  provider: 'deepseek',
  apiKey: process.env.DEEPSEEK_API_KEY,
  model: 'deepseek-chat',
  tools: [readFile, shellExec],
  enableIntentRecognition: true,   // 启用意图识别（sidecar LLM 调用）
  knowledgeBase: kb,               // 注入知识库
  tokenBudget: {                   // 自定义 token 预算
    totalTokens: 60000,
    systemPromptRatio: 0.15,
    knowledgeRatio: 0.20,
    historyRatio: 0.45,
    toolsRatio: 0.20,
  },
})

const reply = await agent.chat('分析项目架构并找出潜在问题')
```

## 线协议与协议适配器

SDK 把调用目标拆成四个彼此独立的维度：

| 维度 | 选项 | 作用 |
|------|------|------|
| 供应商 | `provider` / `simpleProvider` | 只选择默认 URL；`registerProvider()` 也只注册 URL |
| 模型 | `model` / `simpleModel` | 发送给端点的模型标识，不决定协议 |
| 端点 | `url` / `simpleUrl` | 覆盖供应商的默认 URL，不决定协议 |
| 线协议 | `protocol` / `simpleProtocol` | 决定认证 header、请求 JSON、响应 JSON 与 SSE 语义 |

当前公开协议值：

```js
import {
  OPENAI_CHAT_COMPLETIONS_PROTOCOL, // 'openai-chat-completions'
  ANTHROPIC_MESSAGES_PROTOCOL,      // 'anthropic-messages'
  OPENAI_RESPONSES_PROTOCOL,        // 'openai-responses'
  LLM_PROTOCOLS,                    // 上面三个值的冻结数组
} from 'lll-web-agent'
```

`protocol` 未配置时始终使用 `'openai-chat-completions'`。SDK 不会根据 `provider`、`model`
或 URL 猜协议。因此：

- `provider: 'anthropic'` **只**把默认 URL 设为 `https://api.anthropic.com/v1/messages`；
  调用 Claude 原生 Messages API 还必须显式设置 `protocol: 'anthropic-messages'`。
- `provider: 'openai-responses'` **只**把默认 URL 设为
  `https://api.openai.com/v1/responses`；调用 OpenAI Responses API 还必须显式设置
  `protocol: 'openai-responses'`。同理，`provider: 'openai'` + `protocol: 'openai-responses'`
  且未设置 `url` 时，默认 URL 会推导为 `/v1/responses`（见 demo 配置层）。
- 只写 `provider: 'anthropic'` 或 `provider: 'openai-responses'` 而不设 `protocol`，会继续
  发送 OpenAI Chat Completions 形状，通常会被对应端点拒绝。

未知协议会在 HTTP 请求前抛 `TypeError`，错误信息列出当前三个可选值。

### Node 安全配置

API key 从环境变量读取，模型名也由部署环境明确提供。不要把 key 写进源码、配置文件、URL、
日志或 telemetry：

```js
import {
  Agent,
  ANTHROPIC_MESSAGES_PROTOCOL,
  DEFAULT_ANTHROPIC_VERSION,
} from 'lll-web-agent'

const apiKey = process.env.ANTHROPIC_API_KEY
const model = process.env.ANTHROPIC_MODEL
if (!apiKey || !model) {
  throw new Error('ANTHROPIC_API_KEY and ANTHROPIC_MODEL are required')
}

const agent = new Agent({
  provider: 'anthropic',
  apiKey,
  model,
  protocol: ANTHROPIC_MESSAGES_PROTOCOL,
  anthropicVersion: DEFAULT_ANTHROPIC_VERSION,
  context: { maxOutputTokens: 4096 },
})

console.log(await agent.chat('用一句话说明今天要处理的事项'))
```

Node 请求发送 `x-api-key` 与 `anthropic-version`，不发送
`anthropic-dangerous-direct-browser-access`。SDK 的错误和 telemetry 会清洗凭据，但宿主仍应
避免记录 Agent 构造参数、请求 headers 或完整请求体。

### 浏览器直连

浏览器直连会把 API key 交给当前页面和它加载的脚本，只适合用户明确知情的本地工具或受控页面。
下面的例子只把 key 放在当前页面内存中，创建 Agent 后立即清空输入框，并从自己控制的
路径加载已审计、已固定版本的 bundle；不要引入能读取页面内存的第三方脚本，也不要把 key 写入
`localStorage`、`sessionStorage`、IndexedDB、URL、日志或 analytics：

```html
<script src="/assets/lll-web-agent.min.js"></script>
<input id="anthropic-key" type="password" autocomplete="off" placeholder="Anthropic API key">
<input id="anthropic-model" autocomplete="off" placeholder="Claude model id">
<button id="send">发送</button>
<pre id="answer"></pre>
<script>
  const keyInput = document.querySelector('#anthropic-key')
  const modelInput = document.querySelector('#anthropic-model')
  const answer = document.querySelector('#answer')

  document.querySelector('#send').addEventListener('click', async () => {
    const apiKey = keyInput.value
    const model = modelInput.value.trim()
    if (!apiKey || !model) throw new Error('API key and model are required')

    const agent = new LllWebAgent.Agent({
      provider: 'anthropic',
      apiKey,
      model,
      protocol: LllWebAgent.ANTHROPIC_MESSAGES_PROTOCOL,
    })
    keyInput.value = ''
    answer.textContent = await agent.chat('你好，请确认连接正常')
  })
</script>
```

当 SDK 检测到带有效 `Origin` 的浏览器 Anthropic 请求时，会自动添加
`anthropic-dangerous-direct-browser-access: true`；Node 请求省略该 header。这个 header
只声明调用者理解浏览器直连风险，不会隐藏 key。浏览器还可能被 Anthropic 的组织、workspace
或 CORS 策略拒绝。遇到此类拒绝时，改用服务端 `Agent`，让浏览器只调用自己的后端，API key
只留在服务端环境变量中。

### 主模型与 sidecar 协议选项

`protocolOptions` 是由所选协议 adapter 独占解释的普通对象。URL、API key 和 model 不属于
该对象。主模型与意图识别、摘要、skill 过滤等 sidecar 的相关选项如下：

| 主模型选项 | sidecar 选项 | 默认与行为 |
|------|------|------|
| `provider` | `simpleProvider` | sidecar 默认沿用主供应商/URL；只影响默认端点 |
| `apiKey` | `simpleApiKey` | sidecar 默认沿用主 key；凭据不进入 ProtocolTarget |
| `model` | `simpleModel` | sidecar 默认沿用主模型 |
| `url` | `simpleUrl` | sidecar 默认沿用主 URL |
| `protocol` | `simpleProtocol` | 主模型默认 OpenAI Chat；sidecar 默认继承主协议 |
| `protocolOptions` | `simpleProtocolOptions` | 选中 adapter 的通用配置对象 |
| `anthropicVersion` | `simpleAnthropicVersion` | `protocolOptions.version` 的 Anthropic convenience alias |
| `anthropicBeta` | `simpleAnthropicBeta` | `protocolOptions.beta` 的 Anthropic convenience alias |
| `anthropicThinking` | `simpleAnthropicThinking` | `protocolOptions.thinking` 的 Anthropic convenience alias |

Anthropic adapter 当前解释以下 `protocolOptions`：

```js
const agent = new Agent({
  // endpoint + model + credential
  provider: 'anthropic',
  apiKey: process.env.ANTHROPIC_API_KEY,
  model: process.env.ANTHROPIC_MODEL,

  // main protocol target
  protocol: 'anthropic-messages',
  protocolOptions: {
    version: '2026-10-21',
    beta: ['feature-a', 'feature-b'],
    thinking: { type: 'adaptive', display: 'summarized' },
  },

  // sidecar endpoint + protocol target
  simpleProvider: 'anthropic',
  simpleApiKey: process.env.ANTHROPIC_SIDECAR_API_KEY,
  simpleModel: process.env.ANTHROPIC_SIDECAR_MODEL,
  simpleProtocol: 'anthropic-messages',
  simpleProtocolOptions: {
    version: '2026-10-21',
    beta: ['feature-a'],
    thinking: { type: 'disabled' },
  },
})
```

也可以用同表中的 convenience options 代替 `version`、`beta`、`thinking`。两种写法同时出现时，
规范化后的值必须相同，否则构造期抛 `TypeError`。`anthropicBeta` 接受非空字符串或非空字符串
数组；SDK 会 trim、按首次出现去重，再用逗号连接为 `anthropic-beta` header。

`simpleProtocol` 未配置时继承主协议，与 `simpleProvider`、`simpleModel`、`simpleUrl` 是否改变
无关。如果主模型使用 Anthropic、sidecar 改到 OpenAI 兼容端点，必须同时显式设置
`simpleProtocol: 'openai-chat-completions'`；反向切换同理。同为 Anthropic 协议时，sidecar
默认只继承主模型的 version 和 beta，不继承主模型的 `reasoningEffort` 或 thinking；需要
thinking 时用 `simpleAnthropicThinking` 或 `simpleProtocolOptions.thinking` 单独开启。

### Anthropic 请求参数

- **版本**：SDK 默认 `anthropic-version: 2026-10-21`；用 `anthropicVersion` 或
  `protocolOptions.version` 覆盖。`DEFAULT_ANTHROPIC_VERSION` 公开导出当前默认值。
- **输出上限**：Anthropic Messages 的 `max_tokens` 必填。显式配置
  `context.maxOutputTokens` 时使用该值；未配置时协议默认发送 `4096`。OpenAI Chat 路径仍只在
  显式配置输出上限时发送对应字段。
- **sampling 字段**：`2026-10-21` 不接受 `temperature`、`top_p`、`top_k`。Anthropic
  adapter 会省略这些字段；`Agent.temperature` 仍只影响 OpenAI Chat 路径。
- **effort**：主模型的非空 `reasoningEffort` 映射为顶层
  `output_config: { effort: value }`。不会发送顶层 `effort` 或 OpenAI 的
  `reasoning_effort`。SDK 只校验它是非空字符串，具体值由 Anthropic 校验；sidecar 默认不发。
- **thinking**：未配置时省略，让模型使用默认行为。支持
  `{ type: 'adaptive', display? }`、`{ type: 'enabled', budget_tokens, display? }`、
  `{ type: 'between_tools' }` 与 `{ type: 'disabled' }`；`display` 只能是
  `'summarized'` 或 `'omitted'`。`enabled.budget_tokens` 必须是大于等于 1024 且小于
  `max_tokens` 的安全整数。具体模型是否支持某个模式由 Anthropic API 判断。

### 消息、工具、图片与 thinking replay

| 能力 | Anthropic Messages 行为 |
|------|------|
| system | 前导 conversation-scope system envelope 按顺序进入顶层 `system`；`2026-10-21` 下的非前导 system 消息保留在 `messages` 原位置；相邻可合并同 role 消息只合并内容块，不重排文本 |
| tools | 现有 `Tool_Def` 映射为 `{ name, description, input_schema }`；`tool_use` / `tool_result` 保持 id、参数和顺序，并行结果聚合到同一个后续 user turn；hooks、spill 与工具 telemetry 继续生效 |
| vision | 继续使用 `vision: true`、`imagePart` 与 `contentResult`；data URL 转 base64 source，HTTP(S) URL 转 URL source，工具图片留在配对的 `tool_result`；assistant/system 图片在 HTTP 前拒绝 |
| thinking | `thinking` 与 `redacted_thinking` 块按原值、块边界和顺序保存在不透明 `provider_state` 中并回传；`reasoningText(message)` 只返回可见 thinking 文本，不暴露 signature 或 redacted data |
| stream | `Agent.stream()` 解析 Anthropic 具名 SSE，继续产出既有 `delta`、`reasoning`、`tool_start`、`tool_end`、`done` 等事件；缺少 `message_stop` 时抛 `LlmStreamIncompleteError` |
| usage | `input_tokens` 是 Anthropic 的 input、cache creation input、cache read input 之和；另投影 `output_tokens`、`cached_tokens` 与可用的 thinking token 数，不重复把 cache token 加入 token 锚 |
| errors | 非 2xx 和流内 error 都抛 `LlmApiError`；保留兼容的 `status`、已清洗 `body`、已清洗 `headers`，并可带 `type`、`requestId`、`protocol`；凭据、base64、thinking signature 与 redacted data 不进入错误文本 |
| telemetry | `llm.call` 的 `gen_ai.system` 固定为 `anthropic`，即使使用自定义 URL；请求/响应模型、归一化终态、usage、耗时和 trace 字段沿用现有结构，可用 request id 进入 `gen_ai.response.request_id` |

Anthropic thinking replay 会校验它之前实际发送的 system、tools 和历史前缀。摘要、裁剪、动态工具
或图片投影如果无法同时保持前缀完整性、token 预算与 tool-call 配对，请求会在 HTTP 前失败，
而不是发送一条可能被供应商拒绝或误解的历史。

usage、telemetry 与 request id 可从现有事件和指标接口读取。成功响应的 request id 是可选字段；
`Agent.stream()` 的 `done` 事件本身不新增 request-id 字段：

```js
agent.on('llm.call', event => {
  const requestId = event['gen_ai.response.request_id'] // 可能不存在
  const usage = {
    input: event['gen_ai.usage.input_tokens'],
    output: event['gen_ai.usage.output_tokens'],
    cached: event['gen_ai.usage.cached_tokens'],
    reasoning: event['gen_ai.usage.reasoning_tokens'],
  }
  console.log({ requestId, usage }) // 不要把 API key 或请求 headers 传给日志系统
})

await agent.chat('执行任务')
console.log(agent.getLastRunMetrics())
console.log(agent.getSessionMetrics())
```

重试优先遵守 Anthropic 的 `x-should-retry`，其次沿用网络错误、408、409、429、5xx 与
`retry-after` 的有界重试规则。流已经向调用方产生增量后不会自动重放。AbortSignal 在连接和读取
期间中止请求。

> `syncChat`、`streamChat`、`streamChatIter` 是保留 OpenAI body / `choices` 形状的公共低层
> 兼容 facade。当前实现只接受默认 OpenAI Chat 协议；传
> `protocol: 'anthropic-messages'` 或 `protocol: 'openai-responses'` 会在请求前抛 `TypeError`。
> 原生 Anthropic / OpenAI Responses 调用请使用 `Agent`（包括 ReAct、Plan-and-Execute、sidecar、
> subagent 与 MCP sampling 的内部协议中立路径）。

### 从 OpenAI-only 配置迁移

1. **既有调用无需修改。** 不提供协议选项时，OpenAI、DeepSeek、Qwen、Moonshot、Zhipu、
   X-Grok、Xiaomi 与自定义 OpenAI 兼容端点继续使用 `'openai-chat-completions'`。
2. **Claude 原生端点要显式选协议。** 在原配置上同时设置 `provider: 'anthropic'` 与
   `protocol: 'anthropic-messages'`，并从环境或页面临时输入提供 Anthropic key 与模型名。
3. **自定义网关分别配置 URL 和协议。** `url` 指向网关的 Messages 路径，`protocol` 仍设为
   `'anthropic-messages'`；自定义 URL 不会改变 telemetry 中的 Anthropic 身份。
4. **逐项迁移请求参数。** 输出上限移到 `context.maxOutputTokens`；保留
   `reasoningEffort`，但它会映射为 `output_config.effort`；不要依赖 Anthropic 路径发送
   `temperature`、`top_p`、`top_k`、`reasoning_effort` 或 `stream_options`。
5. **检查 sidecar。** sidecar 默认继承主协议。如果它使用不同供应商或兼容网关，请显式设置
   `simpleProtocol`，并按需设置 `simpleProtocolOptions` 或 `simpleAnthropic*` aliases。
6. **保留现有工具与多模态 API。** `Tool_Def`、`imagePart`、`contentResult`、memory、hooks 和
   Agent 公共 stream 事件不需要改成 Anthropic / Responses wire 形状。
7. **OpenAI Responses 同样显式选协议。** 设置 `protocol: 'openai-responses'`（或
   `provider: 'openai-responses'` + 显式协议）并把 `url` 指向网关的 `/v1/responses`；用
   `protocolOptions` 传 `store`、`include`、`text`、`serverTools` 等 Responses 专属字段，
   `reasoningEffort` 映射为 `reasoning.effort`，输出上限仍走 `context.maxOutputTokens`。

### OpenAI Responses 协议

`protocol: 'openai-responses'` 把协议中立的 `ModelRequest` / `ModelTurnResult` 编码为
OpenAI Responses API（`POST /v1/responses`），并把响应与具名 SSE 事件还原为 Agent 公共模型。
认证使用 `Authorization: Bearer <apiKey>`，Node 与浏览器一致；浏览器直连同样需要用户明确知情。

#### Responses 选项

`protocolOptions` 由 Responses adapter 独占解释，全部字段可选：

| 字段 | 映射 | 说明 |
|------|------|------|
| `store` | `store` | 是否允许服务端存储响应；跨轮回放不依赖服务端存储，建议显式 `false` |
| `include` | `include` | 字符串或字符串数组；例如 `['reasoning.encrypted_content']` |
| `reasoningSummary` | `reasoning.summary` | `'auto'` / `'concise'` / `'detailed'`；与 `reasoningEffort` 一起决定 `reasoning` 对象 |
| `parallelToolCalls` | `parallel_tool_calls` | 仅在请求带本地工具时发送 |
| `truncation` | `truncation` | `'auto'` / `'disabled'` |
| `serviceTier` | `service_tier` | 非空字符串 |
| `metadata` | `metadata` | 字符串到字符串的普通对象 |
| `promptCacheKey` | `prompt_cache_key` | 非空字符串 |
| `safetyIdentifier` | `safety_identifier` | 非空字符串 |
| `user` | `user` | 非空字符串 |
| `topP` | `top_p` | 0 到 1 的有限数 |
| `text` | `text` | 普通对象，例如 `{ format: { type: 'json_schema', name, schema, strict } }` |
| `maxToolCalls` | `max_tool_calls` | 正整数 |
| `serverTools` | `tools` 追加项 | 服务端工具定义数组（如 `[{ type: 'web_search' }]`）；每项必须有非空 `type`，不接受 `'function'`（本地工具走 `tools`） |

Convenience aliases：`openaiResponsesStore`、`openaiResponsesInclude`、
`openaiResponsesReasoningSummary`（主模型与 `simpleOpenaiResponses*` sidecar 形式）。
与对应 `protocolOptions` 同时出现时必须语义一致，否则构造期抛 `TypeError`。

sidecar 默认只继承 `store`、`truncation`、`serviceTier`（传输/存储层选项），不继承
`serverTools`、`text`、`metadata` 等任务级选项；subagent 与 MCP sampling 继承全部选项。
`simpleProtocol` 不自动推断，跨协议切换时需显式设置。

#### Responses 请求、响应与流

| 能力 | OpenAI Responses 行为 |
|------|------|
| system / instructions | 前导 system/developer 文本合并为顶层 `instructions`；非前导 system 消息留在 `input` 原位置。instructions 中出现图片会在 HTTP 前抛 `UnsupportedContentError` |
| messages | user/system 文本用 `input_text`，assistant 文本用 `output_text`；图片使用 `input_image`（data URL 或 HTTP(S) URL，格式校验与多模态入口一致）；assistant 图片在 HTTP 前拒绝 |
| tools | 本地 `Tool_Def` 映射为扁平 `{ type: 'function', name, description, parameters }`；`tool_choice`、`parallel_tool_calls` 只在有工具时发送 |
| tool calls / outputs | assistant 的 `tool_calls` 编成 `function_call`（`call_id`、`name`、`arguments`），工具结果编成 `function_call_output`（纯文本字符串，图文数组保留 `input_text` / `input_image`）；`isError` 不单独传输 |
| generation | `context.maxOutputTokens` 显式配置时发送 `max_output_tokens`（不替用户决定默认上限）；`temperature`、`topP` 直接映射；`stopSequences` 不发送 |
| reasoning | 非空 `reasoningEffort` 映射为 `reasoning.effort`，`reasoningSummary` 映射为 `reasoning.summary`；两者都没有时省略 `reasoning`。sidecar 默认不发 effort |
| structured output | 通过 `protocolOptions.text.format` 发送，例如 `json_schema` |
| server tools | 通过 `protocolOptions.serverTools` 追加，如 `web_search`；返回的 `web_search_call` 等 item 作为不透明输出项原样保留并在后续轮次回放 |
| output items | `message`（`output_text` / `refusal`）、`function_call`、`reasoning`（`summary` / `content` / `encrypted_content`）与未知服务端工具 item 都按 1:1 归一化为协议中立 items；畸形 `function_call` 退化为不透明项 |
| provider replay | 使用无状态全历史回放：原始 output items（含 `reasoning` 的加密内容与签名）保存在不透明 `provider_state`（kind `openai-responses-output-items`）中，下一轮原样作为 `input` 回放；不依赖 `store` 或 `previous_response_id`。回放前校验输出项形状与所在消息位置，不合法时在 HTTP 前抛 `LlmProtocolAdaptationError`（`openai_responses_invalid_provider_replay`） |
| reasoning 可见文本 | `reasoningText(message)` 优先取 `summary_text`，否则取 `reasoning_text`；绝不暴露 `encrypted_content` |
| stream | `Agent.stream()` 解析 Responses 具名 SSE：`response.created` / `in_progress` / `output_item.added` / `content_part.*` / `output_text.delta` / `refusal.delta` / `function_call_arguments.delta` / `reasoning_summary_text.delta` / `reasoning_text.delta` / `output_item.done` / 终态 `response.completed` / `incomplete` / `failed` / `cancelled` 等，产出既有 `delta`、`reasoning`、`tool_start`、`tool_end`、`done` 事件；未知具名事件与 `[DONE]` 忽略，EOF 缺少终态抛 `LlmStreamIncompleteError`，流内 `error` 事件抛已清洗的 `LlmApiError` |
| usage | `input_tokens` / `output_tokens` 直接投影，`input_tokens_details.cached_tokens` 与 `output_tokens_details.reasoning_tokens` 分别投影，不把缓存 token 重复加入 token 锚 |
| errors | 非 2xx 与流内 error 抛 `LlmApiError`（Responses 专属子类保留 `status`、`type`、`code`、`param`、`requestId`、`protocol: 'openai-responses'` 与清洗后的 headers）；错误文本清洗 Bearer、key、base64、data URL 与 `encrypted_content` |
| telemetry | `llm.call` 的 `gen_ai.system` 固定为 `openai`；请求/响应模型、归一化终态、usage、耗时、request id 沿用现有结构 |

Responses 当前不实现 `previous_response_id` / Conversations 服务端续写、background mode、WebSocket
mode、Realtime 与完整服务端工具执行框架；运行时只执行本地函数工具，服务端工具由供应商执行并
以不透明输出项保留。`syncChat` / `streamChat` / `streamChatIter` 兼容 facade 同样只接受默认
OpenAI Chat 协议，传 `protocol: 'openai-responses'` 会在请求前抛 `TypeError`。

```js
import { Agent, OPENAI_RESPONSES_PROTOCOL } from 'lll-web-agent'

const agent = new Agent({
  provider: 'openai-responses',
  apiKey: process.env.OPENAI_RESPONSES_API_KEY,
  model: process.env.OPENAI_RESPONSES_MODEL,
  protocol: OPENAI_RESPONSES_PROTOCOL,
  protocolOptions: {
    store: false,
    include: ['reasoning.encrypted_content'],
    reasoningSummary: 'auto',
  },
  reasoningEffort: 'medium',
  context: { maxOutputTokens: 4096 },
})
```

自定义兼容网关（例如自建代理站）：`url` 指向 `<gateway>/v1/responses`，`protocol` 仍为
`'openai-responses'`，`model` 使用网关支持的模型名；`provider` 只影响默认 URL 与
telemetry 的系统标识，不会猜协议。

### 官方资料

Anthropic：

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

OpenAI Responses：

- [Responses create reference](https://developers.openai.com/api/reference/resources/responses/methods/create)
- [Conversation state](https://developers.openai.com/api/docs/guides/conversation-state?api-mode=responses)
- [Function calling](https://developers.openai.com/api/docs/guides/function-calling)
- [Tools](https://developers.openai.com/api/docs/guides/tools?api-mode=responses)
- [Reasoning](https://developers.openai.com/api/docs/guides/reasoning)
- [Streaming events](https://developers.openai.com/api/reference/resources/responses/streaming-events)

以上官方资料均经改写归纳，未复制原文。

## 多模态（图片输入）

模型能看图时，构造 Agent 传 `vision: true`，消息改用 OpenAI content parts：

```js
import { Agent, imagePart } from 'lll-web-agent'
import { readFile } from 'node:fs/promises'

const agent = new Agent({ provider: 'xiaomi', apiKey: process.env.MIMO_API_KEY, model: 'mimo-v2.5', vision: true })
const answer = await agent.chat([
  { type: 'text', text: '这张图里有什么？' },
  imagePart(await readFile('photo.png')),        // 也接受 data URL、https URL、裸 base64
])
```

工具返回图片用 `contentResult` 包装（直接返回数组仍按旧规则 JSON 化）：

```js
import { defineTool, contentResult, imagePart } from 'lll-web-agent'

const screenshot = defineTool({
  name: 'screenshot', description: '截取当前页面', parameters: { type: 'object', properties: {} },
  execute: async () => contentResult([{ type: 'text', text: '截图完成' }, imagePart(pngBytes)]),
})
```

- `vision` 默认 `false`：带图的用户消息在写入 memory 之前抛 `UnsupportedContentError`；工具返回的图以 `unsupported_content` 工具级失败，run 继续。
- 历史里的图全部保留；单次请求超过 `imageLimits`（默认 20 张 / 20 MiB）时按批卸载最老的图，替换成文字占位；本轮刚发的图不会被卸载。一条消息（或一个工具结果）自己的图就超出 `imageLimits` 时在入口被拒（`InvalidContentError`，`code: 'exceeds_image_limits'`）。
- 摘要、意图识别等只收文本，看到的是 `[image png 1024×768 #a1b2c3d4]` 这样的占位。
- `plan_and_execute` 策略本版不支持图片。
- 完整示例：`examples/multimodal.js`；机制说明：[docs/design/multimodal.md](docs/design/multimodal.md)。

## 思考型模型

思考型模型会在 assistant 消息上返回思维链，并要求后续请求原样带回（DeepSeek 在请求带工具时缺失直接 400）。
字段名各家不同：DeepSeek / Kimi / MiMo / Qwen / GLM 用 `reasoning_content`，OpenRouter、vLLM、Groq、Ollama 等用
`reasoning`。SDK 自动处理：两个都认，随 assistant 按原名写进 memory，下一次请求按原名带回，不需要任何配置。
流式时以 `{ type: 'reasoning' }` 事件吐出；读 memory 里的思考文本用 `reasoningText(message)`，不必关心字段名。

思考强度用 `reasoningEffort` 控制。OpenAI 兼容协议发送 `reasoning_effort`；Anthropic
Messages 发送顶层 `output_config.effort`，OpenAI Responses 发送 `reasoning.effort`，详见[线协议与协议适配器](#线协议与协议适配器)：

```js
const agent = new Agent({
  provider: 'deepseek',
  apiKey: process.env.DEEPSEEK_API_KEY,
  model: 'deepseek-flash',
  reasoningEffort: 'high',      // 作为 reasoning_effort 发给主模型；不配置则不发
})
agent.reasoningEffort = 'max'   // 运行时可改，下一次请求生效；设 null 停止发送
```

- 取值各家不同（OpenAI `none`…`xhigh`、DeepSeek `low`/`high`/`max`、Kimi K3 `low`/`high`/`max`），SDK 只校验是非空字符串，取值由供应商校验。
- 只发给主模型（ReAct 与 `plan_and_execute` 的每次调用）；意图识别、摘要等 sidecar 调用不发。
- 子 Agent 在同模型同端点时继承；`subagents.modelAliases.<别名>.reasoningEffort` 可显式指定（`null` = 不发）。
- 完整示例：`examples/reasoning.js`；机制说明：[docs/design/reasoning.md](docs/design/reasoning.md)。

## 流式对话

```js
for await (const event of agent.stream('帮我重构这个函数')) {
  switch (event.type) {
    case 'intent':     console.log('意图:', event.intent); break
    case 'delta':      process.stdout.write(event.content); break
    case 'tool_start': console.log(`\n🔧 ${event.name}(${JSON.stringify(event.arguments)})`); break
    case 'tool_end':   console.log(`✅ ${event.name} → ${event.result}`); break
    case 'done':
      // done 附带结构化的 stopReason（'completed' | 'max_rounds'）与
      // rounds（轮次耗尽时），供消费方判断而非解析哨兵字符串。
      console.log(`\n完成 (stopReason=${event.stopReason}${event.rounds ? `, rounds=${event.rounds}` : ''})`)
      break
  }
}
```

若上游网关在流结束时省略 `finish_reason`（默认会被判定为截断并抛出
`LlmStreamIncompleteError`），可关闭校验：

```js
const agent = new Agent({ ..., validateStreamCompletion: false })
```

## 架构

```
用户消息
  │
  ├─ enableIntentRecognition=true?
  │   └─ IntentRecognizer (sidecar LLM 调用)
  │       → { clarity, complexity, recommendedStrategy, filteredToolNames }
  │
  ├─ ToolFilter
  │   → 根据 intent 过滤工具（BaseTool 始终保留）
  │
  ├─ ContextManager (如果配置了 tokenBudget 或 knowledgeBase)
  │   → 组装 prompt: systemPrompt + knowledge + history + tools
  │   → 超预算时按优先级裁剪: TOOLS → HISTORY → KNOWLEDGE
  │
  └─ 执行策略（strategy）
      ├─ react（默认）
      │   → LLM 调用 → 工具执行 → 观察结果 → 继续/完成
      │
      └─ plan_and_execute
          → Phase 1: Planning（LLM 生成结构化计划）
          → Phase 2: Execution（逐步执行，每步内部 ReAct 循环）
          → Phase 3: Synthesis（汇总结果，生成最终回答）
          → 支持自适应重规划（步骤失败时自动修订计划）
```

## 核心模块

### Agent

主入口，支持两种模式：

**基础**

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `provider` | (必需) | 供应商/默认 URL：openai, openai-responses, deepseek, anthropic, qwen, moonshot, zhipu, x-grok, xiaomi |
| `apiKey` | (必需) | API Key |
| `model` | `'gpt-4'` | 模型名称 |
| `url` | 按 `provider` 推导 | 自定义 API URL；只覆盖端点，不改变协议 |
| `protocol` | `'openai-chat-completions'` | 线协议：`'openai-chat-completions'`、`'anthropic-messages'` 或 `'openai-responses'` |
| `protocolOptions` | `{}` | 所选协议 adapter 独占解释的普通对象 |
| `anthropicVersion` | `'2026-10-21'` | Anthropic `protocolOptions.version` convenience alias |
| `anthropicBeta` | 不发送 | Anthropic beta 字符串或字符串数组 convenience alias |
| `anthropicThinking` | 不发送 | Anthropic thinking tagged union convenience alias |
| `openaiResponsesStore` | 不发送 | Responses `protocolOptions.store` convenience alias |
| `openaiResponsesInclude` | 不发送 | Responses `protocolOptions.include` convenience alias |
| `openaiResponsesReasoningSummary` | 不发送 | Responses `protocolOptions.reasoningSummary` convenience alias |
| `systemPrompt` | `'You are a helpful assistant.'` | 系统提示词 |
| `tools` | `[]` | 工具列表（`defineTool` 产出的 Tool_Def） |
| `temperature` | `0.6` | 温度（Agent 场景建议 0.5-0.7，兼顾工具调用稳定性与对话自然度） |
| `reasoningEffort` | 不发送 | 主模型思考强度：OpenAI 兼容协议发 `reasoning_effort`，Anthropic Messages 发 `output_config.effort`，OpenAI Responses 发 `reasoning.effort` |
| `maxRounds` | `300` | 最大 ReAct 轮次 |

**Runtime 管线**

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `enableIntentRecognition` | `false` | 启用意图识别（sidecar LLM 调用，见 [IntentRecognizer](#intentrecognizer)） |
| `knowledgeBase` | `null` | 知识库实例 |
| `tokenBudget` | `null` | token 预算配置 |
| `strategy` | `'react'` | 执行策略: `'react'` 或 `'plan_and_execute'` |
| `planAndExecuteOpts` | `{}` | PlanAndExecute 策略配置（见 [下方](#planandexecute-配置参数)） |
| `validateStreamCompletion` | `true` | 校验流式响应以非空 `finish_reason` 收尾；为 `false` 时容忍网关省略 `finish_reason` 的流（不再抛 `LlmStreamIncompleteError`）。`react` 与 `plan_and_execute` 两种策略下均生效 |

**记忆**

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `memory` | `SummarizingMemory({ threshold: 20, keepRecent: 5 })` | 自定义记忆实例。默认实例的 summarizer 走简单任务模型（见下）自动压缩上下文 |
| `memoryOpts.threshold` | `20` | 触发摘要的消息数阈值（仅在未传 `memory` 时生效） |
| `memoryOpts.keepRecent` | `5` | 摘要后保留的最近消息数（仅在未传 `memory` 时生效） |

> 默认记忆是 `SummarizingMemory` 而不是滑动窗口 —— 长会话里较早的轮次会被压缩成摘要。
> 任何读原始历史的宿主逻辑都要容忍"最初那条 user 消息已经不在了"。需要不压缩的行为请
> 显式传 `memory: new SlidingWindowMemory(40)`。

**简单任务模型（sidecar）**

意图识别、难度判断、工具/skill 筛选、记忆摘要这些 sidecar 调用走这一组配置；任一字段
未配置时回退到主模型的对应字段。

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `simpleModel` | 回退到 `model` | 简单任务模型名 |
| `simpleApiKey` | 回退到 `apiKey` | 简单任务模型的 API Key |
| `simpleProvider` | 回退到 `provider` | 简单任务模型的供应商，只选择默认 URL |
| `simpleUrl` | 回退到 `url` | 简单任务模型的自定义 URL |
| `simpleProtocol` | 回退到 `protocol` | sidecar 线协议，不根据 simple provider/model/URL 推断 |
| `simpleProtocolOptions` | 从主 target 派生 | sidecar 协议配置；Anthropic 默认只继承 version/beta，Responses 默认只继承 store/truncation/serviceTier |
| `simpleAnthropicVersion` | 继承/协议默认 | sidecar Anthropic version convenience alias |
| `simpleAnthropicBeta` | 继承/不发送 | sidecar Anthropic beta convenience alias |
| `simpleAnthropicThinking` | 不继承 | sidecar 独立 thinking convenience alias |
| `simpleOpenaiResponsesStore` | 继承/协议默认 | sidecar Responses store convenience alias |
| `simpleOpenaiResponsesInclude` | 不继承 | sidecar Responses include convenience alias |
| `simpleOpenaiResponsesReasoningSummary` | 不继承 | sidecar Responses reasoningSummary convenience alias |

> `simpleModel` 同时是 subagent 系统 `fast` 别名的来源，见 [模型别名](#模型别名)。

**扩展子系统**

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `hooks` | `{}` | 生命周期钩子，见 [Hooks](#hooks) |
| `skills` | `null` | Skill 系统配置，见 [Skill 系统](#skill-系统) |
| `subagents` | `null` | Subagent 系统配置，见 [Subagent 系统](#subagent-系统) |
| `enableDynamicMCP` | `false` | 注入 `load_mcp_server` 元工具，让模型在对话中自主挂载 MCP Server，见 [运行时动态工具管理](#运行时动态工具管理) |
| `dynamicMCPOpts.connectTimeoutMs` | `30000` | 动态加载 MCP 的连接超时 |
| `dynamicMCPOpts.closeTimeoutMs` | `5000` | 动态加载 MCP 的关闭超时 |

`skills` / `subagents` 未配置时对应子系统完全不启用（零开销）：不注入任何工具、不发任何
新事件、`agent.skills` / `agent.subagents` 恒为 `null`。

### Hooks

五个可选钩子，都在 `opts.hooks` 下。

| 钩子 | 签名 | 说明 |
|------|------|------|
| `beforeToolCall` | `(name, args) => Promise<boolean\|void>` | 工具执行前。**返回 `false` 阻止本次执行** —— 这是宿主唯一的工具准入闸门 |
| `afterToolCall` | `(name, args, result) => void` | 工具执行后，`result` 是工具返回的字符串 |
| `onRoundStart` | `(round) => void` | 每轮 ReAct 循环开始 |
| `onError` | `(error, context) => void` | 错误回调。ReAct 工具执行路径传 `{ round, toolName }`，动态 MCP 替换连接失败时传 `{ serverKey, phase }` |
| `onAskUser` | `(question, meta) => Promise<string\|void>` | 用户交互回调；提供后自动注入 `ask_user` 工具（宿主已自带同名工具时**包住它而不是替换**），见 [提问路由](#提问路由) |

抛异常不会打断 ReAct 循环：`onRoundStart` / `afterToolCall` / `onError` 走 `_safeHook`
隔离（同步抛出被 catch 并 `console.warn`，返回的 promise 挂一个 no-op rejection handler）；
`beforeToolCall` 在每个工具自己的 `try/catch` 里被 await，失败按工具执行失败归类；
`onAskUser` 抛错则取消该次提问，等待方拿到一段说明而不是挂死。

```js
const agent = new Agent({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  tools: [readFile, shellExec],
  hooks: {
    beforeToolCall: async (name, args) => {
      if (name === 'shell_exec' && /rm\s+-rf/.test(args.command)) return false  // 拦下
    },
    afterToolCall: (name, args, result) => log(`${name} → ${result.slice(0, 80)}`),
    onRoundStart: (round) => log(`round ${round}`),
    onError: (err, ctx) => log(`error in round ${ctx?.round}, tool ${ctx?.toolName}: ${err.message}`),
  },
})
```

> **`beforeToolCall` / `afterToolCall` / `onError` 会原样转发给每一个 subagent。**
> 这是安全边界而不是便利：Skill 与 Subagent 两个系统都没有沙箱，宿主的工具准入策略必须
> 能覆盖子 agent。详见两节各自的"安全"说明。
>
> 另外两个由 subagent 运行时改写而不是透传：`onAskUser` 被换成经 `AskRegistry` 登记
> （这样提问才带得上归属、能被 `answerQuestion` 定向应答），`onRoundStart` 被用来在轮
> 边界投递邮箱消息。宿主若自带 `ask_user` 工具，它同样经登记表但**保留自己的 schema 与
> execute**，并原样传给子 agent，见[提问路由](#提问路由)的接法 3。

### IntentRecognizer

Sidecar 方式独立 LLM 调用，分析用户请求：

```js
import { IntentRecognizer } from 'lll-web-agent'

const ir = new IntentRecognizer({
  url: 'https://api.openai.com/v1/chat/completions',
  apiKey: 'sk-xxx',
  model: 'gpt-4',
})

const intent = await ir.analyze('帮我重构整个项目的错误处理', ['read_file', 'write_file', 'shell_exec'])
// → { clarity: 'CLEAR', complexity: 'COMPLEX', recommendedStrategy: 'plan_and_execute', ... }
```

### KnowledgeBase

项目知识管理，注入到 prompt 中：

```js
import { KnowledgeBase, createKnowledgeEntry } from 'lll-web-agent'

const kb = new KnowledgeBase()
kb.addEntry(createKnowledgeEntry('ARCHITECTURE', '技术栈', 'React + TypeScript + Vite'))
kb.addEntry(createKnowledgeEntry('ERROR_PATTERN', 'API 调用', '所有 API 调用必须有超时设置'))

console.log(kb.buildKnowledgePrompt())
// → ## 项目架构\n### 技术栈\nReact + TypeScript + Vite\n\n## 错误避免模式\n...
```

### ContextManager

Token 预算管理和 prompt 组装：

```js
import { ContextManager, defaultTokenBudget } from 'lll-web-agent'

const cm = new ContextManager()
const result = cm.assemblePrompt({
  systemPrompt: '你是一个编程助手',
  userMessage: '帮我写排序',
  history: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好！' }],
  filteredTools: myTools,
  tokenBudget: { ...defaultTokenBudget(), totalTokens: 8000 },
})
// result.messages → 组装好的 messages 数组
// result.trimmed → 是否发生了裁剪
```

### Memory 策略

```js
import { SlidingWindowMemory, SummarizingMemory, TokenAwareMemory } from 'lll-web-agent'

// 滑动窗口
const sw = new SlidingWindowMemory(40)

// 摘要记忆（超阈值时 LLM 压缩）—— Agent 未传 memory 时的默认策略，
// 默认实例的 summarizer 由 Agent 自动接到简单任务模型上
const sm = new SummarizingMemory({
  threshold: 20,
  keepRecent: 5,
  summarizer: async (text) => await myLlmSummarize(text),
})

// Token 感知记忆
const ta = new TokenAwareMemory(50000)

// 注入到 Agent
const agent = new Agent({ ..., memory: sm })
```

### RuntimeHistory 与轨道

内置 Memory 类现在内部基于 `RuntimeHistory` 保存完整会话事实，同时继续保持原来的 `add()` / `getMessages()` / `getHistory()` 接口。

默认轨道：

| 轨道 | 用途 |
|------|------|
| `all` | 完整事实源：system、user、assistant、tool、summary、artifact、diagnostic |
| `visible` | 适合 UI 展示的用户可见内容 |
| `model` | 发送给大模型的上下文投影，会受滑窗、摘要、token 策略影响 |
| `artifacts` | 计划、步骤结果、最终产物、文件改动记录 |
| `internal` | 摘要、主题切换、诊断等运行时内部事件 |

```js
const agent = new Agent({ provider, apiKey, memory: new SummarizingMemory({ summarizer }) })

const visible = await agent.getHistory('visible')
const modelContext = await agent.getHistory('model')
const artifacts = await agent.getArtifacts()
```

`SlidingWindowMemory`、`SummarizingMemory`、`TokenAwareMemory` 仍然是控制模型上下文长度的策略；它们不再代表完整历史本身。完整历史保存在 `RuntimeHistory` 的 `all` 轨道中。

### ToolFilter

```js
import { ToolFilter, BASE_TOOLS } from 'lll-web-agent'

const filter = new ToolFilter()
const filtered = filter.filter(intentResult, allTools)
// BASE_TOOLS (keyword_search, read_file, write_file, shell_exec, project_tree, ask_user) 始终保留
```

### PlanAndExecute 执行策略

对应 Java 框架的 `PlanAndExecuteStrategy`。适用于复杂多步骤任务，相比 ReAct 的"边思考边行动"，PlanAndExecute 先让 LLM 站在全局视角制定完整计划，然后逐步执行。

三阶段流程：
1. **Planning** — 调用 LLM 生成结构化执行计划（JSON 步骤列表）
2. **Execution** — 对每个步骤使用内部 ReAct 循环执行（支持工具调用）
3. **Synthesis** — 汇总所有步骤结果，生成最终回答

#### 通过 Agent 切换策略

```js
import { Agent, defineTool } from 'lll-web-agent'

const readFile = defineTool({ name: 'read_file', description: '读取文件', /* ... */ })
const writeFile = defineTool({ name: 'write_file', description: '写入文件', /* ... */ })
const shellExec = defineTool({ name: 'shell_exec', description: '执行命令', /* ... */ })

// 使用 PlanAndExecute 策略
const agent = new Agent({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4',
  tools: [readFile, writeFile, shellExec],
  strategy: 'plan_and_execute',          // ← 切换策略
  planAndExecuteOpts: {                   // ← 可选配置
    maxPlanSteps: 10,
    stepMaxRounds: 20,
    maxReplanAttempts: 2,
  },
})

// 同步对话 — 用法与 ReAct 完全一致
const reply = await agent.chat('重构项目中所有废弃的 API 调用')
console.log(reply)

// 流式对话 — 额外推送计划和步骤进度事件
for await (const event of agent.stream('分析项目架构并生成文档')) {
  switch (event.type) {
    case 'phase':         console.log(`[${event.phase}] ${event.message}`); break
    case 'plan_generated': console.log('计划:', event.plan); break
    case 'step_start':    console.log(`▶ Step ${event.index + 1}: ${event.description}`); break
    case 'step_complete':
      console.log(
        `${event.success ? '✅' : '❌'} Step ${event.index + 1} (${event.duration}ms, ` +
        `tools=${event.step.toolCalls.length})`
      )
      break
    case 'plan_revised':  console.log('计划已修订:', event.plan); break
    case 'done':          console.log('最终结果:', event.content); break
  }
}
```

#### 动态切换策略

```js
// 根据任务复杂度动态选择策略
function chooseStrategy(message) {
  const complexKeywords = ['重构', '迁移', '分析整个', '批量修改', '全面检查']
  return complexKeywords.some(k => message.includes(k)) ? 'plan_and_execute' : 'react'
}

const agent = new Agent({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4',
  tools: [readFile, writeFile, shellExec],
  strategy: chooseStrategy(userMessage),
})
```

#### 结合意图识别自动选择策略

```js
import { Agent, IntentRecognizer } from 'lll-web-agent'

// 先用 IntentRecognizer 分析任务复杂度
const ir = new IntentRecognizer({
  url: 'https://api.openai.com/v1/chat/completions',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4',
})

const intent = await ir.analyze(userMessage, toolNames)
// intent.recommendedStrategy → 'react' | 'plan_and_execute'

const agent = new Agent({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4',
  tools: myTools,
  strategy: intent.recommendedStrategy,  // ← 根据意图识别结果选择
})

const reply = await agent.chat(userMessage)
```

#### 独立使用 PlanAndExecuteStrategy

不通过 Agent，直接使用策略类：

```js
import { PlanAndExecuteStrategy } from 'lll-web-agent'

const strategy = new PlanAndExecuteStrategy({
  url: 'https://api.openai.com/v1/chat/completions',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4',
  tools: [readFile, writeFile, shellExec],
  maxPlanSteps: 10,
  stepMaxRounds: 20,
  maxReplanAttempts: 2,

  // 进度回调
  onPhase: (phase, msg) => console.log(`[${phase}] ${msg}`),
  onPlanGenerated: (steps) => {
    console.log('执行计划:')
    steps.forEach(s => console.log(`  ${s.index + 1}. ${s.description}`))
  },
  onStepStart: (i, desc) => console.log(`▶ 开始步骤 ${i + 1}: ${desc}`),
  onStepComplete: (i, ok, result, step) => console.log(
    `${ok ? '✅' : '❌'} 步骤 ${i + 1}: ${result} ` +
    `(rounds=${step.rounds}, tools=${step.toolCalls.length})`
  ),
  onPlanRevised: (steps) => console.log('计划已修订，剩余步骤:', steps.length),
})

// 同步执行
const { content, plan } = await strategy.execute('将项目从 CommonJS 迁移到 ESM')
console.log('最终结果:', content)
console.log('计划步骤:', plan.map(s => `${s.status} - ${s.description}`))

// 流式执行
for await (const event of strategy.stream('批量修复所有 lint 错误')) {
  console.log(event)
}
```

#### PlanAndExecute 配置参数

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `maxPlanSteps` | `35` | 计划步骤上限 |
| `stepMaxRounds` | `300` | 单个步骤内 ReAct 循环最大轮次 |
| `maxReplanAttempts` | `2` | 步骤失败时最大重规划次数 |
| `planningTimeoutMs` | `120000` | 规划阶段 LLM 调用超时（毫秒） |
| `synthesisTimeoutMs` | `120000` | 合成阶段 LLM 调用超时（毫秒） |
| `onPhase` | - | 阶段变更回调 `(phase, message) => void` |
| `onPlanGenerated` | - | 计划生成回调 `(steps) => void` |
| `onStepStart` | - | 步骤开始回调 `(index, description, step: PlanStep) => void`。前两个参数保持与旧签名一致，第三个参数是完整 `PlanStep`（trace 此时为空） |
| `onStepComplete` | - | 步骤完成回调 `(index, success, result, step: PlanStep) => void`。前三个参数保持与旧签名一致，第四个参数是完整 `PlanStep`（含 `status / result / durationMs / toolCalls / messages / usage / rounds`）|
| `onPlanRevised` | - | 计划修订回调 `(steps) => void` |

#### 流式事件类型

| 事件 type | 字段 | 说明 |
|-----------|------|------|
| `phase` | `phase`, `message` | 阶段变更（planning / executing / synthesizing / completed / fallback） |
| `plan_generated` | `plan` | 计划生成完成 |
| `step_start` | `index`, `description`, `step` | 步骤开始执行。`step` 为 `PlanStep` 快照（含 `toolCalls / messages / usage / rounds`，开始时均为空/零）|
| `step_complete` | `index`, `success`, `result`, `duration`, `step` | 步骤执行完成。`step` 为完整 `PlanStep` 快照，可直接用于审计 / 回放 / UI 渲染 |
| `plan_revised` | `plan` | 计划被修订（步骤失败后重规划） |
| `done` | `content`, `plan`, `toolCallHistory` | 全部完成。`toolCallHistory` 是所有步骤的 `toolCalls` 按执行顺序展平 |

#### 结构化返回值（`strategy.execute()`）

```js
const { content, plan, toolCallHistory } = await strategy.execute('batch task')
//   content            → string          最终回答
//   plan               → PlanStep[]      每个 step 含：
//                                          status, result, durationMs,
//                                          toolCalls, messages, usage, rounds
//   toolCallHistory    → ToolCallRecord[]  跨步展平的工具调用序列，
//                                          每条含 stepIndex / name / arguments /
//                                          result / ok / errorKind? / durationMs / bytes
```

## 与 Java Runtime 的对应关系

| JS SDK | Java Runtime | 说明 |
|--------|-------------|------|
| `Agent` | `Agent + AgentBuilder + AgentRuntime` | 高层 API |
| `Agent({ strategy: 'react' })` | `ReActStrategy` | ReAct 执行策略（默认） |
| `Agent({ strategy: 'plan_and_execute' })` | `PlanAndExecuteStrategy` | Plan & Execute 执行策略 |
| `PlanAndExecuteStrategy` | `PlanAndExecuteStrategy` | 独立使用的策略类 |
| `PlanStep` / `StepStatus` | `PlanStep` / `PlanStep.Status` | 计划步骤模型 |
| `IntentRecognizer` | `fc.runtime.IntentRecognizer` | sidecar 意图识别 |
| `ToolFilter` | `fc.runtime.ToolFilter` | 工具过滤 |
| `ContextManager` | `fc.state.ContextManager` | prompt 组装 + token 预算 |
| `KnowledgeBase` | `fc.runtime.KnowledgeBase` | 知识库管理 |
| `SlidingWindowMemory` | `fc.memory.SlidingWindowMemory` | 滑动窗口记忆 |
| `SummarizingMemory` | `fc.memory.SummarizingMemory` | 摘要记忆 |
| `TokenAwareMemory` | `fc.memory.AdaptiveMemory` | token 感知记忆 |
| `streamChat / syncChat` | `LlmClient` | LLM 通信 |
| `defineTool` | `Tool` 接口 | 工具定义 |
| `resolveProviderUrl` | `LlmProviderAdapterRegistry` | 供应商适配 |

## 浏览器使用

```html
<script src="https://unpkg.com/lll-web-agent/dist/lll-web-agent.min.js"></script>
<script>
  const { Agent, defineTool, KnowledgeBase } = LllWebAgent
  // ...
</script>
```

## 可观测性 / Telemetry

`Agent` 提供一个轻量级事件总线与 per-run / per-session 指标聚合，字段命名对齐
[OpenTelemetry GenAI 语义约定](https://opentelemetry.io/docs/specs/semconv/gen-ai/)。
框架本身**不捆绑**任何 OTel SDK 或第三方导出器 — 只发射事件，你负责转发到
自己选择的后端（LangFuse / LangSmith / Datadog / 自建 pipeline）。

订阅事件即可拿到结构化遥测：

```js
const agent = new Agent({ provider: 'openai', apiKey, model: 'gpt-4o-mini', tools: [...] })

agent.on('llm.call', e => {
  console.log(
    e['gen_ai.operation.name'],        // 'agent.chat' / 'agent.intent' / 'agent.summarize' / 'plan.*'
    e['gen_ai.system'],                // 'openai' / 'deepseek' / 'qwen' / ...
    e['gen_ai.request.model'],
    e['gen_ai.usage.input_tokens'],
    e['gen_ai.usage.output_tokens'],
    e['gen_ai.client.operation.duration'],
    e.ok,
  )
})

agent.on('tool.call', e => {
  console.log(e.name, e.ok, e.errorKind, e.durationMs, e.bytes)
})

agent.on('session.end', metrics => {
  // metrics === Run_Metrics 完整副本 + ok + endedAt
  console.log('run usage:', metrics.usage, 'rounds:', metrics.totalRounds)
})

await agent.chat('帮我分析项目架构')

// 不需要订阅事件也能拿到聚合结果
const run = agent.getLastRunMetrics()       // 最近一次 chat/stream 的 Run_Metrics
const session = agent.getSessionMetrics()   // 所有 run 的累计 Session_Metrics
```

发射的事件类型：

**核心（始终发射）**

| 事件 | 触发时机 | 关键字段 |
|------|----------|----------|
| `session.start` | `chat()` / `stream()` 开始 | `traceId`, `spanId`, `parentSpanId: null`, `strategy`, `startedAt` |
| `session.end` | `chat()` / `stream()` 结束（成功或失败） | 完整 `Run_Metrics` + `endedAt` + `ok` |
| `round.start` / `round.end` | ReAct 每一轮开始 / 结束 | `traceId`, `spanId`, `parentSpanId`（指向 session root）, `round`, `durationMs` |
| `llm.call` | 每次 LLM HTTP 调用完成（含 sidecar） | OTel GenAI 字段 + `traceId` / `spanId` / `parentSpanId`, `ok`, `error?` |
| `tool.call` | 每次工具执行结束 | `name`, `arguments`, `durationMs`, `bytes`, `ok`, `errorKind?` |
| `warn` | 监听器抛异常时 | `source`, `eventType`, `error` |

**Subagent（仅配置 `opts.subagents` 后发射）**

| 事件 | 触发时机 | 关键字段 |
|------|----------|----------|
| `agent.spawn` | 子 agent 被创建 | `agentId`, `agentName`, `parentAgentId`, `type`, `description`, `depth`, `nodeId`, `model`, `isolation` |
| `agent.state` | 子 agent 状态迁移 | `agentId`, `agentName`, `parentAgentId`, `from`, `to` |
| `agent.retry` | 按 `failureKind` 自动重试前 | `agentId`, `agentName`, `parentAgentId`, `attempt`, `failureKind`, `delayMs` |
| `agent.succeeded` | 子 agent 走到成功终态 | `agentId`, `agentName`, `parentAgentId`, `rounds`, `usage`, `wallClockMs`, `artifactKeys` |
| `agent.failed` | 重试用尽或不可重试的失败 | `agentId`, `agentName`, `parentAgentId`, `failureKind`, `attempts`, `lastError` |
| `agent.cancelled` | 经 `agent_cancel` / `closeSubagents()` 取消 | `agentId`, `agentName`, `parentAgentId`, `reason` |
| `run.keep_alive.timeout` | keep-alive 等待超时（每轮对话最多一次） | `pendingAgents`, `pendingNodes`, `waitedMs` |

**图编排（仅配置 `opts.subagents` 后发射）**

| 事件 | 触发时机 | 关键字段 |
|------|----------|----------|
| `graph.opened` | 新建一张图 | `graphId`, `label` |
| `graph.declared` | `agent_graph` 声明成功 | `accepted`（本批节点 id）, `total` |
| `graph.closed` | `graph_close` | `graphId`, `label`, `reason`, `disposition`, `cancelled`, `stoppedAgents`, `outstanding`（后三者是**计数**） |
| `graph.reopened` | 激活已关闭图导致重开 | `graphId`, `label`, `reason` |
| `graph.evicted` | 超出 `retainClosedGraphs` 被 FIFO 淘汰 | `graphId`, `label`, `nodes` |
| `graph.reactivated` | `graph_reactivate` 整批完成 | `graphId`, `nodeIds`, `reason`, `reopened` |
| `graph.node.ready` | 节点依赖满足、待主 agent 确认 | `nodeId`, `upstream[]`（`nodeId` / `agentId` / `state`） |
| `graph.node.auto_start` | `on_ready: 'auto'` 节点自行起飞 | `nodeId` |
| `graph.node.started` | `graph_start` 启动了节点 | `nodeId`, `subagentType` |
| `graph.node.settled` | 节点收到终态回报 | `nodeId`, `state`, `agentId` |
| `graph.node.blocked` | 上游死亡导致阻塞 | `nodeId`, `reason`, `upstreamNodeId` |
| `graph.node.skipped` | `on_upstream_failure: 'skip'` 生效 | `nodeId`, `reason`, `upstreamNodeId` |
| `graph.node.cancelled` | 节点被取消 | `nodeId`, `reason`, `previousState`, `agentId` |
| `graph.node.reactivated` | 单个节点被送回 `blocked` | `nodeId`, `previousState`, `generation` |
| `graph.node.stale_report` | 丢弃了一份 generation 对不上的迟到回报 | `nodeId`, `state`, `agentId`, `generation`, `currentGeneration` |
| `graph.callback.error` | 调度回调抛异常 | `nodeId`, `callback`, `error` |

**产物轨 / 提问 / A2A（仅配置 `opts.subagents` 后发射）**

| 事件 | 触发时机 | 关键字段 |
|------|----------|----------|
| `artifact.write` | `artifact_write` 登记成功 | `artifactId`, `key`, `sha`, `bytes`, `agentId`, `agentName` |
| `artifact.conflict` | 同 key 跨 agent 冲突 | `key`, `owner`, `policy`（`'warn'` = 已写入并告警，`'deny'` = 已拒绝） |
| `ask.user` | 有 agent 发起提问 | `askId`, `agentId`, `agentName`, `parentAgentId`, `nodeId`, `taskDescription`, `question`, `askedAt` |
| `ask.answered` | 提问被应答 | `askId`, `agentId`, `agentName`, `via`（`'hook'` / `'api'`） |
| `ask.cancelled` | 提问被取消或超时 | `askId`, `agentId`, `reason` |
| `a2a.delivered` | `send_message` 投递成功 | `envelopeId`, `from`, `to`, `kind` |

#### 归属：子 agent 的事件带 `agentId`，主 agent 的不带

子 agent 内部的 `llm.call` / `tool.call` / `round.start` / `round.end` 原样转发到**父
agent 的同一条总线**上，仅追加 `agentId` / `agentName` / `parentAgentId`。主 agent 自己
发的事件没有这几个字段，所以归属规则只有一条：

```js
const owner = payload.agentId ?? 'main'
```

宿主注册一个监听器即可看到整棵树。但框架**刻意不缓存**"某个 agent 都调过哪些工具" ——
`AgentHandle` 只记 `metrics` 聚合数。要在界面上画出每个 agent 的工具流水，宿主必须自己
从事件流攒一份账（并自行设上限，一个跑飞的 agent 可能调几百次工具）。两个 demo 页面各
示范了一遍，服务端那份在 `demo/lib/activity.js`（带单测）。

监听器为空时不会改变 `chat()` / `stream()` 的返回值、`hooks.*` 的参数或任何现有
事件的字段 — 纯加法，可直接升级。 `agent.reset()` 会把 `getLastRunMetrics()`
清为 `null` 并归零 `getSessionMetrics()`，但保留已注册的监听器。

## MCP Client（Model Context Protocol）

接入社区 MCP Server（filesystem / github / postgres / playwright / slack / jira / notion …）
不需要写胶水代码。实现遵循 [MCP 2025-11-25 规范](https://modelcontextprotocol.io/specification/2025-11-25/index)
（兼容 2025-06-18 / 2025-03-26 / 2024-11-05），并用官方 SDK 写的服务端做互通测试；
零新增 runtime 依赖。

### 贴一段配置就能用（`mcpServers`）

把 MCP Server README 里那段配置原样交给 Agent —— `mcpServers` JSON、VS Code 的
`servers`、带注释 / 尾逗号的 JSONC、只有 `"name": {...}` 的片段，甚至**整段 Markdown**
（自动从代码块里找配置）都行：

```js
import { Agent } from 'lll-web-agent'

const agent = new Agent({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  mcpServers: `
    {
      "mcpServers": {
        "github": {
          "command": "npx",
          "args": ["-y", "@modelcontextprotocol/server-github"],
          "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "\${GITHUB_TOKEN}" }
        },
        "linear": { "url": "https://mcp.linear.app/mcp" }
      }
    }`,   // 模板字符串里写 \${...} 才能把 ${GITHUB_TOKEN} 原样留给配置展开；从文件读入则无需转义
})

await agent.chat('列出我在 GitHub 上最近的 PR')   // 首次对话前自动连接全部服务端
console.log(agent.mcp.status())                   // 每个服务端：connected / auth_required / failed …
await agent.closeMCPClients()
```

各家写法的差异都会抹平：

| 写法 | 来源 |
|---|---|
| `command` + `args` + `env` / `cwd` | 通用（stdio） |
| `type: 'http' \| 'sse' \| 'stdio'`、`url`、`headers` | Claude Code / VS Code / Cursor |
| 只有 `url`（自动判断传输：先 Streamable HTTP，4xx 退回 SSE） | 多数客户端 |
| `serverUrl` / `httpUrl` | Windsurf / Gemini CLI |
| `command` 为数组、`environment`、`type: 'local' \| 'remote'` | opencode |
| `disabled` / `enabled: false`、`autoApprove` / `alwaysAllow`、`disabledTools` | Cline / Roo |
| `includeTools` / `excludeTools`、`trust`、`timeout` | Gemini CLI |
| `inputs` + `${input:id}` | VS Code |

变量展开：`${VAR}`、`${VAR:-默认值}`、`${env:VAR}`、`${input:id}`（取值由 `mcp.config.inputs`
或 `mcp.config.resolveInput` 提供）、`${workspaceFolder}`、`${userHome}`。缺变量时报
`MCPConfigError`（只列变量名，不带值）；README 里没替换的 `<YOUR_TOKEN>` 之类占位符会出现在
`agent.mcp.warnings` 里。stdio 的 `env` 是**叠加**在继承的环境上（不会弄丢 PATH）。

`mcp` 选项（都可省略）：

```js
new Agent({
  mcpServers: config,
  mcp: {
    oauth: { redirectUrl, loopback, clientName, clientMetadataUrl, storage, onAuthorizationUrl },  // 见「认证」
    approval: { policy: 'destructive', approve: async ({ serverName, rawName, args, annotations }) => true },
    sampling: true,                  // 用 Agent 自己的模型响应服务端的 sampling 请求（含带工具的 sampling）
    approveSampling: async (params) => true,
    elicitation: async (req) => ({ action: 'accept', content: { ... } }),   // 服务端要用户填表 / 打开链接
    elicitationModes: ['form', 'url'],
    roots: ['/path/to/project'],     // 告诉服务端可操作的目录
    onLog: (msg) => {}, logLevel: 'info',      // notifications/message
    onProgress: ({ progress, total, message, toolName }) => {},
    reconnect: { initialDelayMs: 1000, maxDelayMs: 30000, maxRetries: 8 },
    instructions: true,              // 把服务端 instructions 合并进系统提示（默认开）
    resourceTools: true,             // 注入 mcp_list_resources / mcp_read_resource / mcp_get_prompt（默认开）
    config: { env, inputs, resolveInput, workspaceFolder, onMissingVariable },
  },
})
```

审批：`approval.policy` 为 `'destructive'`（默认）时，只读工具（`readOnlyHint: true`）直接放行，
其余按规范默认值视为可能有破坏性、先问 `approve()`；`'always'` / `'never'` 顾名思义。
配置条目里的 `trust: true` / `autoApprove: [...]` 豁免。拒绝后模型收到"用户拒绝"的工具结果。

需要单独管理连接时用 `MCPManager`（`agent.mcp` 就是它）：

```js
import { MCPManager } from 'lll-web-agent'

const mcp = new MCPManager({ servers: readmeMarkdown, oauth: { loopback: true } })
await mcp.connectAll()           // 单个失败不影响其他
mcp.getTools()                   // 汇总后的 Tool_Def[]
mcp.createResourceTools()        // 给模型读资源 / 取提示词模板的三个工具
mcp.instructionsNote()           // 服务端 instructions 汇总
await mcp.finishAuth('linear', callbackUrl)
await mcp.close()
```

### 认证（OAuth 2.1）

远程服务端按 [MCP 授权规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)
自动走 OAuth：收到 401 后读 `WWW-Authenticate`，发现资源元数据（RFC 9728）与授权服务器元数据
（RFC 8414 / OIDC），注册客户端（预注册 → Client ID Metadata Document → 动态注册 RFC 7591），
授权码 + PKCE S256 + `resource`（RFC 8707），之后自动刷新；403 `insufficient_scope` 触发追加授权。
机器对机器用 `client_credentials`。

```js
// Node CLI：本机起回调监听，用户在浏览器点"允许"后自动连上
const agent = new Agent({
  ...,
  mcpServers: { mcpServers: { linear: { url: 'https://mcp.linear.app/mcp' } } },
  mcp: {
    oauth: {
      loopback: true,                                   // 或 redirectUrl: 'https://my.app/oauth/callback'
      onAuthorizationUrl: (url, { serverName }) => open(url),
      storage: createFileAuthStorage(`${os.homedir()}/.my-app/mcp-tokens.json`),  // 可选：重启免授权
    },
  },
})

// Web 应用：授权页回调到你自己的页面，再交回来
agent.mcp.status()                     // → { name: 'linear', status: 'auth_required', authorizationUrl }
await agent.mcp.finishAuth('linear', location.href)    // 回调页里调用；会校验 state

// 机器对机器
mcpServers: { mcpServers: { svc: { url, oauth: { grantType: 'client_credentials', clientId, clientSecret, scope } } } }
```

单个客户端也能直接用：`createMCPClient({ transport: 'http', url, authProvider: createOAuthProvider({...}) })`；
需要用户授权时抛 `MCPAuthRequiredError`（带 `authorizationUrl`），用户完成后
`finishMcpAuth({ url, authProvider, callbackUrl })` 再重连。只想自己管 token 时，`headers` 可以是函数，
每次请求现取：

```js
headers: async () => ({ Authorization: `Bearer ${await getToken()}` })
```

### 持久化与凭据存储

凭据（动态注册结果、token、PKCE 临时值、发现缓存）落在一个三方法契约里：

```js
const storage = {
  get(key), set(key, value), delete(key),   // 同步/异步皆可；set(key, undefined) 删除
  keys(prefix),                             // 可选：支持按前缀清理孤儿凭据
}
new Agent({ mcpServers, mcp: { oauth: { storage } } })
```

自带适配器：`createMemoryAuthStorage` / `createLocalStorageAuthStorage` /
`createIndexedDBAuthStorage` / `createIpcAuthStorage`（Electron 渲染进程 → 主进程）/
`createFileAuthStorage`（Node，0600）/ `createSafeStorageAuthStorage`（Electron 主进程，
`safeStorage` 加密落盘）。自定义实现跑 `runMCPAuthStorageConformance(createStorage)` 自证。

- `removeServer(name)` 默认清掉该服务端的凭据（`{ purgeCredentials: false }` 保留）；
  `purgeCredentials(name)` 不要求服务端仍在配置里；`pruneCredentials()` 需要存储实现 `keys()`。
- 配置归宿主：`exportServers({ redact })` 写进你的设置文件，启动时 `importServers(config)`
  读回。`redact: true` 打码 env / headers 里名字像凭据的键。

### 协议能力一览

| 能力 | 客户端 API | 说明 |
|---|---|---|
| tools | `listTools()` / `callTool()` / 工具的 `execute` | 分页、`list_changed` 自动刷新、`outputSchema` 校验 `structuredContent`、嵌入资源原文给模型 |
| progress | `callTool(name, args, { onProgress })` | 收到进度时重置超时（`maxTotalTimeoutMs` 封顶） |
| cancellation | `AbortSignal` | 双向：我们取消发通知；服务端取消就中止对应处理器 |
| resources | `listResources` / `listResourceTemplates` / `readResource` / `subscribeResource` | `onResourceUpdated` / `onResourcesChanged` |
| prompts | `listPrompts` / `getPrompt` | `onPromptsChanged` |
| completion | `complete(ref, argument, context)` | |
| logging | `setLoggingLevel(level)` | `onLog` |
| ping | `ping()` / `pingIntervalMs` | 心跳连续失败视为断线 |
| roots | 选项 `roots`、`setRoots()` | `roots/list` + 变更通知 |
| sampling | 选项 `sampling`（`createLlmSamplingHandler`） | 含 2025-11-25 sampling 带工具 |
| elicitation | 选项 `elicitation` + `elicitationModes` | 表单模式（按 `requestedSchema` 校验）+ URL 模式 + `-32042` |
| tasks（实验） | 自动；`getTask` / `listTasks` / `cancelTask` | `execution.taskSupport` 为 `required`，或 `optional` 且 `preferTasks` |
| 会话恢复 | 自动 | Streamable HTTP 会话 404 → 重新握手并重发 |
| 断点续传 | 自动 | SSE 带 `Last-Event-ID` 续传；独立 GET 流接收请求外的通知 |
| 断线重连 | `MCPManager` | 指数退避 |

### 单个服务端：`createMCPClient`

```js
import { Agent, createMCPClient, registerBaseTool } from 'lll-web-agent'

// 连接一个本地 MCP Server（如社区 filesystem server）
const mcp = await createMCPClient({
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace'],
  name: 'filesystem',               // 可选：工具名前缀将形如 mcp__filesystem__read_file
})

// 拿到形状与 defineTool 完全一致的 Tool_Def[]
const mcpTools = await mcp.listTools()

// 如果开启了意图识别或 token 预算，建议把 MCP 工具标记为 base tool
// 避免被 ToolFilter / ContextManager.trimTools 过早裁剪
mcpTools.forEach(t => registerBaseTool(t.name))

const agent = new Agent({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4',
  tools: [...mcpTools, ...myLocalTools],
})

const reply = await agent.chat('读取项目根目录结构并给出概览')
await mcp.close()
```

### 传输层

| transport | 用途 | 规范状态 |
|-----------|------|---------|
| `'stdio'` | 本地子进程（最常用） | MCP 2025-11-25 一等 |
| `'http'`（别名 `'streamable-http'`） | 远程 Streamable HTTP | MCP 2025-11-25 推荐 |
| `'sse'` | legacy SSE（GET 长连 + POST /messages） | 存量兼容 |
| `'auto'` | 只知道 URL：先 Streamable HTTP，`initialize` 收到 400/404/405 退回 SSE | 规范"向后兼容"一节 |

Streamable HTTP 记录 `MCP-Session-Id`，之后的请求带上它与协商出的 `MCP-Protocol-Version`；
握手完成后开一条独立 GET 流接收请求之外的服务端通知；响应流在拿到结果前断开时带
`Last-Event-ID` 续传；会话 404 时自动重新握手并重发；`close()` 尽力发 `DELETE` 结束会话。
legacy SSE 会等服务端通告 `endpoint` 再发请求。stdio 的 `env` 叠加在继承环境上
（`inheritEnv: false` 时只保留 PATH / HOME 等安全默认集），`close()` 依次关 stdin → SIGTERM → SIGKILL。

未内置的传输（如 websocket）通过 `registerTransport(name, factory)` 自定义注入：

```js
import { registerTransport } from 'lll-web-agent'

registerTransport('ws', (options) => {
  // 返回 { send, onMessage, onError, onClose, close }
})
```

### 工具名命名空间

MCP 工具名自动前缀化为 `mcp__<serverName>__<toolName>`，符合 OpenAI / Anthropic
工具名正则 `^[a-zA-Z0-9_-]{1,64}$`。多个 Server 同时挂载也不会碰撞 ——
冲突时自动追加 `_2` / `_3` 数字后缀。非法字符（emoji / 中文 / 空格等）替换为 `_`。

### MCP 工具元数据

`listTools()` 会保留官方 `Tool` descriptor 的 UI / 执行 metadata。除
`name` / `description` / `parameters` / `execute` 外，MCP 工具还可通过属性读取：

```js
const [tool] = await mcp.listTools()

tool.title                  // descriptor.title
tool.icons                  // descriptor.icons
tool.outputSchema           // descriptor.outputSchema
tool.execution?.taskSupport // descriptor.execution.taskSupport
tool.annotations            // descriptor.annotations

tool._mcp.rawName           // server 原始工具名
tool._mcp.outputSchema      // 同一份官方 metadata 也保留在 _mcp 中
```

这些 metadata 属性和 `_mcp` 都是非枚举属性，不会进入 `Object.keys(tool)` 或
`formatToolsForOpenAI()` 的 JSON Schema 字段。为了让大模型也能理解这些信息，
MCP 工具的 `description` 会自动追加精简的 `title`、`outputSchema`、
`execution.taskSupport` 与 annotations 摘要；原始描述保存在 `tool._mcp.rawDescription`。

需要自己做 UI 代理或日志时，也可以用内置 helper：

```js
import {
  serializeMcpToolForBrowser,
  attachMcpToolMetadata,
  formatMcpToolSummary,
} from 'lll-web-agent'
```

### BASE_TOOLS 运行时扩展

当开启 `enableIntentRecognition: true` 或配置了 `tokenBudget` 时，`ToolFilter` 会
按意图结果过滤工具、`ContextManager.trimTools` 会在预算紧张时优先保留
"base tool"。把 MCP 工具标记为 base 可避免它们被误过滤 / 过早裁剪：

```js
import {
  registerBaseTool,     // 增（幂等）
  unregisterBaseTool,   // 删（返回 boolean）
  setBaseTools,         // 覆盖（原子，参数校验在 mutation 前完成）
  clearBaseTools,       // 清空
  resetBaseTools,       // 复位为 6 个初始名
  isBaseTool,           // 查询（非 string 输入返回 false，不抛）
  getBaseTools,         // 快照数组（修改返回数组不影响注册表）
} from 'lll-web-agent'

// 模式 A：增量追加
mcpTools.forEach(t => registerBaseTool(t.name))

// 模式 B：按角色整体覆盖
setBaseTools([
  'ask_user',
  ...mcpTools.filter(t => t._mcp.annotations?.readOnlyHint).map(t => t.name),
])

// 模式 C：测试隔离复位
beforeEach(() => resetBaseTools())
```

### 工具执行 & 错误类型

MCP 工具的 `execute` 透明地走 JSON-RPC `tools/call`；返回值是字符串（与 `defineTool` 的契约一致），
结果含图片时是 `contentResult`（见[多模态](#多模态图片输入)）。嵌入资源（`resource`）的正文原样跟在
`[mcp:resource uri=… mimeType=…]` 头后面给模型；声明了 `outputSchema` 的工具，`structuredContent`
不合规时返回错误文本。需要原始 `CallToolResult` 时用 `client.callTool(rawName, args)`。
错误类型都可 `instanceof` 判断：

```js
import {
  UnsupportedTransportError,  // 未知 transport 名
  MCPProtocolError,           // 握手 / 协议版本不受支持 / 服务端未声明该能力（kind: 'capability_not_supported'）
  MCPRequestError,            // 服务端返回 JSON-RPC error 或超时（code: -32000）
  MCPClosedError,             // 连接已关闭 / 进程退出
  MCPAuthRequiredError,       // 需要用户授权（带 authorizationUrl）
  MCPConfigError,             // 配置不合法 / 缺变量（只列名字）
  OAuthError,                 // OAuth 端点返回的错误（error / errorDescription）
} from 'lll-web-agent'
```

`tool.call` 遥测事件对 MCP 工具与本地工具一视同仁（`Agent` 层统一发射），
`hooks.beforeToolCall` / `hooks.afterToolCall` 也照常生效。

### 配置选项

```js
const mcp = await createMCPClient({
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace'],
  env: { FOO: 'bar' },              // 可选环境变量
  cwd: '/tmp',                      // 可选工作目录
  onStderr: (chunk) => { },         // 可选 stderr 回调（默认 console.warn）

  // 通用选项（所有 transport）
  name: 'filesystem',               // 命名空间前缀 + 日志
  protocolVersion: '2025-11-25',    // 默认即此
  requestTimeoutMs: 60000,          // 默认 60s
  clientInfo: { name: 'my-app', version: '1.0.0' },  // 默认 {name:'lll-web-agent', version:<pkg>}
  signal: myAbortController.signal, // 握手阶段响应 abort
  onToolsChanged: (tools) => { },   // tools/list_changed 通知触发刷新后回调
  onClose: (reason) => { },         // 连接断开回调

  // HTTP 类传输
  // url, headers（对象或 () => 对象）, authProvider, fetch（自定义 fetch）,
  // standaloneStream: true, reconnect: { initialDelayMs, maxDelayMs, maxRetries }
  // stdio 传输
  // inheritEnv: true, closeGraceMs: 2000, killGraceMs: 2000

  // 客户端能力（声明了才会响应服务端的对应请求）
  roots, sampling, samplingTools, elicitation, elicitationModes,
  // 通知回调
  onLog, logLevel, onProgress, onResourceUpdated, onResourcesChanged, onPromptsChanged,
  onElicitationComplete, onTaskStatus, onNotification,
  // 其他
  resetTimeoutOnProgress: true, maxTotalTimeoutMs: 600000, validateStructuredContent: true,
  pingIntervalMs: 0, preferTasks: false, taskTtlMs, taskPollIntervalMs, taskTimeoutMs,
})
```

### 运行时动态工具管理

构造之后仍可增删工具，下一轮 ReAct 立即可见。

```js
agent.addTools(readFile)                 // 单个 Tool_Def
agent.addTools([toolA, toolB])           // 或数组（长度上限 1000）
agent.removeTool('read_file')            // → boolean，未命中返回 false
agent.getTools()                         // → Tool_Def[] 防御性快照，改它不影响注册表
await agent.closeMCPClients()            // 关闭运行时动态连接的 MCP client
```

`addTools` 同名覆盖（保持原有位置），新名追加到末尾；任一元素缺少非空字符串 `name`
时整体回滚并抛 `TypeError`。`removeTool` 移除后会对该名调用 `unregisterBaseTool()`，
但 `INITIAL_BASE_TOOLS` 里的 6 个预置名例外 —— 它们的 base 身份始终保留。

**让模型自主挂载 MCP Server**：构造时传 `enableDynamicMCP: true`，工具集里就多一个
`load_mcp_server` 元工具，LLM 可在对话中自己决定加载哪个 MCP Server。

```js
const agent = new Agent({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  enableDynamicMCP: true,
  dynamicMCPOpts: { connectTimeoutMs: 30000, closeTimeoutMs: 5000 },  // 均为默认值
})
```

`load_mcp_server` 的入参是 `{ serverKey, transport, command?, args?, url?, headers?, name? }`。
模型自主挂载等于模型决定在宿主机上跑什么命令，建议配上把关：
`dynamicMCPOpts.allowedCommands: ['npx', 'uvx']`（stdio 命令白名单）和/或
`dynamicMCPOpts.approve: async (spec) => boolean`（人工确认，`false` 即拒绝）。
重复加载同一 `serverKey` 会先关掉旧连接、摘掉它贡献的工具，再挂新的。经这条路加入的工具
自动 `registerBaseTool()`，因此开启意图识别时不会被 `ToolFilter` 裁掉。连接失败 / 列不出
工具 / 超时都以一句可纠正的话软失败，不炸掉这一轮。

> `load_mcp_server` 本身**不**是 base tool（它不在 `INITIAL_BASE_TOOLS` 里），只是一个
> 普通工具。

`agent.reset()` 与 `closeMCPClients()` 会统一关闭全部运行时连接，避免子进程泄漏。
完整示例：`node examples/dynamic-mcp.js`（示例 1、2 不需要 LLM Key）。

### 浏览器端使用 MCP（通过服务端代理）

浏览器没有 `child_process`，不能直接跑 `createMCPClient({ transport: 'stdio' })`；
直连远程 MCP Server 又受 CORS 和 API key 暴露约束。推荐走**服务端代理**：
`demo/server.js` 自带现成实现，随时可拷到自己的项目里。

启动（把 stdio-only 的 MCP Server 挂到 demo server）：

```bash
npm run build          # 先构建浏览器 bundle

MCP_SERVER_CMD=node \
MCP_SERVER_ARGS="src/mcp/__fixtures__/mock-mcp-server.js" \
MCP_SERVER_NAME=mock \
OPENAI_API_KEY=sk-xxx \
node demo/server.js

# 打开 http://localhost:3000/browser
```

也可以换成真正的搜索 / 文件系统 / GitHub 等 stdio MCP Server：

```bash
# 免费 web 搜索 —— open-websearch(无 API key,多引擎)
# MCP_SERVER_ENV 是 JSON,专门传给 MCP 子进程的环境变量,避免和 demo server
# 自己的 PORT / OPENAI_API_KEY 混在一起
MCP_SERVER_CMD=npx \
MCP_SERVER_ARGS="-y open-websearch@latest" \
MCP_SERVER_NAME=search \
MCP_SERVER_ENV='{"MODE":"stdio","DEFAULT_SEARCH_ENGINE":"bing"}' \
OPENAI_API_KEY=sk-xxx node demo/server.js

# 挂载 6 个搜索/抓取工具:
#   mcp__search__search              多引擎搜索(bing/duckduckgo/baidu/brave/...)
#   mcp__search__fetchWebContent     抓取任意 HTTPS 页面
#   mcp__search__fetchGithubReadme   抓取 GitHub 仓库 README
#   mcp__search__fetchCsdnArticle    CSDN 文章正文
#   mcp__search__fetchJuejinArticle  掘金文章正文
#   mcp__search__fetchLinuxDoArticle Linux.do 帖子正文

# 社区 filesystem server(需要 Node 20+)
MCP_SERVER_CMD=npx \
MCP_SERVER_ARGS="-y @modelcontextprotocol/server-filesystem /tmp" \
OPENAI_API_KEY=sk-xxx node demo/server.js
```

`demo/server.js` 暴露两个代理端点给浏览器：

| 端点 | 用途 |
|---|---|
| `GET /mcp-tools` | 拿工具清单（name / description / parameters / rawName / title / icons / outputSchema / execution / annotations / modelDescription） |
| `POST /mcp-call` | body `{ name, arguments }` —— 转发到服务端的 `MCP_Client.execute` |

`demo/browser.html` 里会把 `/mcp-tools` 的每一项包成本地 `defineTool`，并把
`title` / `icons` / `outputSchema` / `execution` / `annotations` 重新挂回非枚举属性；
`execute` 实现就是 `fetch('/mcp-call', ...)`。对浏览器 Agent 而言，MCP 工具和本地工具
没有任何区别，且意图识别开启时这些 MCP 工具也会注册为 Base Tool。API Key 和 MCP server
子进程都留在服务端，浏览器零暴露、零 CORS。

架构：

```
Browser Agent
    │
    │ tool.execute(args)
    ▼
[ defineTool wrapper (浏览器端) ]
    │
    │ fetch POST /mcp-call { name, arguments }
    ▼
demo/server.js  ────► MCP_Client.execute() ────► MCP Server (stdio / http / sse)
    │
    │ JSON { result: "..." }
    ▼
Browser Agent 继续 ReAct 循环
```

想在自己的 Web 应用里复用：把 `demo/server.js` 里 `/mcp-tools` + `/mcp-call` 两段代码
（约 40 行）抄过去即可；前端包装逻辑见 `demo/browser.html` 里的 `loadMcpTools()`。

## Skill 系统

一个 skill 是一个目录：`SKILL.md`（YAML frontmatter + Markdown 正文）加上可选的
`scripts/` / `references/` 等捆绑文件，即 SKILL.md + YAML frontmatter 格式的 skill 包，
可直接复用已有的同格式 skill 包。

```js
import { Agent } from 'lll-web-agent'

const agent = new Agent({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4',
  skills: {
    providers: [
      { type: 'local', dir: './skills' },              // 本地目录，每个子目录一个 skill
      { type: 'http', baseUrl: 'https://example.com/skills' }, // 远程 manifest（见下）
    ],
    filter: { threshold: 50, topK: 20 },  // 可选，均为默认值
  },
})

await agent.chat('帮我审查这个 PR')
```

`skills.providers` 为空或未配置时，Skill 系统完全不启用（零开销）。多个 provider 同时
配置时按数组顺序聚合，重名 skill first-wins（后面的 provider 会被 warn 并跳过）。

### 三级渐进披露（Progressive Disclosure）

skill 内容按需分三级注入上下文，避免一次性把所有 skill 正文塞进
system prompt：

| 级别 | 内容 | 注入方式 |
|------|------|---------|
| Level 1 | 清单：`name` + `description` | 每轮自动合并进 system 消息（`_withSkillListingNote`） |
| Level 2 | `SKILL.md` 正文 | 模型调用内置 `skill` 元工具按需加载 |
| Level 3 | 捆绑资源（`scripts/` / `references/` 等文件） | Node 下用现有 `read_file` / `shell_exec` 读取 `baseDir`；浏览器下用专用 `skill_resource` 工具 |

`disable-model-invocation: true` 的 skill 不出现在 Level 1 清单里，但仍可通过
`agent.skills.get(name)` 访问。

#### `skill` 工具的参数

```js
{ name: 'skill', parameters: { skill: string, args?: string } }  // 仅 skill 必填
```

`args` 是透传给 skill 的参数串，等价于斜杠命令 `/<name>` 后面那一截。SKILL.md 正文里
用占位符消费它，注入上下文前完成展开：

| 占位符 | 含义 |
|--------|------|
| `$ARGUMENTS` | 整个 `args` 串 |
| `$1` … `$9` | 按空白切分的位置参数，缺失代入空串 |

```markdown
---
name: review-pr
description: Review a PR with priority and assignee
argument-hint: [pr-number] [priority] [assignee]
---

Review pull request #$1 with priority level $2, then assign to $3.
```

模型发 `{ skill: 'review-pr', args: '123 high alice' }`，注入正文即
`Review pull request #123 with priority level high, then assign to alice.`

frontmatter 的 `argument-hint` 会以 `- name: description (args: <hint>)` 的形式写进
Level 1 清单 —— 这是模型唯一的参数形状线索，不声明它则 `args` 对自主调用不可见。
正文里没有任何占位符却传了 `args` 时，参数会作为 `Arguments: <args>` 附加在正文末尾，
不会被静默丢弃。展开逻辑在 `skills/model.js` 里单独实现为 `applySkillArgs(body, args)`
（返回 `{ text, applied }`），但**目前没有从包入口导出** —— 详见下方"宿主侧 API"。

Skill 数量超过 `filter.threshold`（默认 50）时，才会触发一次 sidecar LLM 调用
（`SkillFilter`，复用 `simpleModel` 配置）按用户消息做 Top-K 相关性排序；该调用在
`_runPipeline` 里每条用户消息只跑一次（同一轮对话的多个 ReAct round 复用结果），
失败时 fail-open —— 直接返回全量 skill 列表，与 `IntentRecognizer` 的失败策略一致。

**已知限制**：Level 1 清单注入目前只在 ReAct 策略下生效；`strategy: 'plan_and_execute'`
下 `PlanAndExecuteStrategy` 会为每个 step 构建独立的 system prompt，不会收到 skill 清单
（`skill` 工具仍可调用，只是模型看不到清单）。

### Node vs 浏览器运行时

`skills.runtime` 默认 `'auto'`（根据是否存在 `process.versions.node` 判断）。Node
运行时下，远程（HTTP provider）skill 会物化到本地磁盘缓存（默认
`~/.lll-agent/skills-cache/<name>/`，可用 `skills.cacheDir` 覆盖），随后与本地
provider 一样通过 `read_file` / `shell_exec` 访问 Level 3 资源。浏览器运行时不做任何
磁盘物化，改为注入 `skill_resource` 工具，参数为 `{ skill, path }`。

### HTTP provider 协议（自建 skill server）

```
GET {baseUrl}/manifest.json
→ { "skills": [{ "name": "pdf-fill", "description": "...", "version": "1.0.0", "hash": "...", "files": ["SKILL.md", "scripts/fill.py"] }] }

GET {baseUrl}/skills/{name}/{relPath}
→ 文件原始内容
```

`hash` 字段可选，用于 `agent.refreshSkills()` 增量刷新（未变化的 skill 直接复用缓存的
`Skill_Def`，跳过重新拉取 + 解析）。

### 宿主侧 API

```js
await agent.loadSkills()      // 急切全量加载；首次 chat()/stream() 前会自动调用
await agent.refreshSkills()   // 重新加载（按 hash 跳过未变项），下一轮重建 Level 1 清单

agent.skills.list()                          // → Skill_Def[]
agent.skills.get('review-pr')                // → Skill_Def | null
await agent.skills.readResource(name, rel)   // 读捆绑资源（拒绝 `..` / 绝对路径）
```

`loadSkills()` 的 promise 会被 memo；失败时清空 memo，下次调用重试而不是永久卡在失败态。
一次成功的 `refreshSkills()` 也会"治愈"此前失败的 load。

> **已知缺口：`applySkillArgs` 目前拿不到。** 它从 `src/skills/index.js` 导出，但
> `src/index.js` 没有把它再导出一层，而 `package.json` 的 `exports` 只映射了 `"."`，
> 所以 `import { applySkillArgs } from 'lll-web-agent'` 和子路径导入都取不到它 ——
> 尽管文件本身随包发布。要复用参数展开逻辑，现在只能自己实现，或等这个导出补上。
> 同样不可达的还有 `parseSkillMd` / `parseFrontmatter` / `resolveProvider`。

### 跑起来看看

```bash
OPENAI_API_KEY=sk-xxx node examples/skills.js
```

用 `examples/skills/` 下的本地 skill 包演示 Level 1 清单 → `skill` 工具注入正文 →
Level 3 资源读取的完整链路，包含 `disable-model-invocation: true` 的技能（不进清单、
只能由代码 `agent.skills.get(name)` 取用）。

demo 侧默认就开：只要 `demo/skills` 目录存在就启用，用 `SKILLS_DIR=/path/to/skills`
换目录。服务端页（`/`）走 local provider，浏览器页（`/browser`）走 HTTP provider +
`skill_resource`。细节见 `demo/README.md`。

### 安全

- HTTP provider 对 `name` 做 `^[a-z0-9-]{1,64}$` 校验，并对拼接进 URL 的每个路径分段做
  编码 / 拒绝（空分段、`..` 一律拒绝），防止路径穿越。
- `SkillRegistry.readResource` / 本地 provider 同样拒绝包含 `..` 的资源路径。
- 网络来源（HTTP provider）的 skill 脚本最终通过宿主提供的 `shell_exec` 工具执行 ——
  v1 没有沙箱。接入不受信任的 skill server 时，请通过工具授权 + `hooks.beforeToolCall`
  自行把关。

## Subagent 系统

把一个明确、单一、描述完整的任务派给一个独立的 agent 实例去做，主 agent 只收结论。
解决的是单 agent 运行时的老问题：要"读 8 个文件后给个结论"，主 agent 必须把全部中间
产物吃进自己的上下文，压缩一次就丢一批事实。

subagent 通过一个普通 `Tool_Def`（`agent` 工具）暴露给模型，因此自动获得
`ToolFilter` / `ContextManager` / telemetry 的既有处理；它的特殊之处不在接口，而在
`execute` 内部启动了一个能自己调工具、能在执行中收消息、能对外发事件的嵌套运行时。

```js
import { Agent } from 'lll-web-agent'

const agent = new Agent({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4o',
  simpleModel: 'gpt-4o-mini',        // 成为 fast 别名（见"模型别名"）
  tools: [readFile, keywordSearch],  // 主机自己的工具；子 agent 按类型裁剪后继承
  subagents: {
    types: [
      {
        name: 'explorer',
        description: '只读检索：跨文件找定义、找用法、找配置，不改任何文件。',
        systemPrompt: 'You are a read-only research subagent. Report what you found, with file paths.',
        model: 'fast',
        tools: ['read_file', 'keyword_search', 'project_tree', 'history_search'],
      },
    ],
    maxConcurrent: 4,                // 每个 depth 层独立的并发槽数
    maxDepth: 2,                     // 主 agent 是 depth 0；depth 2 的 agent 不能再派
    retry: {
      attemptTimeoutMs: 600000,      // 单次 attempt 的截止时间；null = 显式不设截止
    },
    artifacts: { policy: 'warn' },   // 'warn'（默认）| 'deny'
    retainClosedGraphs: 5,           // 保留多少张已关闭的图（超出按 FIFO 整张淘汰）
  },
})

await agent.chat('审一下认证链路，把 token 校验的每个位置都找出来')
```

未配置 `opts.subagents` 时 `agent.subagents` 恒为 `null`，不注入任何工具、不发任何新
事件，行为与旧版本逐字节一致（零开销）。

内置类型 `general-purpose` 始终可用且不可覆盖。类型也可以在运行时注册：

```js
import { registerAgentType, listAgentTypes, resetAgentTypes } from 'lll-web-agent'

registerAgentType({ name: 'reviewer', description: '代码评审', systemPrompt: '...' })
```

> 类型注册表是**进程级全局**的（与 `BASE_TOOLS` 同）。多个 `Agent` 实例共享同一张表，
> `resetAgentTypes()` 会把它清回内置类型。

### 12 个元工具

配置 `subagents` 后注入，且全部经 `registerBaseTool()` 注册为 base tool —— 否则开启
`enableIntentRecognition` 时 `ToolFilter` 会把它们裁掉，而 system prompt 里的类型清单
还在宣传它们（`skill` 已经踩过这个坑）。

| 工具 | 用途 |
|------|------|
| `agent` | 派一个 subagent。`{ description, prompt, subagent_type?, model?, run_in_background?, isolation? }` |
| `agent_status` | 查状态。`{ agent_id?, include_finished?, include_graph?, graph_id? }`（`graph_id: 'all'` 列出全部图，含已关闭的） |
| `agent_cancel` | 取消在跑的 agent 或放弃一个图节点。`{ agent_id?, node_id?, graph_id?, reason? }` |
| `agent_graph` | 声明依赖图（只声明，不创建）。`{ nodes, max_concurrent?, graph_id?, label? }` |
| `graph_start` | 就绪节点的确认闸门，在这里给出最终契约。`{ node_id, graph_id?, prompt, ... }` |
| `graph_close` | 任务结束时关掉它的图。`{ graph_id?, disposition, reason? }` |
| `graph_reactivate` | 让已完成节点重跑（缓存失效）。`{ graph_id?, node_ids, reason? }` |
| `send_message` | 给另一个 agent 发消息（不打断它正在执行的工具）。`{ to, message, summary? }` |
| `artifact_write` / `artifact_list` | 产物记账与查询 |
| `history_search` / `history_get` | 检索整个会话的**原始**事件轨（含已被压缩掉的内容） |

四个图工具与 `agent_status` / `agent_cancel` 的 `graph_id` 都可省，省略即"当前在用的那张图"
（见"一张图 = 一个任务"）。

`agent` 工具的两个 "description" 是两回事，容易混：入参 `description` 是 3-8 词的**标签**
（用于列表显示、agent 命名、日志），**不承载任务内容**；Task Contract 的唯一所在是入参
`prompt` —— 子 agent 不继承对话历史，它看到的就只有这段文字。这条边界由
`AGENT_TOOL_DESCRIPTION`（`src/agents/contract.js`）向模型讲清楚。

子 agent 拿到哪些工具由它的 `Agent_Type.tools` 决定：`'*'`（内置
`general-purpose` 的默认值）表示继承父 agent 的**整个**工具集，但两道剔除是恒定的 ——
四个图工具 `agent_graph` / `graph_start` / `graph_close` / `graph_reactivate`
**无条件**剔除（`canSpawn: true` 也不放行），`agent` 则由 `canSpawn` 把关（默认
`false`，即也剔除）；给一个名字数组则保留数组里点到的工具，**外加一组固定的基础设施
工具（floor）**：`artifact_write` / `artifact_list` / `history_search` / `history_get` /
`send_message` / `ask_user` 无论数组里写没写都会带上（与父 agent 实际拥有的工具
取交集 —— 父 agent 自己都没有的 floor 工具不会被凭空生造出来）。`explorer` 这样
的窄类型不再需要把这些元工具显式写进 `tools` 数组：一个类型写 `tools:
['read_file']` 的意思是"这个 agent 只读文件"，不是"它也不准写产物、搜历史、
问用户" —— 与 `tool-filter.js` 的 `BASE_TOOLS`（`ToolFilter` 对任何意图过滤结果都
恒定保留）同一思路。

**`canSpawn: true` 给的是 `agent`，只有 `agent`。** 图工具作用于**编排者那一个**图
容器：子 agent 拿到的是父 agent 的工具闭包，闭包捕获的是父的 runtime，工具本身没有
"是谁在调"的概念。放行的后果不是权限宽一点，而是三件静默的错事 —— 子 agent 的
`agent_graph` 会改写父的活跃图，它的 `graph_close` 能关掉父正在编排的任务，它起的
节点全记在 `main` 名下；再加上按深度分池的并发槽会自我争抢（一个 depth-1 的子 agent
调 `graph_start({ run_in_background: false })` 会 await 它自己正占着的那个池）。
派生新 agent 的能力仍然只由 `canSpawn` 把关，`maxDepth` 与并发分池沿 `agent` 这条路
照常成立（`agent` 工具自己算 `ctx.depth + 1`）。floor **不**包含这五个编排工具。

### 后台派发与 keep-alive

`run_in_background` 默认 `true`：`agent` 工具立刻返回一行 `[agent:<name> started]`，
结果稍后在主 agent 的**轮边界**注入。轮边界（而不是任意时刻）是关键 —— 那时上一轮的
`assistant(tool_calls)` 与全部 `tool` 结果消息已经成对落盘，插入 `user` 消息不会破坏
工具调用配对。

`keepAlive`（默认 `true`）补的是这个洞：模型说完"我派了三个 agent，等它们回来"就给出
了一个无工具调用的回复，ReAct 循环照旧会立即 `return`，结果回来时已经没人读了。开启后
这一轮不收尾，而是等下一个 subagent 事件回来、把结果带进上下文让模型继续决策。

```js
agent.on('agent.succeeded', ({ agentName, rounds, usage }) => { /* ... */ })
agent.on('run.keep_alive.timeout', ({ pendingAgents, pendingNodes, waitedMs }) => { /* ... */ })
// 等待预算耗尽、但仍有活在飞时发一次，附上被留下的在飞清单
agent.on('run.keep_alive.gave_up', ({ spent, budget, pendingAgents, pendingNodes, inFlight }) => { /* ... */ })

agent.lastKeepAliveTimedOut      // boolean，纯告知用，不再闸住任何行为
agent.lastStopReason             // 取值集合未变：null | 'completed' | 'max_rounds'
```

**等待是有界的：`maxConsecutiveWakes`（默认 `3`）。** 数的是**白等** —— 等满
`keepAliveTimeoutMs` 却没有任何 subagent 事件的次数；被事件唤醒（真有结果回来）不花预算，
那一次等待买到了东西。用户亲手输入的新一轮（`chat()` / `stream()`）把预算补回，框架自己
开的续跑轮（`followup()`）不补 —— 否则通知自己就能把它刚花掉的预算充满，闸门等于不存在。
非法取值（`0`、负数、非整数、
`Infinity`）在**构造期**抛 `TypeError`，不留到调用期把一次成功的等待变成整个 run 报错。

```js
new Agent({ subagents: { maxConsecutiveWakes: 5 } })   // 1 = 复现旧版"最多等一次"的时间线
```

**放弃等待 ≠ 放弃工作。** 预算耗尽时本轮收尾、发 `run.keep_alive.gave_up`，在飞的子 agent
**不被取消**（取消只发生在显式关闭时）。它的结果仍会送达，靠三条路径之一：下一次
`chat()` / `stream()` 的 round 0 合并（用户又说话了，自动生效）、宿主订阅 `run.wakeup` 后调
`agent.followup()`（用户没说话，需要宿主主动开一轮）、或宿主自己再调一次 `chat()`。

```js
// 后台 agent 在**没有 run 在跑**时 settle —— SDK 喊一声，宿主要不要开一轮由宿主决定
agent.on('run.wakeup', ({ pendingInjections, inFlightAgents }) => {
  agent.followup().then(answer => answer && push(answer)).catch(reportError)
  // 初始化或运行中、以及队列空时返回 null；不会并发消费通知。
})
```

**推荐配置：`keepAlive: false` + 订阅 `run.wakeup` + 调 `followup()`。** 不在轮内干等，
而是结束本轮、稍后叫醒，流式宿主因此不会在等待期间看不到任何 chunk。

每次轮次仍受 `maxRounds` 约束；跨轮自动续跑的总预算由宿主控制，`maxConsecutiveWakes` 只限制轮内等待，不能充当跨轮续跑次数上限。`keepAlive: false` 时本轮直接结束，通知暂存
到下一次 run 的 round 0 —— 那里会把积压的通知**并进**用户这条新消息（通知在前），而不是追加
成第二条相邻的 `user` 消息（连续多条 user 会被部分供应商拒绝）。写进 memory 的是合并后的
文本，而传给意图识别与 `SkillFilter` 的仍是用户原话：一段框架自己写的
`<agent-notification>` 不该参与"用户想干什么"的判断。

`chat()` / `stream()` 初始化阶段也计为忙碌。流消费者在 `done` 后直接 `break` 时，结束窗口内到达的通知仍会触发 `run.wakeup`。宿主应按会话保留 Agent，并串行提交用户轮次；会话关闭时调用 `closeSubagents()`。

可重复集成用例：`node examples/background-lifecycle.js`（本地脚本化模型）；实模型用例：配置 `LLM_API_KEY`、完整 `LLM_URL`、`MODEL` 后运行 `node examples/background-lifecycle-live.js`。两侧 demo 已接入自动续跑。

等待的判据是"真的还有活在飞"（在跑的 agent、排队中的 agent、running 的图节点），
**不包括 `blocked` 与 `awaiting_confirm` 的图节点** —— 那些等的是主 agent 自己的下一步
动作，不会自行推进也不产生事件，按它们来等就是每轮干等到超时。所以一个就绪待确认的
节点：它的就绪通知会被投进上下文（待注入的判断优先于在飞判断），但通知投完之后若没有
别的活在飞，这一轮就正常收尾，把决定权交回主机与模型。

判据与告知都是**跨全部图**的（含已关闭的图）：一个在飞的 agent 不因为它所属的图被关掉就
停止存在。`run.keep_alive.timeout` 的 `pendingNodes` 同样跨图统计 —— 若未完成节点在另一
张图里而这个数报成 0，模型正好会在它决定要不要收尾的那一刻拿到一个假数。

### 单次 attempt 的截止时间

runner 的一次 attempt（一整段 `child.chat()`）默认带 **10 分钟**的截止时间
（`subagents.retry.attemptTimeoutMs`，默认 `600000`，也可按类型配
`Agent_Type.attemptTimeoutMs`）。到点即 abort 与调用方 signal 融合后的那一个 signal，
异常被分类成 `failureKind: 'timeout'` —— 它本来就在可重试集合里 —— 于是按
`maxAttempts` 自动重试，每次 attempt 各融一张新表。优先级与 `maxAttempts` 同形：
`subagents.retry.attemptTimeoutMs` > `Agent_Type.attemptTimeoutMs` > 默认值；非法取值
（`0`、负数、非整数、`Infinity`）在**构造期**抛 `TypeError`；`null` = 显式不设截止
（与 `ask.timeoutMs` 同一拼法）。

它补的洞此前被文档追认成"刻意留白"：`maxRounds` 数的是**轮**，一轮永不返回就永远不
递增，所以一个卡在挂死工具调用（或挂死的非流式 LLM 请求）上的子 agent 根本没有时间
上界 —— `run_in_background: false` 时父 agent 的那次 `agent` 工具调用跟着无上界地
await 下去，后台派发时挂死的子 agent 永久占着它那一个 depth 层的并发槽（默认
`maxConcurrent: 4`，四个就把池坐死）。

**最坏墙钟因此有了数**：`maxAttempts × attemptTimeoutMs` 加退避间隔，默认值下 ≈
3 × 10min + 3s ≈ **30 分钟**（此前是无穷）。`run_in_background: false` 时父 agent 的
`agent` 工具调用同步等这么久，宿主自己的看门狗必须比它大，否则会看到"SDK 还在重试、
宿主已经掐断"的中间态。想回到旧行为，显式配 `attemptTimeoutMs: null`（而不是删掉
配置——删掉等于用回默认值）。

这个界是**协作式**的，不是抢占式的 —— 宿主工具认不认 abort signal 由宿主决定，详见
「已知限制」第 13 条。

### DAG 编排

`agent_graph` 只声明与排队，**不创建任何实例**：`blocked` / `awaiting_confirm`
的节点没有 handle、没有子 `Agent`、不占并发槽（没有一个停留态的 `ready`：依赖一满足，
节点在同一次 `tick()` 里直接走到 `awaiting_confirm` 或 `queued`）。模型发出的调用形如：

```json
{
  "nodes": [
    { "node_id": "n1", "description": "Map the schema",
      "prompt": "List every table and its columns.", "on_ready": "auto" },
    { "node_id": "n2", "depends_on": ["n1"], "description": "Write the migration" }
  ],
  "max_concurrent": 2
}
```

`n1` 的活儿事先就定死了，用 `on_ready: 'auto'` 直接跑。`n2` 走默认的
`on_ready: 'confirm'`：`n1` 成功后框架**不**启动 `n2`，而是把上游结果注入回主 agent，
由它看过 `n1` 实际产出之后再用 `graph_start` 写 `n2` 的最终契约（也可以在那里换类型、
换模型，或者 `agent_cancel` 放弃它）。前序结果经常会改变后续该干什么，这个闸门就是
"到了再创建、决策可变"的落点。

声明时校验**同一张图内** `node_id` 唯一、`depends_on` 指向已知节点、Kahn 环检测（有环
整批拒绝并回报环路径）、`on_ready: 'auto'` 的节点必须有 `prompt`。`agent_graph` 可多次
调用增量追加，新节点可依赖旧节点，每次都重跑环检测。失败传播默认 `block`（下游既不自动
取消也不自动启动，等主 agent 定夺），可按节点设 `on_upstream_failure: 'skip'`。

#### 一张图 = 一个任务（多图共存）

图跟的是**任务**，不是 `Agent` 实例：同一个任务始终往同一张图里加节点，图可以一直改；
任务变了就换一张新图。因此一个主 agent 可以同时持有多张图，`node_id` 的唯一性也只到
**图级**（第二个任务复用 `n1` 不再让整批声明被判重复而拒掉 —— 单图时代这是个真实缺陷，
不是可有可无的放宽）。

容器是惰性的：`agent.subagents.graphs` 是一张 `Map<graphId, GraphEntry>`，
`activeGraphId` 起手为 `null`，第一次声明才建图。`agent.subagents.graph` 仍是指向"当前
在用的那张图"的 getter，没有活跃图时返回 `null`（不抛）。`graphId` 由框架生成，形如
`gph_00000001`（`gph_` + 单调计数器的 8 位十六进制，**不混时间位** —— 本项目已经在
agentId 与 envelopeId 上各因时间戳撞号踩过一次）。

模型开第二张图的入口是 `label`（任务名）：

```json
{ "nodes": [{ "node_id": "n1", "description": "Map the schema" }], "label": "订单导出重构" }
```

同一个 `label` 再声明就接着往那张图里加；换一个 `label` 就是另一张图，两张图各有独立的
`node_id` 命名空间与独立的状态列表。`label` 与 `graph_id` 都不给时用当前活跃图（没有就
新建一张）。跨图重名之后，"这个 `node_id` 不在这张图里"必须点名它在哪张图，否则模型无从
自我纠正：

```
Error: node "x1" is not in graph gph_00000001; it lives in gph_00000002 ("登录埋点", open). Pass graph_id to act on it there.
```

`agent_status()` 默认只列活跃图；`agent_status({ graph_id: 'all' })` 列出全部（含已关闭
的），每段带一行 `graph gph_00000001 "订单导出" [open, active]` 的抬头。

#### 关闭与弃图协议

任务结束就关掉它的图：`graph_close({ graph_id?, disposition, reason? })`。

- `disposition: 'cancel_outstanding'` —— 每个未走到终态的节点都过一遍取消路径
  （`cancelHandle`，连它挂在 `ask_user` 上的提问一起结算）。
- `disposition: 'keep_running'` —— 图关掉不再收新节点，但已经在飞的 agent 继续跑到终态，
  完成通知照旧投递，`hasInFlight()` 仍然算它们。

`disposition` 是必填的，漏填会拿到一句列出两个取值的软失败（工具层刻意把 `undefined`
换成 `null` 传下去，否则会命中"只标记"的默认值，静默关掉一张图）。关掉活跃图之后就没有
活跃图了：下一次不带 `graph_id` 的 `agent_graph` 会新建一张。已关闭的图只有**声明**被拦
（往一张随时可能被淘汰的图里加节点等于静默丢活）；`graph_start` / `agent_cancel` /
`agent_status` / `graph_reactivate` 对它照旧可用 —— 一张已关闭的图里还在飞的节点必须仍
能启动、取消、查看。`retainClosedGraphs`（默认 `5`）按 FIFO 整张淘汰多余的已关闭图，
但**永不淘汰还有在飞节点的图**（那会让一个在跑 agent 的节点归属凭空消失）。

**"任务结束了"这个判断只在 prompt 里，这是有意的设计边界，不是遗漏。** 框架分不清用户的
新消息是同一个任务的续集还是另一个任务 —— 那是语义判断，只有看得见话题变化的模型（或有
显式"新任务"入口的主机）做得出来。所以协议写在模型读得到的地方（`AGENT_GRAPH_DESCRIPTION`
与 `graph_close` 的 `Tool_Def.description`）：话题变了就是上一个任务结束的信号；而关闭一张
**仍有未完成节点**的图之前，必须先用 `ask_user` 点名那些节点、问用户是等它们跑完、取消掉、
还是留着不管，拿到答复再调 `graph_close`。框架不强制，也无法强制：猜错的代价是取消掉别人
跑了一半的活，那个代价该由用户决定要不要付。协议本身不需要新机制 —— 提问路由已经是一张带
归属、可乱序应答的登记表。

#### 节点重新激活（缓存失效）

任务收尾之后用户又提了一个局部修改，正好命中某个**已完成**节点干过的活 —— 这时该做的不是
重开一张图从头再来，而是把那个节点连同消费过它产物的下游一起送回去重跑：

```json
{ "graph_id": "gph_00000005", "node_ids": ["schema", "docs"], "reason": "用户改了字段命名" }
```

一个已完成节点的产物本质是一份**缓存**：输入变了，它与消费过它的下游都得重跑。
`graph_reactivate` 把点名的节点送回 `blocked`（依赖已满足的会被 `tick()` 推到
`awaiting_confirm`，由主 agent 用 `graph_start` 写**新**契约 —— 输入变了，旧契约多半也
该变），清掉上一轮的 `agentId` / `result` / `error`，并自增该节点的 `generation`。
**只接受终态节点**（`succeeded` / `failed` / `cancelled` / `skipped`）：一个还在跑的节点
没有"过期产物"可言，想让它停下来是 `agent_cancel`。**已关闭的图也可以激活**，激活会把它
重新置为 open 并成为当前在用的那张（下一句 `graph_start` 才落在对的图上）—— 不过关闭活跃
图会清空 `activeGraphId`，所以这条最常见的路径要显式带上 `graph_id`，否则拿到的是
`Error: no graph is active. Known graphs: gph_00000005 (closed).`（软失败里点名了图 id，
模型一轮就能纠正）。

**框架不自动扩散到下游 —— 失效范围由模型决定，但框架必须把它漏掉的摆到它面前。** 模型手工
挑节点会漏（它得靠记忆推断"谁消费过这份产物"，而它的上下文可能已被压缩过），而漏掉的那个
下游会拿着过期认知继续跑，**并且不报任何错**。所以返回值列出：下游有哪些节点、其中哪些读过
刚被作废的产物 key、以及这些里哪些**没有**被本次点名：

```
reactivated 2 node(s) in graph gph_00000005: schema (generation 1), docs (generation 1).
That graph was closed; it is open again.
Graph gph_00000005 is now the one you are working in. ...

Artifacts you just declared stale: db/schema.sql.

Downstream of your selection — 3 node(s):
- api [succeeded] read db/schema.sql — NOT reactivated
- docs [blocked] read db/schema.sql — reactivated in this call
- e2e [succeeded] further downstream (via api) — NOT reactivated

Still to decide — not reactivated: api, e2e. ...
```

这段话是**机制而不是排版**：它只提供判断依据，决定权仍在模型 —— 把一个下游留在外面是一个
"它的活仍然成立"的决定，而不是一次无声的遗忘。直接依赖的节点报出它当初真读到的 key（一个
节点的契约 `inputs` 恰好就是其直接上游已登记的产物），更远的下游标 `further downstream
(via …)`，不硬编一份它从未读过的 key。

`prompt` 被刻意保留，所以 `on_ready: 'auto'` 的节点一被激活就带着原契约自己重新起飞（与
`auto` 的语义一致：活儿事先就定死了）。激活**不动产物轨** —— 旧记录留着，好让重跑的结果能
和它对比（代价见"已知限制"）。

`generation` 这个计数器挡的是一处具体的 ABA，不是为了整齐：`agent_cancel`（或
`graph_close` 的 `cancel_outstanding`）会把一个节点变成终态**而它的 agent 还在跑**，
`graph_reactivate` 又把它从终态取出来 —— 于是那个被放弃的 agent 迟到的回报会穿过图原有的
"终态节点不被迟到回报复活"守卫，把陈旧的 `succeeded` 写回去，并据此放行本该重跑的下游。
启动时捕获的 generation 随回报一起带回来，对不上就丢弃并发 `graph.node.stale_report`。

#### `depends_on` 是安全边界，不是调度提示

图节点**共享同一个工作目录**，这是有意设计（见下文），且**没有任何 per-node 隔离兜底**。
于是：**两个之间没有依赖路径的节点，一定会并行跑在同一个目录里。** 漏掉一条本该存在的
边，不是"跑慢了"或"顺序不理想"，而是两个 subagent 同时改同一批文件、彼此都不知道对方
改了什么 —— 静默产生冲突的代码，只剩产物轨事后告警。

`AGENT_GRAPH_DESCRIPTION` 把这一点讲给模型：一个节点 = 一个单一、边界清晰的子任务；
凡是 B 会读或写 A 产出/改动的东西就必须声明 `depends_on`（文件重叠本身就是依赖）；
拿不准就把边加上（多一条边只损失并行度，少一条边损失正确性且不会报错，两种代价不对称）；
但也不要编造不存在的顺序，把本可并行的活儿串成一条链，DAG 就退化成了顺序执行。

### 提问路由

多个 agent 可能同时向用户提问。每个问题拿一个 `askId` 并登记提问者，用户的回答按
`askId` 定向送回对应的等待方 —— 主机因此可以乱序回答。主 agent 自己的提问也走同一张表
（归属 `agentId: 'main'`）。

主机有三条接法，可以只用一条，也可以混用（都与 `answerQuestion` **竞速，先到先赢**，
后到者静默 no-op）：

```js
// 接法 1：hook。签名扩展为 (question, meta)，旧的单参数写法继续工作。
const agent = new Agent({
  /* ... */
  subagents: {},
  hooks: {
    onAskUser: async (question, meta) => {
      // meta = { askId, agentId, agentName, parentAgentId, nodeId, taskDescription, question, askedAt }
      return await promptTheUser(`[${meta.agentName}] ${question}`)
      // 返回 null / undefined = 不在这里答，留给接法 2
    },
  },
})

// 接法 2：命令式通道。Web UI / HTTP 服务端更顺手 —— 不需要在请求上下文里 await。
for (const q of agent.pendingQuestions()) {
  console.log(q.askId, q.agentName, q.taskDescription, q.question)
}
agent.answerQuestion(askId, 'prisma')             // → true 表示被这条通道接走了
agent.cancelQuestion(askId, 'user closed the tab')
```

#### 接法 3：宿主自带 `ask_user` 工具（富 schema）

SDK 内置的 `ask_user` 参数只有一个 `question` 字符串。宿主往往需要更多 —— 带选项的
多选题、走 IPC 的弹窗、自己的富 UI。**直接在 `tools` 里放一个自己的 `ask_user` 即可，
SDK 会包住它而不是替换它**：`description` / `parameters` 原样保留（模型看到的是你那张
schema），`execute` 成为这次提问的送达通道，外面只补一层 `AskRegistry` 登记。

```js
const agent = new Agent({
  /* ... */
  subagents: {},
  tools: [
    // …你的其它工具
    {
      name: 'ask_user',                       // 同名即可，不需要任何 opt-in
      description: '向用户提问，需要用户在若干选项中拍板时使用。',
      parameters: {                           // ← 模型看到的就是这张 schema
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                question: { type: 'string' },
                options: { type: 'array', items: { type: 'string' } },
              },
              required: ['question'],
            },
          },
        },
        required: ['questions'],
      },
      // ctx 带归属：{ agentId, agentName, depth, nodeId, attempt, cwd, signal }
      execute: async (params, ctx) => ipcAskUser(params, ctx.agentName),
    },
  ],
})
```

三点需要知道的：

- **宿主工具在场时不要再挂 `hooks.onAskUser`。** 两者都是"把问题送到用户面前"，SDK 只会
  触发前者（就近的那条通道赢），但两条都写会让你自己的代码看起来像有两个弹窗入口。
- **登记表照常工作。** 提问仍带归属出现在 `pendingQuestions()` 里，`answerQuestion` /
  `cancelQuestion` / `agent_cancel` / `closeSubagents()` 都答得掉它 —— 宿主 UI 被关掉时
  这就是解围通道。登记表的 `question` 字段是从你的参数里提取的一句摘要（`question`，
  或 `questions[].question` 拼接）；你的 `execute` 收到的始终是**原样**参数。
- **子 agent 自动继承同一个通道**（`ask_user` 在 `FLOOR_TOOLS` 里），提问带子 agent 自己的
  归属，不需要你做任何事。

> ⚠️ **不要只配 `subagents` 而不给任何应答通道。** 三条接法一条都没有时，提问会登记进
> `AskRegistry` 后无人送达，而 `ask.timeoutMs` 默认 `null`（永不超时）—— 那次工具调用
> 会**永久挂起**，表象通常是宿主看门狗几分钟后掐断，看起来像网络故障。至少给一条通道，
> 或者设一个 `ask.timeoutMs` 兜底。

提问期间该 agent 状态转 `waiting_input`（在 `agent_status` 里可见），仍占并发槽。
`ask.timeoutMs` 默认 `null`（永不超时）；配置后超时返回"用户未在 N 秒内回答"，由子
agent 自己决定猜默认值还是放弃。

### 产物轨 —— 跨 agent 安全的主方案

`artifact_write` 把产出登记到共享的 `RuntimeHistory` `artifacts` 轨（只追加不覆盖，
历史版本全留），记清楚谁产出了什么、指纹是多少。同 `key` 的最新记录属于**另一个** agent
且本次写入未在 `supersedes` 中显式引用它时：

- `policy: 'warn'`（默认）—— 允许写入，返回一句告警指名上一版的归属，并 emit
  `artifact.conflict`；
- `policy: 'deny'` —— 拒绝写入，返回 owner 与 sha，让模型改 key 或先协调。

这两个值以外的 `policy`（`'DENY'`、拼错的值）在构造时**抛错**，不静默读成 `'warn'` ——
浏览器里这条轨是唯一的跨 agent 护栏，降级掉它而调用方以为自己开了硬拦截，是这里最坏
的失败形态。

```js
const rows = await agent.getArtifacts()                        // 全部
const mine = await agent.getArtifacts({ agentId: 'agt_...' })  // 按 agent 过滤
```

`sha` 是 FNV-1a 32 位（8 位十六进制），零依赖、Node 与浏览器同实现，用途是**变更与冲突
检测，非加密**。

**它是主方案，不是退路。** 目标环境包含浏览器，而浏览器里既没有 git worktree 也没有
`shell_exec`。产物轨（归属记录 + 同 key 跨 agent warn/deny）是唯一跨 Node 与浏览器都
成立、每个 agent 都能用的跨 agent 护栏，这一层的强度就是这套系统跨 agent 安全的实际
上限。同时它**是记账约定，不是强制隔离**：绕过 `artifact_write` 直接改文件的行为框架
检测不到（见"已知限制"）。

### 历史检索

`history_search` / `history_get` 搜的是共享轨上的**原始事件**，所以被
`SummarizingMemory` 压缩掉的内容照样能捞回来（摘要只影响投影时的跳过逻辑，不删原事件）。
这也是子 agent 不必继承父上下文的前提 —— 缺什么自己去捞，而不是一开始就把整个上下文
复制一份。子 agent 的消息只进 `internal` 与 `agent:<id>` 轨，**不进 `model` 轨**，
因此不会污染主 agent 的对话投影。

### 模型别名

```js
subagents: {
  modelAliases: {
    fast: { model: 'deepseek-chat', apiKey: process.env.DEEPSEEK_KEY, url: '...' },
    main: { model: 'gpt-4o' },   // 省略的字段继承父 Agent
  },
}
```

不配置时默认两个别名：`fast` → 父 `Agent` 的 `simpleModel` / `simpleApiKey` /
`simpleUrl` 三件套，`main` → 父的 `model` / `apiKey` / `url`。`agent` / `graph_start`
的 `model` 参数 enum 在工具注入时由别名表的键生成（不写死型号 —— 本 SDK 是多供应商的），
每个别名可独立指定 `apiKey` / `url`，因此快模型可以跨供应商。优先级：调用入参 `model`
> `Agent_Type.model` > 继承父模型。

### worktree 隔离（Node-only 实验特性，已搁置）

> **状态：搁置，不作为推荐的隔离路径。** 实现完整、有测试覆盖、代码保留，但请不要把它
> 当成"怎么防止多个 agent 互相踩"的答案 —— 那个答案是产物轨。
>
> 原因有二。其一，目标环境包含浏览器，那里没有 git worktree；一个在一半目标环境里不
> 存在的机制不能承担隔离主方案。其二，它与 DAG 语义相冲突：一个 DAG 节点是一个子任务、
> 由一个 subagent 执行，若每个 subagent 各自一个 worktree，下游节点看到的是上游动手
> **之前**的仓库状态，据此产生的修改必然与上游错位且不会报错。流水线要成立，下游就必须
> 看得见上游的改动 —— 所以 `agent_graph` / `graph_start` **有意不提供** `isolation`
> 参数，图节点共享工作区是设计决策，不是缺口。
>
> 它仍然适用于一种情形：Node 环境下、经 `agent` 工具直接派发的、彼此独立且不需要看到
> 对方改动的并行任务。

`agent` 工具传 `isolation: 'worktree'` 时，框架 `git worktree add` 一个
`<worktreeBaseDir>/agent-<agentId>` 与 `<branchPrefix><agentId>` 分支。收尾时
`git status --porcelain` 为空则删除 worktree 与分支；非空则保留，并在 `Agent_Result`
里报路径、分支与改动文件数，由主 agent 决定合并还是丢弃。非 git 仓库、`git` 不可用、
或 `worktreeBaseDir` 未被 `.gitignore` 忽略时**软失败**（返回一句"不带 isolation 参数
重试"，而不是炸掉这次派活）。

```js
subagents: {
  isolation: { worktreeBaseDir: '.worktrees', branchPrefix: 'subagent/' },
}
```

工作目录以两种**通告**方式传达给子 agent：写进它首条消息的上下文事实，以及工具执行时的
`ctx.cwd`。**框架不重写工具入参** —— `read_file` / `shell_exec` 是主机提供的，框架无权
改其语义；静默把路径重写进 worktree 会造出"看起来隔离、实际没隔离"的错觉，而那是最坏的
结果，因为主机会信它。

`isolation: 'remote'` 未实现，软失败。

### 宿主侧 API

```js
// 提问路由（见上）
agent.pendingQuestions()
agent.answerQuestion(askId, answer)
agent.cancelQuestion(askId, reason)

// 主动往主 agent 的上下文里塞一条消息 —— 在**下一个 ReAct 轮边界**写进 memory，
// 不是立刻写。后台完成通知、图节点就绪通知、send_message 投递共用这一条队列。
// 没有 run 在跑时入队会发 `run.wakeup`（宿主据此决定要不要开一轮）。
agent.enqueueMessage({ role: 'user', content: '用户补充：优先看 auth 模块' })

// 把积压的待投递通知跑成一轮 —— `run.wakeup` 之后调它。
// 队列空时返回 null 且不发任何请求；这一轮不补回 keep-alive 等待预算。
await agent.followup()           // → string | null

// 产物轨
await agent.getArtifacts()                        // 全部
await agent.getArtifacts({ agentId: 'agt_...' })  // 按 agent 过滤

// 图容器（惰性，起手无图）
agent.subagents.graph          // 当前在用的那张图的 AgentGraph；没有活跃图时为 null
agent.subagents.graphs         // Map<graphId, GraphEntry>，含已关闭的
agent.subagents.newGraph({ label })
agent.subagents.closeGraph(graphId, { reason, disposition })   // disposition 缺省 'keep_running'

// keep-alive 观测
agent.lastKeepAliveTimedOut    // boolean，纯告知用 —— 别拿它做控制流判断（见"后台派发与 keep-alive"）
agent.lastStopReason           // null | 'completed' | 'max_rounds'（取值集合未扩张）

// 退出前
await agent.closeSubagents()
```

`enqueueMessage` 只接受 `role` 为 `'user'` / `'system'` 的消息；`'tool'` 与
`'assistant'` 会被丢弃并 `console.warn` —— 一条没有 `tool_call_id` 的孤儿 tool 消息正是
轮边界注入这套机制要防的破坏，而伪造一轮助手发言会让模型误以为自己说过那句话。非法入参
被丢弃而不抛异常：调用方多是后台通知的 fire-and-forget 路径。

### 跑起来看看

两个可以直接执行的集成入口：

```bash
# 命令行：7 幕跑完既有功能（工具 / Skill / MCP）+ subagent（后台派发 / DAG /
# 产物轨 / 提问路由），末尾对若干关键事实做断言，不成立则非 0 退出
OPENAI_API_KEY=sk-xxx node examples/subagents.js

# 浏览器：服务端 Agent 与浏览器端 Agent 两个页面都带 subagent 面板
npm run build                             # /browser 页面依赖这个 bundle，只需跑一次
OPENAI_API_KEY=sk-xxx node demo/server.js
#   http://localhost:3000/        —— 服务端 Agent（提问走 /questions + /answer 命令式通道）
#   http://localhost:3000/browser —— 浏览器端 Agent（提问走 hooks.onAskUser 弹层，Key 在页面里填）

# 关掉 subagent 系统对比一下（元工具不注入、行为回到旧版本）
SUBAGENTS=0 OPENAI_API_KEY=sk-xxx node demo/server.js
```

demo 默认注册两个演示用 Agent_Type：`explorer`（只读检索，拿 `read_note` + 基础设施
floor）与 `interviewer`（只有 floor，含 `ask_user`）。面板会实时显示每个 subagent 的
状态、每张图的节点与依赖边、以及产物轨；subagent 提问时页面会要求你回答，答案按
`askId` 定向送回提问的那一个 agent。新增的 `/agents`、`/questions`、`/answer` 三个端点
是宿主接法的参考实现。细节见 `demo/README.md`。

### 注意事项
1. **后台 agent 跨 `chat()` 存活。** 它们不随 `chat()` 返回而终止，会一路跑到终态 ——
   因此宿主进程在全部后台 agent settle 之前不会自然退出。
2. **退出前调 `closeSubagents()`。** 它取消全部在跑的 agent、reject 全部待答提问
   （避免悬挂 Promise 卡住进程退出）、清理未改动的 worktree。可重复调用；`reset()` 已
   包含它；未配置 subagents 时是安全空操作。
3. **产物轨是记账约定。** 见上文 —— 它是主方案，但拦不住绕过它的行为。
4. **`hooks` 会转发给每个子 agent。** `beforeToolCall` / `afterToolCall` / `onError`
   必须转发，否则主机的工具管控策略对子 agent 就失效了 —— 这是安全边界，不是便利。
5. **`agent.subagents.graph` 起手是 `null`。** 图容器是惰性的，第一次声明才建图；主机若
   直接读这个 getter（例如自己 `declare()`），要么先 `agent.subagents.newGraph()`，要么
   判空。全部图在 `agent.subagents.graphs` 这张 Map 里，`closeGraph(graphId, { reason,
   disposition })` 是主机侧的关图入口（`disposition` 缺省为 `'keep_running'`）。

### 已知限制

1. **只在 ReAct 策略下生效** —— 类型清单注入、轮边界注入、keep-alive、以及
   `ctx` 的归属字段（`_toolContextExtra`）全都住在 `_reactLoop` / `_reactLoopStream`
   里。`strategy: 'plan_and_execute'` 下这些一概没有：`agent` 工具仍可调用，但模型看不
   到类型清单，后台 agent 的完成通知会滞留到下一次走 `react` 的调用，或只能经事件被主机
   感知。与 skill 清单注入是同一个既有限制。
2. **无沙箱** —— 子 agent 经主机提供的工具执行命令，与 skill 系统同一安全模型。主机须
   用工具供给 + `hooks.beforeToolCall` 自行把关。
3. **产物轨是记账而非强制** —— 一个绕过 `artifact_write`、直接改文件的 subagent，框架
   检测不到。
4. **`ctx.cwd` 是通告，不是保证** —— 主机工具认不认它由主机决定。框架**有意**不重写工具
   入参：静默重写路径会造出"看起来隔离、实际没隔离"的错觉。
5. **`isolation: 'remote'` 未实现** —— 协议与 transport 注册表已就位，但没有非 local
   的 transport 随包发布，需第三方 `registerA2ATransport()`。
6. **保留下来的 worktree 会在 `.git/worktrees/<name>` 留下管理项并逐渐累积** ——
   主机应自行 `git worktree prune`；框架**有意**不做，因为 prune 是仓库级操作，会碰到
   本 SDK 之外的 worktree。
7. **父 memory 没有 `runtimeHistory` 时历史检索退化** —— runtime 自建一条独立
   `RuntimeHistory` 兜底，此时 `history_search` 搜不到父历史，工具结果里会明确说明这一
   点，不假装能搜。
8. **"任务结束了"的判断只在 prompt 里** —— 弃图协议（话题变了 = 任务结束；关一张仍有未
   完成节点的图之前必须先 `ask_user`）由 `AGENT_GRAPH_DESCRIPTION` 与 `graph_close` 的
   描述讲给模型，框架不强制、也无法强制。这是设计边界而不是遗漏：区分"续集"与"新任务"是
   语义判断。
9. **重新激活不自动扩散到下游** —— 失效范围由模型决定，框架只把漏掉的下游摆出来。没被一并
   激活的下游会拿着过期认知继续跑，**并且不报错**：图会在一个已经不成立的答案上报成功。
10. **`agent_status` 的节点表不显示 `generation`** —— 一个正在重跑的节点与首次运行的节点
    在表里长得一样。这个字段在节点快照里（主机读得到），但模型看图的那个窗口看不见它。
11. **`label` 没有唯一性约束** —— `agent_graph({ label })` 取**第一张** open 的同名图，
    所以两张图可以共用一个 label，而第二张就再也无法用 label 命中。
12. **重跑与产物冲突策略的组合** —— 激活刻意不动产物轨（旧记录留着好做对比），因此在
    `artifacts.policy: 'deny'` 下，重跑写同一个 `key` 时若上一代记录属于另一个 agent，
    写入会被拒。这是既有语义，但"重跑 + deny"这个组合是新出现的。
13. **attempt 截止时间是协作式的，不是抢占式的** —— `attemptTimeoutMs`（见"单次 attempt
    的截止时间"）经 abort signal 通知：signal 到得了 `fetch`（挂死的 LLM 请求因此真的
    有界）和 `tool.execute(args, ctx)` 的 `ctx.signal`，但**宿主工具认不认它由宿主决定**
    —— 一个忽略 signal 的工具（典型：不接 signal 的 `child_process.exec`、裸 `await`
    一个永不 settle 的 Promise）仍然无上界，超时只打断 `child.chat()` 的等待，工具自己
    的异步尾巴还在跑。框架**有意不**改成 race `chat()` 的 Promise：赢了 race 会把
    handle 标成 failed、释放并发槽，而子 Agent 还活着继续发遥测、写产物轨 —— 一个框架
    账本上已死、物理上还活着的 agent 比没有超时更坏。宿主侧的对应
    动作是给自己的工具接上 `ctx.signal`。另外 `send_message` 的续跑路径
    （`runtime._resume`）复活已终态 agent 后的那一轮 `chat()` 还没装这张表，只受调用方
    signal 约束 —— `_resume` 不走 attempt 循环，硬套会把"续跑超时"错误地计入
    `maxAttempts`，留待后续版本单独设计。

## 示例与 demo

`examples/` 下每个文件都能直接跑。标注"免 Key"的部分不需要任何 API Key。

| 文件 | 覆盖内容 | 运行 |
|------|---------|------|
| `basic.js` | 最小可用 Agent + 工具调用 | `OPENAI_API_KEY=sk-xxx node examples/basic.js` |
| `deepseek.js` | 多供应商（DeepSeek） | `DEEPSEEK_API_KEY=sk-xxx node examples/deepseek.js` |
| `memory.js` | 三种 Memory 策略 + RuntimeHistory 轨道投影 | `node examples/memory.js`（免 Key 跑示例 1~3） |
| `plan-and-execute.js` | PlanAndExecute 三阶段策略 | `OPENAI_API_KEY=sk-xxx node examples/plan-and-execute.js`（示例 4 免 Key） |
| `mcp.js` | MCP 基础流程 + BASE_TOOLS 运行时 CRUD | `node examples/mcp.js`（免 Key 跑 MCP 流程） |
| `dynamic-mcp.js` | `addTools`/`removeTool`/`getTools` + `load_mcp_server` + 生命周期 | `node examples/dynamic-mcp.js`（免 Key 跑示例 1+2） |
| `mcp-custom-transport.js` | `registerTransport` 注入非内置 transport | `node examples/mcp-custom-transport.js`（免 Key） |
| `websearch-mcp.js` | SearXNG MCP 实时搜索 + 网页抓取 | `node examples/websearch-mcp.js`（需本地 SearXNG） |
| `skills.js` | Skill 三级渐进披露 + `refreshSkills()` | `OPENAI_API_KEY=sk-xxx node examples/skills.js` |
| `subagents.js` | **综合验收用例**：7 幕跑完工具 / Skill / MCP + subagent 四大能力，末尾断言 | `OPENAI_API_KEY=sk-xxx node examples/subagents.js` |
| `reasoning.js` | 思考内容回传 + `reasoningEffort`，与工具链 / 流式 / 子 Agent / plan_and_execute / 压缩同场，末尾断言 | `DEEPSEEK_API_KEY=sk-xxx node examples/reasoning.js` |
| `mcp-config.js` | **综合验收用例**：贴一段 README 配置接入（stdio + OAuth 远程），跑 MCP 全部协议能力（resources / prompts / 进度 / 日志 / tasks / sampling / elicitation / 追加授权 / 会话恢复），与意图识别、子 Agent 同场，末尾断言 | `OPENAI_API_KEY=sk-xxx node examples/mcp-config.js` |

> `examples/subagent-render.js` 是 `subagents.js` 用的终端渲染模块，不是独立入口。

`demo/` 是浏览器侧的集成参考，同时提供服务端 Agent 与浏览器端 Agent 两个页面：

```bash
npm run build                             # /browser 页面依赖这个 bundle
OPENAI_API_KEY=sk-xxx node demo/server.js
#   http://localhost:3000/        —— 服务端 Agent（API Key 不出服务端）
#   http://localhost:3000/browser —— 浏览器端 Agent（Key 在页面里填）
```

常用开关：`SUBAGENTS=0` 关掉 subagent 系统、`SKILLS_DIR=<dir>` 换技能目录、
`DYNAMIC_MCP=1` 开 `load_mcp_server`、`MCP_SERVER_CMD` 系列挂 MCP Server、
`PROVIDER` / `MODEL` / `LLM_URL` 换供应商。完整清单见 `demo/README.md`。

> `demo/` 与 `examples/` 都打**真实供应商**，两边都没有 stub 模型 —— 它们是给接入方的
> 集成参考，一个假 LLM 出现在里面会误导读者。

## License


MIT
