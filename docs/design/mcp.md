# `mcp/` — MCP 客户端集成

> 父文档：[设计说明索引](README.md) · 回到 [AGENTS.md](../../AGENTS.md)

对齐 MCP 规范 **2025-11-25**（向下兼容 2025-06-18 / 2025-03-26 / 2024-11-05）。
**零新增运行时依赖** —— 只用 Node 18+ / 浏览器内置能力（`fetch`、WebCrypto、`child_process`、`http`）；
Node 专属模块一律动态 import，浏览器 bundle 保持干净。

三层入口，按需取用：

| 入口 | 用途 |
|---|---|
| `new Agent({ mcpServers })` | 贴一段配置（`mcpServers` JSON / VS Code `servers` / 整段 README）就能用 |
| `MCPManager` | 多服务端：连接、鉴权、断线重连、工具筛选与审批、资源工具 |
| `createMCPClient(options)` | 单个服务端的完整协议客户端 |

---

## 内部布局

| 文件 | 职责 |
|---|---|
| `mcp/index.js` | `createMCPClient`（含 `transport: 'auto'`）、`finishMcpAuth`、公开导出 |
| `mcp/client.js` | `MCP_Client`：状态机、双向 JSON-RPC、全部协议方法 |
| `mcp/manager.js` | `MCPManager` |
| `mcp/config.js` | `parseMcpConfig`：配置 / README → 连接选项 |
| `mcp/sampling.js` | `createLlmSamplingHandler`：用 Agent 的模型响应 `sampling/createMessage` |
| `mcp/normalize.js` | 工具结果 / 资源内容 → 模型可读形态 |
| `mcp/json-schema.js` | 零依赖 JSON Schema 子集校验（`outputSchema`、elicitation 表单） |
| `mcp/auth/*` | OAuth 2.1 客户端（发现、注册、PKCE、换 token、刷新、追加授权） |
| `mcp/auth-callback.js` | Node：回环回调监听、文件 token 存储 |
| `mcp/transports/{stdio,http,sse}.js` | 三种内置传输；`http-auth.js` 是 HTTP 类共用的头 / 鉴权；`sse-parser.js` 共享 SSE 解析 |
| `mcp/errors.js` | 六个错误类 |
| `mcp/__fixtures__/` | **仅测试用**；`official-server.js` 用官方 SDK 写，是互通测试的参照实现 |

## 客户端（`client.js`）

**双向。** 服务端发来的**请求**（`ping` / `roots/list` / `sampling/createMessage` / `elicitation/create`）
交给处理器并回响应；没有处理器的方法回 `-32601`。握手时声明的能力只来自真实存在的处理器
（`roots`、`sampling`（含 `sampling.tools`）、`elicitation.form` / `elicitation.url`）。
入站 `notifications/cancelled` 中止的是**服务端发给我们的**请求的处理器（两个方向的 id 各自编号），
被取消的请求不回响应。

**出站请求**：每个 `tools/call` 都带 `progressToken`；收到进度时按 `requestTimeoutMs` 重新计时，
总时长受 `maxTotalTimeoutMs`（默认 10 分钟）约束。超时与取消都会发 `notifications/cancelled`。

**协议面**：tools（缓存、分页、命名空间、`outputSchema` 校验）、resources（list / templates / read /
subscribe）、prompts、`completion/complete`、`logging/setLevel` + `notifications/message`、`ping`
（可选心跳 `pingIntervalMs`）、roots（`setRoots` 发变更通知）、tasks（`execution.taskSupport`
为 `required`，或 `optional` 且宿主偏好时以 task 方式调用并轮询 / 等状态通知）、URL 模式
elicitation（`-32042` 时交给宿主，完成后重试；宿主不支持就把链接交给模型转告用户）。
协商到不在 `SUPPORTED_PROTOCOL_VERSIONS` 的版本即断开。

**会话恢复**：Streamable HTTP 会话 404 → 传输抛 `MCP_SESSION_EXPIRED` → 客户端单飞重新握手，
把失败的那条消息重发一次；期间其他消息排队；资源订阅与日志级别随后恢复。

## 传输

