# `plugins/` — 插件系统

> 父文档：[设计说明索引](README.md) · 回到 [AGENTS.md](../../AGENTS.md)

一个插件是**一个目录**：清单 + 按约定摆放的组件。SDK 负责解析、安装、把组件接进
现有子系统，以及卸载时把接进去的东西原样摘掉。

**可移植优先**：插件包的核心部分只使用跨客户端通用的格式（`plugin.json`、`skills/`、
`mcp.json`、`hooks/hooks.json`）。我们自己的扩展（进程内 JS 工具、JS 钩子函数）放在
反向域名命名空间里，不污染核心。因此同一个包在别的客户端里仍能正常工作，只是那些
客户端看不见我们的扩展。

**零新增运行时依赖**：解析、缓存、安装都只用 Node 18+ 内置；Node-only 的部分动态 import。

---

## 目标与非目标

**目标**

- 一个目录即可分发：`plugin.json` + 组件，拷贝即用，没有安装脚本。
- 组件映射到已有子系统：skill → `SkillRegistry`，MCP → `MCPManager`，子 Agent 类型 →
  `registerAgentType`，钩子 → 新的链式钩子层，JS 工具 → `addTools`。
- 安装来源可扩展：本地目录、HTTP 包、git、`marketplace.json` 索引。
- 启用状态与缓存可持久化，装一次、多次会话复用。
- 卸载 = 撤销：插件注册过的每一样东西都有对应撤销动作。

**非目标**

- 不做沙箱。插件是可信代码，与宿主同权限。见"安全边界"。
- 不做插件市场托管。SDK 只读索引，不提供商店。
- 不做版本解析算法与自动更新调度。宿主决定何时刷新。
- 不兼容各组件的私有运行时语义，只兼容它们的**文件格式**。

---

## 包格式

### 清单

按以下顺序找第一个存在的清单，命中即用：

| 顺序 | 路径 | 格式 |
|---|---|---|
| 1 | `plugin.json` | 可移植清单；仅在声明 `$schema` 为 Agent Plugins 时才算数 |
| 2 | `.codex-plugin/plugin.json` | 同名组件的兼容清单 |
| 3 | `.claude-plugin/plugin.json` | 同名组件的兼容清单 |

清单字段只认白名单，未知的顶层键**忽略并 warn**（不是报错——别人的清单里总有我们不认的字段）。

必需字段只有一个：`name`（小写字母、数字、`.`、`-`，≤64 字符）。它同时是命名空间前缀。

其余可用字段：`version`、`description`、`author`、`homepage`、`repository`、`license`、
`keywords`、`extensions`，以及各组件路径键（`skills`、`mcpServers`、`hooks`、`agents`、
`commands`）。路径一律相对插件根、必须以 `./` 开头、不得逃出根目录；不满足即该组件不加载。

### 目录约定

| 组件 | 默认位置 | 清单键的作用 |
|---|---|---|
| skills | `skills/<name>/SKILL.md` | **追加**扫描目录 |
| commands | `commands/*.md` | 视同单文件 skill（`commands/x.md` → skill `x`） |
| agents | `agents/*.md` | 替换默认目录 |
| hooks | `hooks/hooks.json` | **合并** |
| MCP | `mcp.json`（兼容 `.mcp.json`） | **合并**；同名后声明者覆盖 |
| JS 工具 | `extensions["<反向域名>"].tools` | 仅我们的客户端读取 |

没有 `skills/` 也没有 `skills` 键时，根目录的单个 `SKILL.md` 算一个 skill。

### 我们自己的扩展

