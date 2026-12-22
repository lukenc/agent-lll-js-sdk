# lll-web-agent Demo 使用指南

这个目录是一个**可交互的完整应用**，用来演示 `lll-web-agent` SDK 跑起来是什么效果。
它和 `examples/`（纯命令行的 API 教程脚本）不同：demo 是一个带网页 UI、遥测面板、
设置抽屉的小产品。

> 想看「怎么调 API」？去 `examples/`。
> 想看「跑起来什么样」？就在这里。

---

## 目录结构

| 文件 / 目录 | 作用 |
|---|---|
| `server.js` | Node HTTP 服务器：提供 `/chat`(SSE 流式)、策略切换、MCP 挂载、遥测指标等接口 |
| `index.html` | **服务端 Agent** 前端：Agent 跑在 server 上，浏览器只做展示，API Key 留在服务端（安全） |
| `browser.html` | **浏览器端 Agent** 前端：Agent 直接跑在浏览器里，API Key 填在页面上（仅开发测试） |
| `skills/` | 内置示例技能（`math-report` 计算报告 + `ancient-poet` 古体诗，后者演示 Level 3 参考文件）；server 找到此目录即自动启用技能系统 |
| `mcp-servers/web-search.js` | 内置搜索 MCP server，搜狗搜索 + 网页抓取，零依赖、免 API Key |
| `mcp-servers/searxng-search.js` | SearXNG MCP server，对接本地 Docker 起的多引擎聚合搜索 |
| `searxng/` | SearXNG 的 Docker 配置（`settings.yml` + 启动说明），见 `searxng/README.md` |

---

## 前置条件

