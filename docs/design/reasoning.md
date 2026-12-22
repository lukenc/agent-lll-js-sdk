# 思考型模型：思考内容回传与 reasoning_effort

实现：`src/reasoning.js`。接线：`agent.js`（两条 ReAct 循环 + 三处请求体构建）、
`plan-and-execute.js`（`_callLlm` + 步内循环）、`llm-client.js`（流式收集）、
`memory-policy.js`（计价）、`agents/models.js` + `agents/runner.js`（子 Agent 继承）。

## 为什么要回传

思考型模型在 OpenAI 兼容接口上把思维链放在 assistant 消息的**非标准**字段里。旧实现落盘
assistant 时只取 `content` / `tool_calls`，这个字段被丢了。各家对"后续请求要不要带回"的要求
不同（2026-10 的文档）：

| 供应商 | 要求 | 缺失后果 |
|---|---|---|
| DeepSeek（`deepseek-flash` / `deepseek-v4-pro`，默认开思考） | 请求带 `tools` 时，**所有**历史 assistant 都要带回，不论那一轮有没有调工具 | HTTP 400 `The reasoning_content in the thinking mode must be passed back to the API.` |
| MiMo（默认开思考） | 带 `tool_calls` 的历史 assistant 必须带回 | HTTP 400 |
| Kimi K3 | 跨轮与工具循环内都要带回 | 社区报告为 400 |
| Qwen（`preserve_thinking` 模型）、智谱（工具循环内） | 文档要求带回 | 不报错，效果变差 |
| OpenAI、Grok | Chat Completions 不返回可回传的思考文本 | 不涉及 |

所以 SDK 的立场是"供应商给了什么就原样还回去"，不按供应商名分支。

## 两个字段名

| 字段 | 谁在用 |
|---|---|
| `reasoning_content` | DeepSeek、Kimi、MiMo、Qwen（DashScope）、GLM、Grok |
| `reasoning` | OpenRouter、vLLM 0.10+、Groq、Ollama 等 |

`REASONING_FIELDS = ['reasoning_content', 'reasoning']`，两个都认，**按原名保存、按原名带回**，
不在两者之间改名：认 `reasoning` 的服务不一定认 `reasoning_content`，反之亦然。两个同时出现时
（迁移期的 vLLM 会重复给同一段）两个都存、都带回。只认字符串值 —— 别处的 `reasoning` 可能是对象
（如 Responses API 的 `{ effort }`），那不是思考文本。

SDK 内部读思考文本一律经 `reasoningText(message)`（计价、示例统计），不关心字段名；它也从
`src/index.js` 导出，宿主读 memory 展示思考内容时用它。

OpenRouter 另有结构化的 `reasoning_details`（带加密签名），不在本次范围。

## 保存：只存供应商真的给了的

`withReasoning(entry, message)`：响应消息上有**字符串**思考字段（含空串）才挂到 memory 条目上；
没有或为 `null` 就不挂。因此不走思考的会话，memory 与请求体逐字节不变（与多模态不变量 31 同一立场）。

流式路径由 `llm-client.js` 按字段名分别累积（`collected.reasoning: Map<field, text>`），重建时
原样还原。只要流里出现过该字段的字符串值就有一项，只出现过空串时也重建出 `''` —— 模型可能不经
思考直接发起工具调用，那条消息上字段的**存在**本身就是要还回去的东西。`reasoning` 事件每个 chunk
最多吐一次（两个字段都带时取 `reasoning_content`），消费方不会看到重复文本。

## 出站补齐：只作用于副本

`fillReasoningEcho(messages)` 是写请求体前的最后一步（在 `toWireMessages` 之外再包一层）：
会话里只要有一条 assistant 带思考字段，就给缺字段的 assistant(tool_calls) 补 `''`，补的字段名取
会话里出现过的那个（两个都出现过就都补）。覆盖的场景是"同一会话里某次工具调用的响应恰好没带这个
字段"（Hermes Agent 在 DeepSeek V4 上踩过：这种消息落盘后整个会话都会被 400 拒绝）。

- 会话里没有任何思考内容 ⇒ 返回同一引用，什么都不做。
- 只补 `tool_calls` 消息。没有工具调用的 assistant（含 `[max rounds exceeded]`、
  plan_and_execute 写回 memory 的汇总）不补 —— 已知的 400 都指向工具调用消息。
- memory 永远保存供应商原样返回的内容。

## 计价

`estimateMessageTokens` 把思考文本（`reasoningText`）按 `chars / 4` 计入，两个字段同时出现时按
一份计。没有思考字段的消息计价不变，9-token 校准锚（不变量 5）不受影响。

这是**保守**估计：DeepSeek 只在请求带 `tools` 时把历史思考拼进上下文，Qwen / 智谱默认在服务端
丢弃历史思考 —— 这些情况下估算会偏高，压缩会早一点触发。反过来低估会让 DeepSeek 的工具会话
撞窗口，所以选高估。usage 锚定的守恒检查（不变量 7）会在真实用量低于估算时丢弃锚、回退到估算。

摘要只读 `content`（`contentText`），思考内容不进摘要。

## reasoning_effort

- `Agent({ reasoningEffort })`：只在配置了非空字符串时，作为顶层 `reasoning_effort` 发给**主模型**
  （ContextManager 首轮、`_buildSimpleBody` 后续轮、plan_and_execute 的 planner / step / replan /
  synthesizer）。sidecar（意图识别、摘要、skill 过滤）不发 —— 它们走简单任务模型，取值集合可能不同。
- 只校验形状（非空字符串，构造期抛 `TypeError`），不校验取值：OpenAI 的 `xhigh`、DeepSeek 的
  `max`、DeepSeek 接受的 `ultra` 互不相容，按任何一家的枚举拦截都会误杀另一家。取值是否合法由供应商
  在 HTTP 层回答。
- `agent.reasoningEffort` 每次请求现读，宿主可在会话中途改；设成 `null` / `''` 停止发送。
- 子 Agent：别名显式声明 `reasoningEffort` 优先（`null` = 不发）；否则只有解析出的模型与端点都同父级
  时才继承父级的值，并且是在**派生那一刻**读父级。换了模型就不发 —— 照抄父级的值可能被另一家拒绝。
- 不进 `headerFingerprint`：它不改变 prompt token。

## 已知限制

- 恒发 `temperature` 与部分思考模型冲突（Kimi 固定温度、OpenAI 推理模型只接受默认值），不在本次范围。
- OpenAI gpt-5.4+ 在 Chat Completions 上同时用工具与推理会 400，需要 `reasoningEffort: 'none'`
  或改走 Responses API。

## 相关测试

- `src/reasoning.test.js` —— helper 语义（两种字段名、原名保存、补齐取会话字段名）、非流式 / 流式
  落盘与回传、跨轮回传、出站补齐、无思考内容时逐字节不变、`reasoning_effort` 的发送范围与运行时修改、
  plan_and_execute、子 Agent 继承。
- `examples/reasoning.js` —— 打真实供应商的 8 幕混合用例。