- **stdio**：`env` 叠加在继承的环境上（`inheritEnv: false` 时只从安全默认集起步），`null` 值删变量；
  Windows 下 `.cmd` 经 `cmd.exe` 执行；关闭 = 关 stdin → `closeGraceMs` → SIGTERM → `killGraceMs` → SIGKILL。
- **Streamable HTTP**（`http` / `streamable-http`）：会话头、`initialized` 后开独立 GET 流（405 安静放弃）、
  POST 的 SSE 流在响应前断开就带 `Last-Event-ID` 续传（含 2025-11-25 的服务端主动断流 + `retry:`）、
  `close()` 发 `DELETE`。
- **legacy SSE**：等 `event: endpoint` 再 POST，端点必须同源。
- **auto**：先 Streamable HTTP，`initialize` 收到 400 / 404 / 405 再退回 legacy SSE。

HTTP 类的 `headers` 可以是函数（每次请求现取）。

## 鉴权（`auth/` + `transports/http-auth.js`）

传 `authProvider`（`createOAuthProvider()` 或同契约对象）后：每次请求带 Bearer，快过期先刷新；
401，或 403 + `insufficient_scope` 时按 `WWW-Authenticate` 跑一遍 OAuth：

1. RFC 9728 资源元数据（头里的 `resource_metadata` 优先，再按路径 / 根的 well-known）；
2. RFC 8414 / OIDC 发现（路径插入顺序按规范）；没有元数据时退回旧版默认端点；
3. 客户端注册：预注册 → Client ID Metadata Document → RFC 7591 动态注册；
4. 授权码 + PKCE S256 + RFC 8707 `resource`；或 `client_credentials`（机器对机器）；
5. 能静默拿到 token（刷新 / client_credentials）就重试一次；需要用户时抛 `MCPAuthRequiredError`
   （带 `authorizationUrl`），宿主授权后 `finishMcpAuth` / `MCPManager.finishAuth` 用回调换 token。

并发 401 只跑一遍流程（单飞），否则轮换的 refresh token 会互相作废。

需要重新授权但宿主没配回调地址（`oauth.redirectUrl` / `oauth.loopback`）时，抛
`MCPAuthRequiredError`（`reason: 'redirect_url_missing'`），管理器落成 `auth_required`
并给出可操作的错误信息 —— 不能伪装成连接故障（旧行为是传输层关闭连接，上层只看到
`MCPClosedError`）。

## 配置（`config.js`）

见文件头注释：兼容 Claude Desktop / Claude Code / Cursor / Windsurf / Cline / VS Code / Gemini CLI /
opencode 的写法；`${VAR}` / `${VAR:-默认}` / `${env:VAR}` / `${input:id}` / `${workspaceFolder}`；
缺变量抛 `MCPConfigError`（只列名字）；README 占位符给告警。

## 持久化（`auth/storage.js` + `MCPManager`）

凭据存储是一个**三方法契约**，同步异步皆可：

```js
const storage = {
  get(key),            // 没有 → null 或 undefined
  set(key, value),     // value === undefined 表示删除
  delete(key),
  keys(prefix),        // 可选：列出前缀下的键，用于孤儿清理
}
```

实现方的两条硬要求：返回值必须与存储隔离（不能把内部对象直接交出去），值必须是 JSON 可序列化对象。
存储只按字符串键存取，不理解键的结构。

- **键格式**：`MCPManager` 统一为 `mcp:<server 名>:<url>:<记录名>`，记录名见
  `MCP_AUTH_STORAGE_KEYS`：`client`（动态注册结果）、`tokens`（access / refresh token）、
  `verifier`（PKCE）、`state`（授权回调校验）、`discovery`（发现结果缓存）。
- **内置适配器**：`createMemoryAuthStorage`、`createLocalStorageAuthStorage`、
  `createIndexedDBAuthStorage`、`createIpcAuthStorage`（Electron 渲染进程 → 主进程）、
  `createFileAuthStorage`（Node 明文 JSON，0600）、`createSafeStorageAuthStorage`
  （Electron 主进程，`safeStorage` 加密落盘）。系统钥匙串不可用时后者直接抛错，拒绝明文。
- **自证**：自定义实现跑 `runMCPAuthStorageConformance(createStorage)`，覆盖缺省值、往返、
  隔离、`set(undefined)` 删除、幂等删除、`keys(prefix)`。