清单的 `extensions` 键下放我们的命名空间：

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "ppt",
  "version": "1.2.0",
  "skills": ["./skills"],
  "mcpServers": { "ppt": { "command": "node", "args": ["./mcp-server.js"] } },
  "extensions": {
    "cn.unipus.lll": {
      "tools": "./tools.js",
      "hooks": "./hooks.js"
    }
  }
}
```

- `tools`：模块默认导出 `Tool_Def[]`（`defineTool` 的形状）。浏览器可用。
- `hooks`：模块默认导出 JS 钩子，见"钩子"。

别的客户端读到 `extensions` 不认识 `cn.unipus.lll` 就跳过，包本身仍然可用。

---

## 组件 → 子系统

| 组件 | 接入方式 | 撤销 |
|---|---|---|
| skill | 每个插件目录一个 local provider，`SkillRegistry.addProvider()` | 移除该 provider 及其条目 |
| 工具 | `addTools(tools, { asBaseTool: true })` | `removeTool(name)` 逐个 |
| MCP | `MCPManager.addServers(config)`，server 名加插件前缀 | `removeServer(key)` |
| agent 类型 | `registerAgentType({ name: '<plugin>:<type>', ... })` | `unregisterAgentType(name)` |
| 钩子 | 挂到链式钩子层，带插件归属 | 按归属摘除 |

插件卸载按**相反顺序**执行撤销。任何一个撤销失败只 warn，不阻断其余撤销。

### skill 名

插件 skill 注册为 `<plugin>:<skill>`。`SkillRegistry` 的 `NAME_RE` 目前不接受 `:`，
需要为插件来源放开（只放开冒号，且仍限 ≤64 字符、分段各自满足小写规则）。
插件内部声明的 skill 名冲突时，后加载者 warn + skip（与现有 first-wins 一致）。

### MCP 服务端名

插件提供的 server 键注册为 `<plugin>__<server>`，于是工具名沿用现有命名空间规则：

```
mcp__<plugin>__<server>__<tool>
```

超长时按现有 `mcp/namespace.js` 的 `assignUniqueNames` 截断并加后缀。若与宿主自带的
server 同名（双击下划线），宿主优先，插件侧 warn 并跳过该 server。

---

## 钩子

### 两种形态

1. **`hooks/hooks.json`** — 跨客户端通用。命令通过 stdin 收 JSON、stdout 回 JSON。
   只在 Node 与 Electron 主进程可用；浏览器里跳过并上报 `unsupported`。
2. **JS 钩子**（`extensions["<ns>"].hooks`）— 我们自己的形态，函数直接跑在进程内，
   浏览器可用。两者可以并存。

### 执行协议

命令钩子的输入：

```json
{ "session_id": "…", "cwd": "…", "hook_event_name": "PreToolUse",
  "tool_name": "write_file", "tool_input": { } }
```

输出（可选）：`{ "hookSpecificOutput": { "permissionDecision": "deny", "permissionDecisionReason": "…" } }`。
退出码 2 且 stderr 非空，等同 `deny` 并以其文本为理由；其余非零退出码记 warn 后放行。

### 事件

v1 支持与现有调用点直接对应的四个事件：

| 事件 | 触发点 | 可否阻断 |
|---|---|---|
| `SessionStart` | 首次 `chat()` / `stream()` 前的插件激活 | 否 |
| `UserPromptSubmit` | 用户消息进入管线前 | 是（`deny` 则本轮不执行，把理由回给宿主） |
| `PreToolUse` | 工具执行前 | 是 |
| `PostToolUse` | 工具执行后、写 memory 前 | 否 |

`SessionEnd`、`Stop`、`SubagentStart` / `SubagentStop`、`PreCompact` / `PostCompact`
留到后续版本。

### 链式语义

现在 `hooks.beforeToolCall` 是**单槽位**，后挂的覆盖先挂的。插件需要多来源同时挂钩，改为链：

- 宿主钩子在链首，插件按启用顺序其后；每个钩子收到的入参与单槽位版一致。
- `PreToolUse` **单向拒绝**：任一环节 deny，后续环节不再执行，调用被拒。
  与现有 `beforeToolCall` 返回 `false` 的语义一致，且不可被后来的插件翻回 `allow`。
- `PostToolUse` 全部执行，忽略返回值。
- 钩子抛异常 = warn 后跳过，绝不让插件错误打断宿主的一轮对话。

### 已存在的缺口

`strategy: 'plan_and_execute'` 的工具执行路径（`src/plan-and-execute.js`）**不经过任何钩子**。
这是既有缺陷，插件上线前必须修：否则同一条 `PreToolUse` 策略在这条路径上完全失效。
修法是在该路径的工具执行处调用同一套链式 `PreToolUse` / `PostToolUse`。

---

## 工具可见性

v1：插件工具**全量进入工具集**，与生态主流一致。13 个工具也就是 13 份 schema。

延迟加载（工具定义默认不进上下文、模型按需检索）不放进 v1。它需要配套的工具检索
机制，与现有 `tool-filter` 的意图过滤是两件事，混在一起会让两条裁剪路径互相打架。
留作后续，接口上先不承诺。

---

## 安装、缓存与状态

### 来源

`PluginSource` 契约：`list()` 给出可选插件，`fetch(name, version)` 取回文件束。

| 类型 | 环境 | 说明 |
|---|---|---|
| `local` | Node | 目录或 `.json` 索引 |
| `http` | Node + 浏览器 | 单个包 tar/zip 或 manifest + 文件树 |
| `marketplace` | Node + 浏览器 | 读 `marketplace.json`，条目指向上述来源 |
| `git` | Node | 调用 `git` CLI 浅克隆，取子目录 |

来源类型可注册，保留名不可覆盖（与 transport / provider 同一策略）。

### 缓存

```
<pluginsRoot>/<plugin>/<version>/     解包后的插件目录
<pluginsRoot>/state.json              启用状态
```

`pluginsRoot` 默认 `~/.lll-agent/plugins`（Node）或 IndexedDB（浏览器），宿主可覆盖。
版本取清单 `version`，没有则用来源给出的摘要。

### 状态

```json
{ "version": 1,
  "plugins": { "ppt@acme": { "version": "1.2.0", "enabled": true, "installedAt": "…" } },
  "marketplaces": { "acme": { "type": "http", "url": "…" } } }