- Node.js >= 18（用到内置 `fetch`）
- 一个 LLM 的 API Key（OpenAI / DeepSeek / 通义千问等任选其一）
- 浏览器端 demo（`/browser`）需要先构建一次 bundle：在仓库根目录运行 `npm run build`
- 页面的 UI 组件（抽屉、开关、按钮等）来自 [Shoelace](https://shoelace.style) 2.20.1，经 jsDelivr CDN 加载，
  打开页面需要能访问 `cdn.jsdelivr.net`。它只是 demo 页面的依赖，SDK 本身仍然零运行时依赖。

---

## 🚀 全功能启动（一次打开所有能力）

想把 demo 的所有功能（服务端 Agent + 浏览器端 Agent + 动态 MCP + 所有 MCP 预设）
一次性跑起来，在**仓库根目录**按下面三步：

```bash
# 1. 构建浏览器 bundle —— 让 /browser 页面可用（只需一次，改了源码才要重建）
npm run build

# 2. （可选）起 SearXNG，解锁质量最好的「🌐 SearXNG 搜索」预设
docker run -d --name searxng-demo -p 8888:8080 \
  -v "$(pwd)/demo/searxng:/etc/searxng" \
  -e "INSTANCE_NAME=lll-demo" searxng/searxng:latest

# 3. 带上动态 MCP 开关 + API Key 启动 server
DYNAMIC_MCP=1 OPENAI_API_KEY=sk-xxx node demo/server.js
```

启动后访问：

- **http://localhost:3000** — 服务端 Agent（流式对话 + 遥测面板 + 策略切换）
- **http://localhost:3000/browser** — 浏览器端 Agent（10 个本地工具 + 设置抽屉里一键挂载 MCP）

这一条命令打开的能力：

- ✅ 服务端 Agent 对话（ReAct / Plan & Execute 两种策略可切换）
- ✅ 浏览器端 Agent（前提：第 1 步已 `npm run build`）
- ✅ 遥测面板：实时事件流 + Run/Session 聚合指标
- ✅ RuntimeHistory 上下文轨道快照：`all` / `visible` / `model` / `artifacts`
- ✅ 设置抽屉里一键挂载 MCP（内置搜索、SearXNG、mock 等预设），并保留 `title` / `icons` / `outputSchema` / `execution.taskSupport` / `annotations`
- ✅ `DYNAMIC_MCP=1` 动态 MCP：LLM 可在对话中自主调用 `load_mcp_server` 加载工具

> 用 DeepSeek：把第 3 步换成 `DYNAMIC_MCP=1 DEEPSEEK_API_KEY=sk-xxx node demo/server.js`。
> 第 2 步可选——不起 SearXNG 也能用「⭐ 内置搜索」预设（零依赖）。

下面是按单项能力拆开的详细说明。

---

## 用法一：服务端 Agent（推荐，API Key 不暴露）

Agent 跑在 Node 服务端，浏览器通过 SSE 接收流式回复。这是接近生产的形态。

```bash
# 在仓库根目录运行
OPENAI_API_KEY=sk-xxx node demo/server.js
```

然后打开 **http://localhost:3000**

你能体验到：

- 流式对话（边生成边显示）
- 内置两个工具：`get_current_time`（查时间）、`calculate`（算数学）
- 右上角「设置」抽屉里切换执行策略：**ReAct**（边想边做，默认）/ **Plan & Execute**（先规划再执行）；
  顶栏下方的摘要只列出和默认值不同的配置，以及服务端已挂载的 MCP / Skill
- 右侧**遥测面板**实时展示 `llm.call` / `tool.call` / `round.*` / `session.*` 事件，
  以及当前 Run 和 Session 的聚合指标（tokens / 耗时 / 调用次数）

试试这些输入：

```
现在几点了？
帮我算一下 (123 + 456) * 789
先告诉我现在时间，再算 2 的 20 次方
```

### 用别的供应商

```bash
# DeepSeek（设了 DEEPSEEK_API_KEY 会自动切到 deepseek-chat）
DEEPSEEK_API_KEY=sk-xxx node demo/server.js

# 显式指定供应商和模型
PROVIDER=openai MODEL=gpt-4o-mini OPENAI_API_KEY=sk-xxx node demo/server.js

# 换端口（默认 3000，被占用时会自动 +1 重试）
PORT=8080 OPENAI_API_KEY=sk-xxx node demo/server.js

# OpenAI Responses 协议（原生 /v1/responses 或兼容网关）
PROVIDER=openai-responses PROTOCOL=openai-responses \
OPENAI_RESPONSES_API_KEY=sk-xxx OPENAI_RESPONSES_MODEL=gpt-4o-mini \
node demo/server.js

# OpenAI Responses 走自定义网关（URL 指向 <gateway>/v1/responses）
PROVIDER=openai-responses PROTOCOL=openai-responses \
OPENAI_RESPONSES_API_KEY=sk-xxx OPENAI_RESPONSES_MODEL=your-model \
LLM_URL=https://your-gateway/v1/responses node demo/server.js
```

Responses 可选环境变量：`OPENAI_RESPONSES_STORE`（`true` / `false`）、
`OPENAI_RESPONSES_INCLUDE`（逗号分隔，如 `reasoning.encrypted_content`）、
`OPENAI_RESPONSES_REASONING_SUMMARY`（`auto` / `concise` / `detailed`）、
`OPENAI_RESPONSES_MAX_TOKENS`、`OPENAI_RESPONSES_VISION`、`OPENAI_RESPONSES_EFFORT`。
服务端设置抽屉与 `/model-config` 也可切换协议并修改这三项 Responses 选项；
浏览器端设置抽屉在协议选 `openai-responses` 时显示同一组 Responses 选项。

---

## 用法二：浏览器端 Agent（Agent 直接跑在前端，完整支持）

Agent 完全跑在浏览器里，演示 SDK 的浏览器打包产物（`dist/lll-web-agent.js`）。

### ⚠️ 关键：必须经 demo server 访问，不能直接双击打开

`browser.html` 里有 `<script src="../dist/lll-web-agent.js">`，并且代码会检测
`location.protocol`。**直接双击用 `file://` 打开**会有两个问题：

1. 找不到 bundle（路径对不上）→ 页面 `LllWebAgent` 未定义，连不上
2. 页面检测到 `file://` 会**禁用 MCP 挂载按钮**，提示你改用 demo server

所以要「完整支持」，必须：先 `npm run build`，再启动 demo server，然后用
**http://localhost:3000/browser** 访问。server 会把 bundle 路径改写成 `/bundle.js`
并提供 `/mcp-*` 代理接口，浏览器端的 MCP 工具就是靠这套代理工作的。

```bash
# 1. 构建浏览器 bundle（只需一次，改了 src/ 才要重建）
npm run build

# 2. 启动 demo server —— 浏览器端的 MCP 工具、bundle 都靠它提供
#    注意：browser 模式的对话 Key 在网页里填，所以这里启动 server 可以不带 LLM Key
node demo/server.js

# 3. 浏览器打开（务必走 http，不要用 file://）
#    http://localhost:3000/browser
```

### 在页面里完整配置 Agent

首次打开会自动弹出右侧的「设置」抽屉，填好后点「连接并应用」：

1. **模型**：供应商（默认通义千问；可选 `openai-responses`）、模型名、**API Key**、线协议（OpenAI Chat / Anthropic Messages / OpenAI Responses）；选 OpenAI Responses 时可展开设置 `store`、`include`、`reasoningSummary`；自定义 API URL 收在「高级」里
2. **执行策略**：ReAct / Plan & Execute
3. **能力开关**：意图识别、ask_user 弹窗、宿主自带 ask_user、技能系统、子 Agent、看图
4. **简单任务模型（可选，折叠）**：单独给意图识别 / 工具筛选 / 记忆摘要用的小模型；留空则复用主模型
5. **MCP Server**：选预设点「挂载」，即时生效，不用重新连接
6. 点「连接并应用」生成 Agent 并订阅遥测

连接后抽屉收起，顶栏下方只留一行摘要：当前模型，加上**和默认值不同**的那几项
（例如「意图识别 关」「看图」「Plan & Execute」）。点摘要里任一项可重新打开抽屉。
非敏感配置存在 localStorage；API Key 只存 sessionStorage，同一标签页刷新会自动重连，关掉标签页即清。

### 浏览器端完整能力清单

- 10 个本地工具：时间、计算、天气、单位换算、随机生成、文本处理、改页面外观、记事本（localStorage）、弹窗、倒计时
- MCP 工具：通过「设置」抽屉的「MCP Server」一节挂载（走服务端代理，见用法三方式 A），挂完热更新到 Agent，不丢对话
- 意图识别 + 工具筛选（sidecar 小模型）
- `ask_user` 交互式追问（真人弹框回答）
- 技能系统（HTTP provider ← `/skill-source`）：Level 1 清单自动注入、`skill` 加载正文、`skill_resource` 读附属文件
- ReAct / Plan & Execute 策略切换
- 遥测面板：实时事件流（含 `reasoning` 思考流）+ Run/Session 聚合指标

试试这些（页面连接后会有完整提示）：

```
北京天气怎么样          # 工具调用
查天气                  # 不说城市 → 触发 ask_user 追问
帮我做点啥              # AMBIGUOUS 意图
先算 100×50，再用这个值生成等长密码，最后存为笔记   # COMPLEX，多步
```

> ⚠️ 浏览器端会把 API Key 暴露在前端，**仅用于开发测试**。
> 生产环境请用「用法一」的服务端代理形态（Key 留在服务端）。

---

## 用法三：挂载 MCP Server（给 Agent 加真实工具）

demo 支持把外部 MCP server 的工具挂到 Agent 上。有四种挂法。

### 方式 A：浏览器端设置抽屉挂载 / 贴配置（最简单）

两种入口都在同一个「MCP Server」小节：

- **一键挂载**：选预设点「挂载」；
- **贴配置**：把 MCP Server README 里的 `mcpServers` 片段（含 `headers` 鉴权，如
  `Authorization: Bearer <token>`）粘进输入框点「接入配置」。远程服务端要 OAuth 时，
  状态条会给出「打开授权页」。
- **让 Agent 自己接**：页面的浏览器端 Agent 带一个 `mcp_connect` 工具——用户贴来一段
  「请配置这个 MCP 服务」的说明时，模型可以按其中的 URL 与请求头直接调用它完成接入，
  无需人工点按钮。

启动 server 后，打开 `/browser` 的「设置」抽屉，在「MCP Server」一节选一个预设点「挂载」。
内置预设：
| 预设 | 说明 | 依赖 |
|---|---|---|
| ⭐ 内置搜索 | 搜狗搜索 + 网页抓取，零依赖、秒启、国内直连 | 无 |
| 🌐 SearXNG | 本地 Docker 多引擎聚合搜索，质量最好 | 需先起 SearXNG（见 `searxng/README.md`） |
| 🔍 open-websearch | 社区多引擎搜索 | 需 `npx` 下载，可能需 Playwright |
| 🧠 sequential-thinking | 官方思维链 MCP 工具 | 需 `npx` |
| 🌐 fetch-mcp | 通用网页抓取 | 需 `npx` |
| 🧪 mock | 仓库自带的 echo / add 测试 server | 无 |

挂载后工具名会自动加命名空间前缀 `mcp__<name>__<tool>`，Agent 立即可用，不丢对话。
注意：浏览器端调用走 `/mcp-call` 代理，**不经过服务端那套审批 / 追加授权**（那套是给服务端
Agent 的对话用的，交互面板在服务端页面）。浏览器端 Agent 自己不想要某个 MCP 工具，用
`hooks.beforeToolCall` 把关，或别把它放进 `tools`。
demo 会把 MCP 官方工具 metadata 一并透传到服务端 Agent 和浏览器端 Agent：UI 可读到
`title` / `icons`，大模型可在工具 description 与系统提示里看到 `outputSchema` 和
`execution.taskSupport` 摘要。

**持久化**：贴进来的服务端配置与 OAuth 凭据会落盘，重启 demo 后自动恢复，不需要重新贴
配置或重新授权。默认位置 `~/.lll-web-agent/demo/mcp-servers.json`（配置，`exportServers`
的输出）与 `~/.lll-web-agent/demo/mcp-auth.json`（token / 动态注册结果，0600），用
`MCP_CONFIG_FILE` / `MCP_AUTH_FILE` 改位置。配置**不放进仓库目录**，因为贴进来的配置经常
直接带 bearer token。`GET /mcp-servers` 返回当前配置（宿主自己存设置时读它）；浏览器页
MCP 小节的「存储自检」按钮会在真实浏览器里跑一遍 localStorage / IndexedDB 的凭据存储
契约测试。

### 方式 B：启动时用环境变量挂载

```bash
# 挂仓库自带的 mock server
MCP_SERVER_CMD="node" \
MCP_SERVER_ARGS="src/mcp/__fixtures__/mock-mcp-server.js" \
MCP_SERVER_NAME="mock" \
OPENAI_API_KEY=sk-xxx node demo/server.js

# 挂社区 filesystem server
MCP_SERVER_CMD="npx" \
MCP_SERVER_ARGS="-y @modelcontextprotocol/server-filesystem /tmp" \
OPENAI_API_KEY=sk-xxx node demo/server.js
```

### 方式 C：让 LLM 在对话中自主加载（动态 MCP）

设 `DYNAMIC_MCP=1`，Agent 工具集会多一个 `load_mcp_server` 元工具，
LLM 能在对话过程中自己决定加载哪个 MCP server。

```bash
DYNAMIC_MCP=1 OPENAI_API_KEY=sk-xxx node demo/server.js
```

然后在对话里说「联网搜一下 MCP 是什么」——LLM 会自己调用 `load_mcp_server`
加载内置搜索 server，再用搜索结果回答。

### 方式 D：贴一段配置（`mcpServers`，推荐）

**把 MCP Server README 里那段配置原样贴进来就行** —— 不用管各家字段写法的差异。
打开任意一个页面的右侧「遥测 → MCP」标签，点「填入示例」或直接粘贴 README，再点「接入」：

- 接受 `{"mcpServers": {...}}`（Claude Desktop / Claude Code / Cursor / Windsurf / Cline）、
  VS Code 的 `{"servers": {...}, "inputs": [...]}`、opencode 的数组式 `command` / `environment`、
  Gemini CLI 的 `httpUrl` / `includeTools`，以及整段 Markdown（从代码块里找配置）；
- `${VAR}` / `${VAR:-默认}` / `${env:VAR}` / `${input:id}` / `${workspaceFolder}` 会展开；
  缺变量会在面板上报出变量名；
- 远程服务端要 OAuth 时，MCP 面板会出现「打开授权页」，点开登录（授权码 + PKCE），
  回来即自动连上；工具需要更高权限（403 `insufficient_scope`）时会再次出现「追加授权」，
  同意后自动重试那次调用；
- 服务端的 `instructions` 会合并进系统提示；`mcp_list_resources` / `mcp_read_resource` /
  `mcp_get_prompt` 让模型读资源和提示词模板；
- 破坏性工具（按官方 annotations：没标只读的）执行前，MCP 面板会出确认卡片；
  服务端发来的表单（elicitation）也会渲染成表单，URL 模式给链接；
- 这些连接由服务端的一个共享 `MCPManager` 持有：切策略 / 新会话重建 Agent 不会断开。

演示用的示例服务端（团队知识库，覆盖 MCP 2025-11-25 的 tools / resources / prompts /
completion / logging / progress / tasks / sampling / elicitation / roots）：

```bash
# 只挂本地 stdio 的那一个
MCP_WORKSPACE=1 OPENAI_API_KEY=sk-xxx node demo/server.js

# 再加上带 OAuth 的远程那一个（示例配置里会出现 workspace-cloud，"打开授权页" 走的是
# 服务端自己的 /mcp-oauth/callback 回调页）
MCP_WORKSPACE=1 MCP_WORKSPACE_AUTH=1 OPENAI_API_KEY=sk-xxx node demo/server.js
```

| 环境变量 | 作用 |
|---|---|
| `MCP_WORKSPACE=1` | 启动示例服务端（随机端口，stdio 与 HTTP 都可用） |
| `MCP_WORKSPACE_AUTH=1` | 示例服务端开启 OAuth；「填入示例」同时带上 `workspace-cloud` |
| `MCP_WORKSPACE_PORT` | 固定示例服务端端口（默认随机） |
| `MCP_SAMPLE_CLOUD=1` | 只把云端服务端放进示例配置（不含 auth 时连上即报错，用于看失败态） |

也可以直接用命令行跑它：`node demo/mcp-servers/workspace-server.js`（stdio）、
`--http [--auth]`（Streamable HTTP / legacy SSE）。

---

## 用法四：技能系统（Skills）

技能（Skill）是一份**命名的指令包**：一个 `SKILL.md`（带 name / description 的
frontmatter + 正文指令），可选带 `references/` `scripts/` `assets/` 等附属文件。
它让你把「怎么做某类任务」的知识沉淀成可复用的模块，通过**三级渐进披露**按需加载，
不会一次性塞满上下文：

- **Level 1（清单）**：SDK 每轮把 `name: description` 列表自动追加到系统提示末尾，
  只占几十 token，让 LLM 知道有哪些技能可用。
- **Level 2（正文）**：LLM 判断某技能匹配当前请求时，调用 `skill` 元工具，
  拿到该技能 `SKILL.md` 的完整正文指令。
- **Level 3（附属文件）**：正文里若指示读取 `references/xxx.md` 等文件，
  服务端 Agent 用 `read_file` 工具读，浏览器端 Agent 用自动注入的 `skill_resource` 工具读。

### 默认即开：找到 `demo/skills` 就启用

server 启动时如果发现 `demo/skills/` 目录存在，就会自动加载其中的技能，无需额外开关：

```bash
OPENAI_API_KEY=sk-xxx node demo/server.js
# 启动日志会打印：Skills: 已加载 2 个技能 (ancient-poet, math-report)
```

内置两个示例技能：

| 技能 | 触发示例 | 演示点 |
|---|---|---|
| `math-report` | 「帮我算一下 12*8 和 (5+3)^2，生成一份计算报告」 | Level 2：正文指导先用 `calculate` 工具再产出 Markdown 报告表 |
| `ancient-poet` | 「写一首关于秋天的七言绝句」 | Level 3：正文让模型先读 `references/formats.md` 格律再作诗 |

换一个技能目录：

```bash
SKILLS_DIR=/path/to/your/skills OPENAI_API_KEY=sk-xxx node demo/server.js
```

### 服务端 Agent（`/`）

技能在 server 端用 local provider（`{ type: 'local', dir: SKILLS_DIR }`）加载，
Level 3 走 server 注入的、限定在 `SKILLS_DIR` 内的 `read_file` 工具。顶栏下方的
摘要会显示「Skill · N 个」，「设置」抽屉的只读区列出技能清单。

### 浏览器端 Agent（`/browser`）

浏览器无法直接读服务端文件系统，所以走 **HTTP provider**：Agent 配置
`{ type: 'http', baseUrl: '/skill-source' }`，由 server 的 `/skill-source/*` 接口
按技能 provider 的 wire 协议提供技能清单与文件；Level 3 由 SDK 自动注入的
`skill_resource` 工具再发一次 `GET /skill-source/skills/<name>/<path>` 读取。

「设置」抽屉里有「**技能系统**」开关（默认开启，开关下方列出可用技能）。
开启并「连接并应用」后，说出匹配请求即可触发。注意 `file://` 直接打开时技能系统不可用
（依赖 server 的 `/skill-source`），必须经 `http://localhost:3000/browser` 访问。

> `disable-model-invocation: true` 的技能不会出现在 Level 1 清单里，也不能被 `skill`
> 工具加载，只能由代码 `agent.skills.get(name)` 主动取用——适合放不想让模型自发触发的内部流程。
> `examples/skills/` 里的 `internal-notes` 演示了这一点。

---


## 服务端接口速查（给想二次开发的人）

### RuntimeHistory 与上下文轨道

demo 会在每轮对话结束后展示当前 Agent 的 RuntimeHistory 轨道快照，帮助你区分：

| 轨道 | demo 中的用途 |
|---|---|
| `all` | 完整事件事实源，包含 system / user / assistant / tool / artifact |
| `visible` | 适合展示给用户看的消息投影 |
| `model` | 下一轮会进入模型上下文的消息投影 |
| `artifacts` | Plan & Execute 的计划、步骤结果、最终产物 |

服务端 demo 也提供 `GET /context`，返回同一份快照：

```json
{
  "counts": { "all": 6, "visible": 2, "model": 4, "artifacts": 0 },
  "tracks": { "all": [], "visible": [], "model": [], "artifacts": [] }
}
```

浏览器端 demo 不经过 server 读取上下文，而是直接调用本地 `agent.getHistory('all')`、`agent.getHistory('visible')`、`agent.getHistory('model')` 和 `agent.getArtifacts()`。

`server.js` 暴露的 HTTP 接口：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/` | 服务端 Agent 页面（index.html） |
| GET | `/browser` | 浏览器端 Agent 页面（browser.html） |
| GET | `/bundle.js` | 浏览器端用的 SDK 打包产物 |
| POST | `/chat` | SSE 流式对话，body `{ message }` |
| POST | `/reset` | 重置会话历史 |
| GET/POST | `/strategy` | 查询 / 切换执行策略（react / plan_and_execute） |
| GET | `/metrics` | 当前 Run 和 Session 的聚合指标 |
| GET | `/context` | 当前 RuntimeHistory 轨道快照 |
| GET | `/mcp-status` | MCP 状态：面板挂载的 server、配置式（`MCPManager`）的每个 server 及状态、待处理交互、预设清单 |
| POST | `/mcp-config` | 贴配置接入，body `{ config }`（字符串或对象）；返回 `{ added, status, warnings }` 或 `{ error, variables }` |
| GET | `/mcp-sample-config` | 一段可直接贴的 README 示例 |
| GET | `/mcp-interactions` | 待用户处理的交互：elicitation 表单 / URL、破坏性工具确认 |
| POST | `/mcp-respond` | 回答一个交互，body `{ id, approved }` 或 `{ id, action, content }` |
| POST | `/mcp-remove` | 移除贴配置接入的服务端，body `{ name }`（不传则全部移除） |
| GET | `/mcp-oauth/callback` | OAuth 回调页（`redirect_uri`）；按 `state` 路由到对应服务端 |
| GET | `/mcp-status`（旧字段） | 仍包含 `connections` / `presets`，兼容原有前端与脚本 |
| POST | `/mcp-connect` | 挂载 MCP server，body `{ preset }` 或完整 spec |
| POST | `/mcp-disconnect` | 卸载 MCP server，body `{ name }`（不传则全卸） |
| GET | `/mcp-tools` | 列出所有已挂载 MCP 工具（含 title/icons/outputSchema/execution/annotations/modelDescription，供浏览器端代理调用） |
| POST | `/mcp-call` | 代理执行某个 MCP 工具，body `{ name, arguments }` |
| GET | `/skills-status` | 技能系统状态：`{ enabled, dir, count, skills:[{name,description,version,files,hidden}] }` |
| GET | `/skill-source/manifest.json` | HTTP SkillProvider 清单（供浏览器端 Agent 加载技能） |
| GET | `/skill-source/skills/<name>/<relPath>` | 读取某技能的附属文件（Level 3，带路径穿越防护） |
| GET | `/agents` | Subagent 快照：agent 列表、每张图的节点、产物轨、待答提问 |
| GET | `/questions` | 只取待答提问（面板高频轮询用） |
| POST | `/answer` | 定向回答一个提问，body `{ askId, answer }` 或 `{ askId, cancel: true, reason }` |

---

## 用法四：Subagent（派活给子 agent / DAG 编排）

默认**开启**（`SUBAGENTS=0` 关闭）。开启后服务端 Agent 会带上 12 个元工具
（`agent` / `agent_status` / `agent_cancel` / `agent_graph` / `graph_start` /
`graph_close` / `graph_reactivate` / `send_message` / `artifact_write` /
`artifact_list` / `history_search` / `history_get`），以及两个演示用的
Agent_Type：

| 类型 | 能做什么 | 拿到的工具 |
|---|---|---|
| `explorer` | 只读检索：读项目笔记、汇报事实 | `read_note` + 基础设施 floor |
| `interviewer` | 替编排者向用户问一个具体问题 | 只有 floor（含 `ask_user`） |

> 窄类型不需要把 `artifact_write` / `history_search` / `ask_user` 写进 `tools` ——
> 它们是框架保证带上的 floor（与父 agent 实际拥有的工具取交集）。

右侧面板会实时显示每个 subagent 的状态、每张图的节点与依赖、以及产物轨。
subagent 通过 `ask_user` 提问时，页面底部会弹出黄色横幅，回答按 `askId` 定向送回
提问的那一个 agent（所以多个 agent 同时提问也不会串）。

服务端用的是**命令式提问通道**（`agent.pendingQuestions()` / `agent.answerQuestion()`），
不是 `hooks.onAskUser` —— HTTP 服务端不需要在某个请求上下文里 `await` 一个几分钟后
才有的回答。浏览器端 demo 相反，用的是 hook + 弹层（签名已扩展为
`onAskUser(question, meta)`，`meta.agentName` 会显示在弹层标题里）。

**「新会话」会重建 Agent**，而不是只 `reset()`：`AgentRegistry` 按 `retainCompleted`
保留已完成的 handle（设计如此，`send_message` 还能唤醒它们），只 reset 的话面板里会
挂着上一轮那批 agent。

### 事件带归属，攒成 UI 状态是主机的活

`runner._forwardTelemetry` 把每个 subagent 的 `llm.call` / `tool.call` /
`round.start` / `round.end` 转发到**父 agent 的同一条总线**上，并补上 `agentId`、
`agentName` 与 `parentAgentId`（后者是做深度感知的归属 UI 时需要的那个字段）。
主 agent 自己发的事件不带这些字段 —— 所以归属规则只有一条：

```js
const owner = payload.agentId ?? 'main'
```

但框架**刻意不缓存**"某个 agent 都调过哪些工具"：`AgentHandle` 只记 `metrics`
聚合数。要在界面上画出工具流水，主机必须自己从事件流攒一份账。两个 demo 页面各
示范了一遍：

- 服务端页：`demo/lib/activity.js`（有单测），`/agents` 响应里每个 agent 带
  `activity: { rounds, tools, truncated }`
- 浏览器页：同一份逻辑的内联副本（单文件页面没有模块加载器，import 不进来）

两处都有上限（每个 agent 最多 20 条工具流水、最多 50 个 agent），因为一个跑飞的
agent 可能调几百次工具，无界数组会把内存和响应体一起撑爆。

---

## 思考型模型（思考内容 / 思考强度）

思考型模型（如 DeepSeek 的默认模型 `deepseek-flash`）返回的思维链会在两侧页面上以「思考 ·」块显示，
SDK 自动把它带回后续请求，不需要配置。思考强度（`reasoning_effort`）可以这样设：

| 位置 | 用法 |
|---|---|
| 环境变量 `REASONING_EFFORT` | 服务端 Agent 的初始值，如 `REASONING_EFFORT=high DEEPSEEK_API_KEY=sk-xxx node demo/server.js`；不设则不发送 |
| `/` 设置抽屉「思考强度」 | 随时改，下一条消息生效，**不清空对话**（服务端 `POST /reasoning` 直接改 `agent.reasoningEffort`） |
| `/browser` 设置抽屉「思考强度」 | 「连接并应用」时作为 `reasoningEffort` 传给浏览器端 Agent |

取值各家不同（DeepSeek `low`/`high`/`max`、OpenAI `none`…`xhigh`、Kimi K3 `low`/`high`/`max`），
选了供应商不支持的值，下一条消息会收到供应商的报错。

---

## 上下文控制（窗口 / 压缩 / 输出预留）

SDK 默认开启。设计说明见 [`docs/design/context-control.md`](../docs/design/context-control.md)。

| 环境变量 | 作用 |
|---|---|
| `CONTEXT_WINDOW` | 窗口大小（token）；不设则查 SDK 模型注册表，查不到回退 128000 |
| `CONTEXT_THRESHOLD` | 压缩触发点：带小数点按比例（`0.8`），否则按绝对 token 数（`2500`）；不设默认 0.8 |
| `CONTEXT_COMPACTION=0` | 关闭摘要；超窗时只裁剪，请求照常发出 |
| `CONTEXT_MAX_OUTPUT` | 输出预留；**设了才会**作为 `max_tokens` 发给供应商 |
| `CONTEXT_RETAIN` | 摘要后原样保留的最近尾巴（token）；默认 messageBudget 的 16% |

小窗口演示压缩（发几段长材料后聊天区会出现「🗜 上下文压缩」）：

```bash
CONTEXT_WINDOW=24000 CONTEXT_THRESHOLD=9000 CONTEXT_RETAIN=1500 node demo/server.js
```

阈值要明显高于「系统提示 + 工具」的固定开销（本 demo 开着子 Agent 时约 6000 token）。
阈值比固定开销还低时每轮都会尝试压缩、却没有可压的历史 —— SDK 会在每次 run 内退避，但演示看不到效果。

浏览器端 `/browser` 在设置抽屉里有「上下文压缩」开关与「上下文窗口」输入框，效果相同。

---

## 试试这些话术

启动后（`OPENAI_API_KEY=sk-xxx node demo/server.js`）在页面里输入：

| 说 | 会走到 |
|---|---|
| 现在几点 / 算一下 (17+25)*3 | 普通工具调用 |
| 用一个 explorer 在后台调研这个仓库的错误处理约定 | 后台 subagent + keep-alive + 轮边界注入 |
| 用 agent_graph 声明一张依赖图：并行统计模块清单和变更记录，第三个节点汇总 | DAG：两个 auto 上游 + 一个 confirm 闸门 → `graph_start` → `graph_close` |
| 用 artifact_list 把产物列出来 | 产物轨 |
| 派一个 interviewer 问我发布窗口定在什么时候 | 提问路由（服务端横幅 / 浏览器端弹层） |
| 北京天气怎么样、帮我记一条笔记… | `/browser` 那 10 个工具（既有能力） |

同一套集成也有一个纯命令行的版本：

```bash
OPENAI_API_KEY=sk-xxx node examples/subagents.js
```

7 幕跑完既有功能（工具 / Skill / MCP）与 subagent（后台派发 / DAG / 产物轨 / 提问路由），
末尾对若干关键事实做断言，任一条不成立以非 0 退出 —— 可以直接当回归脚本用。

---

## 常见问题

**打开 `/browser` 报「bundle 未构建」**
先在仓库根目录运行 `npm run build` 生成 `dist/lll-web-agent.js`。

**`/chat` 不工作 / 提示没有 API Key**
服务端 Agent 需要 `OPENAI_API_KEY`、`DEEPSEEK_API_KEY`、`ANTHROPIC_API_KEY` 或
`OPENAI_RESPONSES_API_KEY` 之一。浏览器端 Agent（`/browser`）不受影响，Key 在页面里填。
用 OpenAI 兼容的代理/聚合服务时，服务端设 `LLM_URL=https://.../v1/chat/completions`
（OpenAI Responses 协议则设 `PROTOCOL=openai-responses` 且
`LLM_URL=https://.../v1/responses`），浏览器端填页面上的「自定义 API URL」并选择对应协议。

**端口 3000 被占用**
server 会自动尝试 3001、3002……最多试 10 次。也可以用 `PORT=8080` 指定。

**SearXNG 预设挂载失败**
需要先用 Docker 起 SearXNG 实例，详见 `searxng/README.md`。

**MCP server 是用 npx 的预设，第一次很慢**
`npx -y` 首次会下载包，可能 10–30 秒，属正常现象。


## 后台任务跨轮通知

Node 和浏览器 demo 使用 `keepAlive: false`。父轮次先返回，后台完成通知到达后自动调用同一个 Agent 的 `followup()`：Node 页面从 `/agents.pendingMessages` 发现通知，经 `/chat` 的 `followup` 请求续跑；浏览器页面订阅 `run.wakeup`。发送中不会并发开启续跑。Node 页面的新会话会取消旧子任务；浏览器重新“连接”会替换 Agent，不会把旧任务迁移到新实例，因此后台任务未结束时应保留当前连接。

Node 侧可用 `SUBAGENT_ATTEMPT_TIMEOUT_MS` 配置单次子任务截止时间，默认 600000ms。超时与失败通知沿相同通道到达页面，不把后台任务伪装成已取消。

本地复现（两个终端，不需要真实密钥）：

```sh
node examples/support/background-fixture.js
PORT=4320 PROVIDER=openai LLM_API_KEY=fixture MODEL=fixture LLM_URL=http://127.0.0.1:4319/v1/chat/completions SUBAGENT_ATTEMPT_TIMEOUT_MS=1000 node demo/server.js
```

在 `http://127.0.0.1:4320/` 发送“后台回归”，观察先确认派发、稍后自动回复 42；再发“上一轮结果是多少”验证记忆。发送“超时回归”验证失败通知。`/browser` 使用相同 URL、模型 fixture、占位密钥 fixture，保持意图识别与 Subagent 开启，可验证工具调用、产物和自动续跑。此服务只脚本化模型响应，不替代实模型验收。