- **清理**：`removeServer(name)` 默认清掉该服务端的凭据（`purgeCredentials: false` 可保留）；
  `purgeCredentials(name)` 不要求服务端仍在配置里；`pruneCredentials()` 需要存储实现
  `keys()`，删掉 `mcp:` 前缀下不属于任何当前服务端的孤儿键，没有枚举能力时返回
  `{ supported: false }`，不假装清过。`logout(name)` 是同一件事的显式入口。
- **配置本身归宿主**：SDK 不替宿主写设置文件，只提供 `exportServers({ only, redact })`
  （输出可再次交给 `parseMcpConfig` / `importServers` 的 `{ mcpServers }`）与
  `importServers(input)`。占位符在解析时已展开，导出的是实际值；写日志或展示时用
  `redact: true` 打码 env / headers 里名字像凭据的键。

安全边界：贴进来的配置经常**直接带 bearer token**，所以 config 与 token 属同一密级；
浏览器同源多标签页共享 localStorage，轮换型 refresh token 会互相作废 —— 多进程 / 多标签页
场景把读写收拢到 `createIpcAuthStorage`，或给每个标签页不同的 `prefix`。

## 管理器（`manager.js`）

`connectAll()` 并行、互不影响；远程服务端默认带 OAuth provider（没 token 时无副作用）；
`oauth.loopback: true` 时 Node 宿主自动起回调监听；断线指数退避重连；工具按
`includeTools` / `excludeTools` 筛选；`approval.approve` + `policy`（默认 `'destructive'`，
按 annotations 的规范默认值判断）包一层确认；`createResourceTools()` 给模型
`mcp_list_resources` / `mcp_read_resource` / `mcp_get_prompt`；`instructionsNote()` 汇总服务端 `instructions`。

## 与 Agent 的接触面

- `new Agent({ mcpServers, mcp })`：首次 `chat` / `stream` 前懒连接；工具随 `onToolsChanged` 精确替换；
  默认登记为 base tool。三个资源元工具在系统提示里被提到，**必须** `registerBaseTool`（不变量 2）。
- 服务端 `instructions` 与资源工具说明每轮合并进 system 消息（`_withMcpInstructionsNote`，只在 ReAct 路径）。
- `mcp.sampling: true` 用 Agent 的模型响应 sampling（含工具），`mcp.approveSampling` 把关。
- 配置式服务端**跨 `reset()` 保留**；`closeMCPClients()` 同时关闭它们与 `load_mcp_server` 动态挂的。
- `load_mcp_server` 受 `dynamicMCPOpts.allowedCommands` 与 `dynamicMCPOpts.approve` 把关。
- 没配 `mcpServers` 时入口不多 await（既有入口的微任务时序被 telemetry 测试钉住）。

## 不变量

1. 错误类构造函数只收白名单标量；`MCPConfigError` 只记变量**名**，`MCPAuthRequiredError` 的 URL 去掉 query。
2. 鉴权失败（`MCPAuthRequiredError`）只让那一次请求失败，**不**关闭传输。
3. 会话 404 **不**关闭传输，由客户端重新握手；其他非 2xx 才关闭。
4. 入站请求被服务端取消后不回响应；没有处理器的方法一律 `-32601`，绝不静默丢弃。
5. stdio `env` 永远是叠加，不是替换。
6. 互通测试（`interop.test.js`）对的是官方 SDK；改协议行为先让它红再修。

## 相关测试

`mcp/interop.test.js`（对官方 SDK：stdio / Streamable HTTP / SSE / auto / 会话恢复 / 版本协商）、
`mcp/manager.test.js`（管理器、审批、资源工具、重连、`Agent({ mcpServers })`、sampling、动态挂载把关、
凭据清理与配置导出/导入）、`mcp/auth/storage.test.js`（存储契约、各环境适配器、conformance）、
`mcp/config.test.js`、`mcp/sampling.test.js`、`mcp/auth/*.test.js`（OAuth 客户端）、
`demo/mcp-servers/workspace/*.test.js`（示例服务端 + 授权服务器，含本 SDK 客户端的端到端）、
既有的 `mcp/transports/*.test.js`、`runtime-dynamic-mcp.test.js`。