```

状态读写走 `PluginStore` 接口，默认实现是文件（Node）/ IndexedDB（浏览器），
宿主可以换成自己的（Electron 主进程、远端配置）。

### API

```js
const host = createPluginHost({ root, sources, store, hooks })
await host.addMarketplace({ name: 'acme', type: 'http', url: '…' })
await host.install('ppt@acme')        // 下载 + 解包 + 落缓存
await host.enable('ppt@acme')
host.applyTo(agent, ['ppt@acme'])     // 接入 Agent
await host.disable('ppt@acme')
await host.uninstall('ppt@acme')      // 撤销 + 删缓存
```

Agent 侧只多一个选项：

```js
new Agent({ plugins: { host, enabled: ['ppt@acme'] } })
```

插件在构造时激活；`reset()` 不卸载插件，只清会话。子 Agent 继承父级的已启用插件里
的**工具与钩子**，skill 不继承（与现有子 Agent 行为一致）。

---

## 安全边界

- 插件代码与宿主同权限，**没有沙箱**。与事实上的生态共识一致，必须在 README 与
  demo 里明说。
- `PreToolUse` 与 `beforeToolCall` 是唯一可强制执行的边界；它只能保证挡在**工具调用**上，
  挡不住插件自己的初始化代码、MCP 子进程与命令钩子。
- 安装前不做完整性校验以外的检查：若来源给出摘要，安装时核对；对不上即拒绝。
- 插件带来的 MCP server 默认全部启动，没有"逐个确认"。宿主若需要审批，用
  `MCPManager` 的 `approval` 配置。

---

## 分阶段实施

**阶段一（骨架）**

清单解析与路径校验、目录扫描、skill / MCP / agent 类型接入、`PluginHost` 的
`local` 来源、启用状态与 `applyTo`、卸载撤销。

**阶段二（钩子）**

链式钩子层、`hooks.json` 命令钩子、JS 钩子、四个事件、`plan_and_execute` 路径补钩子。

**阶段三（分发）**

`marketplace` 与 `http` 来源、git 来源、浏览器存储、`extensions` 里的 JS 工具。

**验收**

- 单元测试覆盖清单解析、路径逃逸、命名冲突、卸载撤销、钩子链的单向拒绝。
- `examples/plugins.js`：一个插件同时带 skill + MCP + agent 类型 + 两种钩子，与
  既有 memory、意图识别、子 Agent 同场，断言"插件注册的东西确实生效、卸载后确实消失"。
- `demo/`：设置抽屉里能安装/启用/停用本地插件，两侧页面各跑一轮真实对话。

---

## 相关测试

- `plugins/manifest.test.js` — 清单查找顺序、路径规则、未知键
- `plugins/host.test.js` — 安装/启用/卸载、撤销顺序、状态持久化
- `plugins/hooks.test.js` — 链式语义、单向拒绝、命令钩子协议
