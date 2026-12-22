/**
 * Demo 代理服务器 — 转发浏览器请求到 LLM API
 * 运行：OPENAI_API_KEY=sk-xxx node demo/server.js
 * 然后打开 http://localhost:3000
 *
 * 本 demo 演示了 Agent 的遥测 (telemetry) 能力：
 *   - 订阅 `llm.call` / `tool.call` / `round.*` / `session.*` 事件
 *   - 通过 SSE 把事件转发到浏览器，以便前端展示
 *   - 调用 `agent.getLastRunMetrics()` / `agent.getSessionMetrics()`
 *     获取聚合指标
 *
 * 可选：MCP Server 集成
 *   MCP_SERVER_CMD 与 MCP_SERVER_ARGS 环境变量可挂载一个 stdio MCP Server
 *   的工具到 agent.tools 上。工具名自动前缀化为 mcp__<MCP_SERVER_NAME>__<tool>,
 *   并通过 registerBaseTool 标记为 base tool,避免被 ToolFilter / trimTools 误裁剪。
 *
 *   示例:
 *     # 挂载仓库自带的 stdio mock MCP server(无需额外安装)
 *     MCP_SERVER_CMD="node" MCP_SERVER_ARGS="src/mcp/__fixtures__/mock-mcp-server.js" \
 *     MCP_SERVER_NAME="mock" \
 *     OPENAI_API_KEY=sk-xxx node demo/server.js
 *
 *     # 挂载社区 MCP server (filesystem)
 *     MCP_SERVER_CMD="npx" MCP_SERVER_ARGS="-y @modelcontextprotocol/server-filesystem /tmp" \
 *     OPENAI_API_KEY=sk-xxx node demo/server.js
 *
 * 可选：运行时动态 MCP 加载 (load_mcp_server 元工具)
 *   设 DYNAMIC_MCP=1 启用后,服务端 Agent 工具集会多一个 `load_mcp_server` 元工具,
 *   LLM 可在对话过程中自主决定加载某个 MCP 服务器(无需预先在面板/环境变量里挂好)。
 *   运行时加载的客户端由 Agent 持有,reset()/关机时统一关闭。
 *
 *   示例:
 *     DYNAMIC_MCP=1 OPENAI_API_KEY=sk-xxx node demo/server.js
 *     # 然后在对话里说:"联网搜一下 MCP 是什么" —— LLM 会自己调用 load_mcp_server
 *     # 加载内置搜索服务器(demo/mcp-servers/web-search.js),再用 search 回答
 *
 * Skill 系统(默认开启,demo/skills/ 目录存在即生效)
 *   demo/skills/ 下每个含 SKILL.md 的子目录是一个技能。服务端 Agent 通过
 *   local provider 加载;技能清单(Level 1)自动注入系统提示,LLM 用 `skill`
 *   元工具按需加载正文(Level 2),再用 read_file 读取附带文件(Level 3)。
 *
 *   同时,server 按 HTTP SkillProvider 的 wire 协议暴露 /skill-source/* 接口,
 *   浏览器端 Agent(browser.html)用 { type: 'http' } provider 从这里拉技能。
 *
 *   换技能目录: SKILLS_DIR=/path/to/skills node demo/server.js
 *
 * 可选：Subagent 系统(默认开启,SUBAGENTS=0 关闭)
 *   服务端 Agent 会带上 12 个元工具(agent / agent_graph / graph_start / artifact_write ...)
 *   以及两个演示用的 Agent_Type(explorer / interviewer)。相关接口:
 *     GET  /agents     —— 当前所有 subagent、图节点、产物的快照(前端面板轮询它)
 *     GET  /questions  —— subagent 通过 ask_user 提出、等待用户回答的问题
 *     POST /answer     —— { askId, answer } 定向回答某一个提问
 *   提问走的是**命令式通道**(pendingQuestions / answerQuestion),而不是 onAskUser hook ——
 *   HTTP 服务端不需要在某个请求上下文里 await 一个可能几分钟才有的回答。
 */
import { createServer } from 'http'
import { readFile, stat, writeFile, mkdir } from 'fs/promises'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { resolve, sep, dirname } from 'path'
import { fileURLToPath } from 'url'
import {
  Agent,
  defineTool,
  createLlmSamplingHandler,
  createMCPClient,
  createFileAuthStorage,
  registerBaseTool,
  unregisterBaseTool,
  formatMcpToolSummary,
  serializeMcpToolForBrowser,
  createSkillRegistry,
  listAgentTypes,
  SUBAGENT_TOOL_NAMES,
  contentResult, imagePart,
} from '../src/index.js'
import { createActivityLedger } from './lib/activity.js'
import { barChartPng } from './lib/png.js'
import { createMcpHost, sampleMcpReadme } from './lib/mcp-host.js'
import {
  buildDemoModelStatus,
  patchDemoModelConfig,
  redactDemoContextJson,
  resolveDemoApiKey,
  resolveDemoModelConfig,
  summarizeDemoLlmCall,
} from './lib/server-model-config.js'
import { startWorkspaceServer } from './mcp-servers/workspace-server.js'

const PORT = parseInt(process.env.PORT, 10) || 3000

// 模型端点与线协议是两条独立配置轴。PROTOCOL/LLM_PROTOCOL 不设时恒为
// openai-chat-completions，即使 PROVIDER=anthropic；凭据按 provider 从服务端环境读取，
// 从不进入公开状态或 telemetry。Anthropic 还支持 ANTHROPIC_MODEL/URL/VERSION/BETA/
// THINKING/EFFORT/MAX_TOKENS/VISION，通用项仍可用 MODEL/LLM_URL 等既有变量覆盖。
let currentModelConfig = resolveDemoModelConfig(process.env)
let currentApiKey = resolveDemoApiKey(process.env, currentModelConfig.provider)

// 上下文控制（docs/design/context-control.md）。不设 CONTEXT_WINDOW 时窗口查 SDK 的模型注册表，
// 查不到回退 128000。演示压缩时用小窗口：CONTEXT_WINDOW=24000 CONTEXT_THRESHOLD=9000 CONTEXT_RETAIN=1500
// （阈值要明显高于「系统提示 + 工具」的固定开销，本 demo 约 6000 token）。
// CONTEXT_THRESHOLD 含小数点按比例（0.8），否则按绝对 token 数；CONTEXT_COMPACTION=0 关闭摘要（只裁剪）。
// 输出上限来自 CONTEXT_MAX_OUTPUT / MAX_OUTPUT_TOKENS；Anthropic 协议还认 ANTHROPIC_MAX_TOKENS。
const CONTEXT_WINDOW = process.env.CONTEXT_WINDOW ? Number(process.env.CONTEXT_WINDOW) : undefined
const CONTEXT_THRESHOLD = process.env.CONTEXT_THRESHOLD || ''
const CONTEXT_COMPACTION = process.env.CONTEXT_COMPACTION !== '0' && process.env.CONTEXT_COMPACTION !== 'false'
// 摘要后原样保留的最近尾巴（token）。默认是 messageBudget 的 16%；小窗口演示里系统提示 + 工具
// 已占去大半阈值，默认尾巴会把整段历史都「保留」下来，压缩无物可压，所以演示时要调小。
const CONTEXT_RETAIN = process.env.CONTEXT_RETAIN ? Number(process.env.CONTEXT_RETAIN) : undefined
const CONTEXT_BASE_OPTS = {
  ...(CONTEXT_WINDOW ? { contextWindow: CONTEXT_WINDOW } : {}),
  compaction: !CONTEXT_COMPACTION
    ? false
    : {
      ...(CONTEXT_THRESHOLD.includes('.')
        ? { thresholdRatio: Number(CONTEXT_THRESHOLD) }
        : CONTEXT_THRESHOLD
          ? { thresholdTokens: Number(CONTEXT_THRESHOLD) }
          : {}),
      ...(CONTEXT_RETAIN !== undefined ? { retainTokens: CONTEXT_RETAIN } : {}),
    },
}

function contextOptionsFor(config) {
  return {
    ...CONTEXT_BASE_OPTS,
    ...(config.maxOutputTokens !== undefined
      ? { maxOutputTokens: config.maxOutputTokens }
      : {}),
  }
}

// MCP 集成 —— 可选。未设置 MCP_SERVER_CMD 时完全跳过,向后兼容。
const MCP_SERVER_CMD = process.env.MCP_SERVER_CMD
const MCP_SERVER_ARGS = process.env.MCP_SERVER_ARGS
  ? process.env.MCP_SERVER_ARGS.split(/\s+/).filter(Boolean)
  : []
const MCP_SERVER_NAME = process.env.MCP_SERVER_NAME || 'demo'

// MCP_SERVER_ENV —— JSON 对象格式,比如 '{"MODE":"stdio","DEFAULT_SEARCH_ENGINE":"duckduckgo"}'。
// 单独传给 MCP server 子进程,避免和 demo server 本身的环境变量(PORT/OPENAI_API_KEY)混淆。
// 默认会继承父进程环境,但显式 MCP_SERVER_ENV 会 merge 进来覆盖。
function parseMcpServerEnv(extraEnv) {
  const source = extraEnv ?? process.env.MCP_SERVER_ENV
  if (!source) return undefined
  try {
    const extra = typeof source === 'string' ? JSON.parse(source) : source
    return { ...process.env, ...extra }
  } catch (err) {
    console.warn(`[mcp] MCP_SERVER_ENV 解析失败(需为 JSON 对象): ${err.message}`)
    return undefined
  }
}

/**
 * 浏览器配置面板用的预设清单 —— 一键挂常用 MCP server。
 * 命令通过环境变量启动后端 npx,不在浏览器里跑。
 */
const MCP_PRESETS = [
  {
    id: 'searxng',
    label: '🌐 SearXNG 搜索 (本地 Docker / 多引擎实时聚合,推荐)',
    command: 'node',
    args: ['demo/mcp-servers/searxng-search.js'],
    name: 'searxng',
    env: { SEARXNG_URL: 'http://localhost:8888' },
    description: '对接本地 SearXNG 实例(Docker 起),聚合 Google/Bing/百度 等多引擎实时结果,质量最好。需先启动 SearXNG: npm run searxng (或见 demo/searxng/README.md)',
  },
  {
    id: 'builtin-search',
    label: '⭐ 内置搜索 (搜狗爬取,零依赖,无需 Docker)',
    command: 'node',
    args: ['demo/mcp-servers/web-search.js'],
    name: 'web',
    env: {},
    description: '仓库自带的搜索 MCP server — 搜狗搜索 + fetch 抓网页,秒启,国内直连,不需要 Docker/npx/Playwright',
  },
  {
    id: 'open-websearch',
    label: '🔍 open-websearch (多引擎,需 npx 下载,可能需 Playwright)',
    command: 'npx',
    args: ['-y', 'open-websearch@latest'],
    name: 'search',
    env: { MODE: 'stdio', DEFAULT_SEARCH_ENGINE: 'baidu', SEARCH_MODE: 'request' },
    description: '基于 Bing/DuckDuckGo/Baidu 的免费搜索 + 多平台抓取(Bing 可能需要 Playwright)',
  },
  {
    id: 'sequential-thinking',
    label: '🧠 sequential-thinking (Anthropic 官方 / 思维链工具)',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking@latest'],
    name: 'thinking',
    env: {},
    description: 'Anthropic 官方维护的 reflection / chain-of-thought 工具',
  },
  {
    id: 'fetch',
    label: '🌐 fetch-mcp (拉网页内容,无 API Key)',
    command: 'npx',
    args: ['-y', 'mcp-server-fetch-typescript@latest'],
    name: 'fetch',
    env: {},
    description: '通用 HTTP 抓取,可配合搜索做检索增强',
  },
  {
    id: 'image-chart',
    label: '🖼️ 图表 (本仓库自带,返回 PNG 图片,演示 MCP 回灌图片)',
    command: 'node',
    args: ['demo/mcp-servers/image-chart.js'],
    name: 'chart',
    env: {},
    description: '工具 render_bar_chart 返回一张红/蓝/绿柱状图。需要 VISION=1 且模型能看图,否则工具以 unsupported_content 失败',
  },
  {
    id: 'mock',
    label: '🧪 mock (本仓库自带的 echo / add 测试 server)',
    command: 'node',
    args: ['src/mcp/__fixtures__/mock-mcp-server.js'],
    name: 'mock',
    env: {},
    description: '本仓库自带的 mock,用于快速验证 MCP 路径',
  },
]

// ==================== 贴配置即接入(mcpServers)+ OAuth(MCPManager) ====================
//
// 浏览器面板把 MCP Server README 里的 mcpServers 配置贴进来,服务端交给一个**跨 Agent
// 重建存活**的 MCPManager:切策略 / 新会话只重建 Agent,token 与连接都保留。
// 远端需要 OAuth 的服务端,授权回调走 /mcp-oauth/callback(redirect_uri 在 listen 之后
// 才知道,所以托管层允许后填)。
const MCP_WORKSPACE =
  process.env.MCP_WORKSPACE === '1'
  || Boolean(process.env.MCP_WORKSPACE_AUTH)
// 要看 OAuth 演出时:`MCP_WORKSPACE=1 MCP_WORKSPACE_AUTH=1 node demo/server.js`,
// 面板里「填入示例」会带上带鉴权的云端服务端;授权链接直接在页面里点。
const MCP_SAMPLE_INCLUDE_CLOUD = process.env.MCP_SAMPLE_CLOUD === '1' || Boolean(process.env.MCP_WORKSPACE_AUTH)

let workspaceServer = null
if (MCP_WORKSPACE) {
  workspaceServer = await startWorkspaceServer({
    port: process.env.MCP_WORKSPACE_PORT ? Number(process.env.MCP_WORKSPACE_PORT) : 0,
    auth: Boolean(process.env.MCP_WORKSPACE_AUTH),
    allowInsecureCimd: true,
    log: (line) => { if (process.env.MCP_WORKSPACE_LOG === '1') console.log(`[workspace-mcp] ${line}`) },
  })
  console.log(`[mcp] 示例服务端（团队知识库）: ${workspaceServer.url}`)
}

// 服务端 sampling:借用服务端 Agent 自己的模型。Agent 可能在以后才创建 / 被重建,
// 所以每次现读 agent 的端点与 key,而不是在构造时绑死。
const samplingHandler = Object.assign(async (params, ctx) => {
  if (!agent) throw Object.assign(new Error('no model configured for sampling'), { code: -32603 })
  const handler = createLlmSamplingHandler({
    url: agent.url,
    apiKey: agent.apiKey,
    model: agent.simpleModel ?? agent.model,
    target: agent.mainTarget,
  })
  return handler(params, ctx)
}, { supportsTools: true })

// 持久化：贴进来的服务端配置与 OAuth 凭据重启后自动恢复。两个文件都可能含凭据
// （贴进来的配置经常直接带 bearer token），所以默认放在用户目录下，不放进仓库目录。
//   MCP_CONFIG_FILE  服务端配置（exportServers 的输出，可再 importServers 回去）
//   MCP_AUTH_FILE    OAuth token / 动态注册结果 / PKCE 临时值（0600）
const DEMO_STATE_DIR = resolve(homedir(), '.lll-web-agent', 'demo')
const MCP_CONFIG_FILE = process.env.MCP_CONFIG_FILE || resolve(DEMO_STATE_DIR, 'mcp-servers.json')
const MCP_AUTH_FILE = process.env.MCP_AUTH_FILE || resolve(DEMO_STATE_DIR, 'mcp-auth.json')
/** 本 demo 自己贴进来、需要跨重启保留的服务端名（预设挂载如 workspace 不在此列）。 */
const persistedServers = new Set()

const mcpHost = createMcpHost({
  sampling: samplingHandler,
  roots: [resolve('.')],
  authStorage: createFileAuthStorage(MCP_AUTH_FILE),
})

/** 把本 demo 接管的服务端写成宿主的设置文件（配置持久化归宿主，SDK 只提供导出）。 */
async function saveMcpConfig() {
  const config = mcpHost.manager.exportServers({ only: [...persistedServers] })
  await mkdir(dirname(MCP_CONFIG_FILE), { recursive: true })
  // 0600：配置里的 headers / env 可能直接带 token。
  await writeFile(MCP_CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
}

/** 启动时把上次贴进来的配置读回来；token 由 MCP_AUTH_FILE 直接复用，不需要重新授权。 */
async function loadMcpConfig() {
  let raw
  try {
    raw = await readFile(MCP_CONFIG_FILE, 'utf8')
  } catch (err) {
    if (err?.code !== 'ENOENT') console.warn('[mcp] 读取持久化配置失败:', err.message)
    return
  }
  try {
    const config = JSON.parse(raw)
    const names = Object.keys(config?.mcpServers ?? {})
    if (names.length === 0) return
    mcpHost.manager.addServers(config)
    for (const n of names) persistedServers.add(n)
    console.log(`[mcp] 从 ${MCP_CONFIG_FILE} 恢复 ${names.length} 个服务端（凭据存储: ${MCP_AUTH_FILE}）`)
    // 连接推迟到回调地址就绪之后（见 startServer 里的 setRedirectUrl）：
    // 否则需要重新授权的服务端会因缺 redirectUrl 直接落成 failed。
  } catch (err) {
    console.warn('[mcp] 持久化配置无法解析，已忽略:', err.message)
  }
}
await loadMcpConfig()

if (!currentApiKey) {
  console.warn(`提示: provider=${currentModelConfig.provider} 没有可用的服务端 API Key。`)
  console.warn('  • /browser 模式(浏览器端 Agent)不受影响 — LLM key 在浏览器页面里填')
  console.warn('  • / 模式(服务端 Agent)的 /chat 接口将无法使用')
  console.warn('  OpenAI: OPENAI_API_KEY=sk-xxx node demo/server.js')
  console.warn('  Anthropic: PROVIDER=anthropic PROTOCOL=anthropic-messages ANTHROPIC_API_KEY=... ANTHROPIC_MODEL=... node demo/server.js')
  console.warn('  阿里百炼: PROVIDER=qwen DASHSCOPE_API_KEY=sk-xxx node demo/server.js')
}

const getCurrentTime = defineTool({
  name: 'get_current_time',
  description: '获取当前时间',
  parameters: { type: 'object', properties: {} },
  execute: async () => new Date().toLocaleString('zh-CN'),
})

const calculate = defineTool({
  name: 'calculate',
  description: '计算数学表达式',
  parameters: {
    type: 'object',
    properties: { expression: { type: 'string', description: '数学表达式' } },
    required: ['expression'],
  },
  execute: async ({ expression }) => String(Function(`"use strict"; return (${expression})`)()),
})

// ==================== Skill 系统(默认开启) ====================

const SKILLS_DIR = process.env.SKILLS_DIR
  ? resolve(process.env.SKILLS_DIR)
  : fileURLToPath(new URL('./skills', import.meta.url))
const ENABLE_SKILLS = existsSync(SKILLS_DIR)

// server 侧独立的技能注册表 —— 供 /skills-status 与 /skill-source/*(浏览器端
// HTTP provider 的数据源)使用。和 Agent 内部的注册表指向同一个目录,各自加载,
// 互不干扰;这样没有 API Key(纯 browser 模式)时技能接口也可用。
const skillSource = ENABLE_SKILLS
  ? createSkillRegistry({ providers: [{ type: 'local', dir: SKILLS_DIR }] })
  : null

/**
 * Level 3 文件读取工具 —— `skill` 工具的结果会给出技能的 base directory,
 * LLM 用这个工具读取其中的 references/ 等附带文件。只允许读 SKILLS_DIR
 * 之内的路径,demo 不做任意文件读取。
 */
const readSkillFile = defineTool({
  name: 'read_file',
  description: '读取技能目录下的文件。传入绝对路径(skill 工具的结果里会给出技能的 base directory)',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: '文件绝对路径' } },
    required: ['path'],
  },
  execute: async ({ path }) => {
    const target = resolve(path)
    if (target !== SKILLS_DIR && !target.startsWith(SKILLS_DIR + sep)) {
      return `Error: 只允许读取 ${SKILLS_DIR} 下的文件`
    }
    return readFile(target, 'utf8')
  },
})

/** 服务端 Agent 的本地基础工具(MCP 工具在 refreshAgentTools 里追加)。 */
function getLocalBaseTools() {
  return ENABLE_SKILLS ? [getCurrentTime, calculate, readSkillFile] : [getCurrentTime, calculate]
}

/** /skill-source/manifest.json 的响应体(HTTP SkillProvider wire 协议)。 */
async function buildSkillManifest() {
  const skills = []
  for (const def of skillSource.list()) {
    // hash 取 SKILL.md 的 size+mtime,让 http provider 的 refresh 能跳过未变更技能
    let hash = null
    try {
      const s = await stat(resolve(SKILLS_DIR, def.name, 'SKILL.md'))
      hash = `${s.size}-${Math.round(s.mtimeMs)}`
    } catch { /* ignore */ }
    skills.push({
      name: def.name,
      description: def.description,
      version: def.version,
      hash,
      files: def.files,
    })
  }
  return { skills }
}
// ==================== Subagent 演示素材 ====================
//
// 一份假的"项目笔记"。subagent 光有元工具是演示不出东西的 —— 它得有点真东西可读、
// 可汇报、可登记成产物,面板上那几行状态才有意义。
const NOTES = {
  'error-handling': '# 错误处理约定（ERR-CONV-01）\n'
    + '- 对外 API 一律返回软失败字符串,不 throw；throw 只留给编程错误。\n'
    + '- 错误类构造函数只接受白名单标量字段,避免 apiKey 泄进 err.message。\n'
    + '- 传输层错误重试,语义层错误不重试。',
  modules: '# 模块清单（MOD-01）\n'
    + 'agent.js / context-manager.js / memory.js / tool-filter.js / mcp / skills / agents',
  changelog: '# 变更记录（CHG-01）\n- 0.5.0 引入 MCP 客户端\n- 0.5.1 引入 Skill 系统\n- 0.6.0 引入 Subagent 系统',
}

const readNote = defineTool({
  name: 'read_note',
  description: `读取项目笔记。可用的 name: ${Object.keys(NOTES).join(', ')}`,
  parameters: {
    type: 'object',
    properties: { name: { type: 'string', description: '笔记名' } },
    required: ['name'],
  },
  execute: async ({ name }) => NOTES[name] ?? `no note named "${name}"`,
})

// ---- Spill 演示：一个会产出超大输出的工具 ----
// 真实场景里这类输出来自 shell_exec 跑构建、read_file 读大日志。
// 这里造一份「结论在尾部」的假构建日志 —— 这正是 headTail 策略的意义：
// 只留头部的话，模型能看到编译开始，却看不到最终失败和退出码。
const BUILD_LOG = (() => {
  const lines = ['=== BUILD START ===', 'Resolving dependencies...']
  for (let i = 0; i < 3000; i++) {
    lines.push(i === 1817
      ? `[${i}] ERROR: cannot find module 'left-pad' (imported from src/util.ts)`
      : `[${i}] compiling module_${i}.ts ... ok`)
  }
  lines.push('=== BUILD FAILED ===', 'EXIT_CODE=1')
  return lines.join('\n')
})()

const readBuildLog = defineTool({
  name: 'read_build_log',
  description: '读取最近一次构建的完整日志（输出可能非常大，约 100KB）',
  parameters: { type: 'object', properties: {} },
  execute: async () => BUILD_LOG,
})

// 多模态演示：工具返回图片（contentResult）。柱高随机，最高的是哪根只在图里。
const renderSalesChart = defineTool({
  name: 'render_sales_chart',
  description: '渲染本季度红/蓝/绿三个产品线的销售柱状图，返回 PNG 图片',
  parameters: { type: 'object', properties: {} },
  execute: async () => {
    const heights = [120, 200, 160].sort(() => Math.random() - 0.5)
    return contentResult([
      { type: 'text', text: '柱状图已渲染：红、蓝、绿三根柱子。' },
      imagePart(barChartPng(heights)),
    ])
  },
})

/**
 * 本页交给 Agent 的全部本地工具 —— 构造（createAgent）与热更新（refreshAgentTools）
 * 共用这一份。两处各写一份清单时，热更新漏了 render_sales_chart：面板上挂载/卸载一次
 * MCP（或用 MCP_SERVER_CMD 启动）之后，图表工具就从 Agent 上消失了。
 */
function getDemoLocalTools() {
  return [...getLocalBaseTools(), readNote, readBuildLog, renderSalesChart]
}

// 默认开启。SPILL=0 关闭后行为与引入 spill 之前逐字节一致。
const ENABLE_SPILL = process.env.SPILL !== '0' && process.env.SPILL !== 'false'
// 单条工具结果的模型可见上限（字节）。demo 里设小一点，方便观察效果。
const SPILL_MAX_BYTES = Number(process.env.SPILL_MAX_BYTES || 1200)

/**
 * 演示用的 Agent_Type。`tools` 只列任务工具就够 —— artifact_write / artifact_list /
 * history_search / history_get / send_message / ask_user 是框架保证带上的基础设施 floor。
 */
const SUBAGENT_TYPES = [
  {
    name: 'explorer',
    description: '只读检索：读项目笔记、汇报事实,不做任何修改。',
    systemPrompt: '你是一个只读检索子 agent。用 read_note 找事实,'
      + '用 artifact_write 把结论登记到产物轨,最后一条消息就是你交回去的报告 —— 先给结论,再给证据。',
    model: 'fast',
    tools: ['read_note'],
    maxRounds: 8,
  },
  {
    name: 'interviewer',
    description: '需要用户拍板时,替编排者去问一个具体问题。',
    systemPrompt: '你负责替编排者向用户问一个具体问题：'
      + '用 ask_user 提问,拿到回答后把回答原样带回去,不要自行猜测。',
    model: 'fast',
    tools: [],
    maxRounds: 6,
  },
]

// 默认开启。关掉的方式是 SUBAGENTS=0 —— 关掉后 Agent 不注入那 12 个元工具,
// 也不发任何 subagent 事件,行为与引入 subagent 之前一致。
const ENABLE_SUBAGENTS = process.env.SUBAGENTS !== '0' && process.env.SUBAGENTS !== 'false'

// ==================== MCP 工具加载(可选,支持多个并存) ====================

/**
 * 多 MCP server 并存管理。
 * key = server name, value = { client, tools, spec }
 * @type {Map<string, { client: object, tools: object[], spec: object }>}
 */
const mcpConnections = new Map()

/** 所有已挂载 MCP server 的工具合并列表(缓存,挂载/卸载时刷新) */
function getAllMcpTools() {
  const all = []
  for (const { tools } of mcpConnections.values()) {
    all.push(...tools)
  }
  return all
}

function getMcpToolSummaries(tools = getAllMcpTools()) {
  return tools.map((t) => formatMcpToolSummary(t))
}

function getMcpPromptNote() {
  const summaries = getMcpToolSummaries()
  if (summaries.length === 0) return ''
  return '。当前已挂载 MCP 工具摘要: ' + summaries.join('；')
}

/**
 * Agent 构造时注入、但不在本文件 `tools` 数组里的元工具。`refreshAgentTools` 必须
 * 原样保留它们 —— 面板上挂载/卸载一次 MCP server 就把 subagent 的 12 个元工具和
 * ask_user 冲掉,是最难发现的那种回归:system 消息里的 agent type 清单还在,模型照着
 * 它去调 `agent`,却被告知没有这个工具。
 */
const META_TOOL_NAMES = new Set([...SUBAGENT_TOOL_NAMES, 'ask_user', 'skill', 'spill_read', 'spill_search'])

/** 重建 agent 的 tools(不重建 agent 本身,保留对话历史) */
function refreshAgentTools() {
  if (!agent) return
  // 保留构造时注入 / 运行时动态加载的元工具,避免被面板挂载/卸载操作覆盖丢失:
  //   - skill / skill_resource 元工具(skills 配置后构造时注入)
  //   - load_mcp_server 元工具(enableDynamicMCP 启用时注入)
  //   - LLM 通过 load_mcp_server 运行时加载、由 agent._managedClients 持有的工具
  //   - ask_user 与 subagent 的 12 个元工具(见 META_TOOL_NAMES)
  // 漏掉任何一组的后果都一样且难查:system prompt 里的清单还在宣传那个工具,
  // 模型照着去调却被告知没有它。
  const dynamicNames = new Set()
  for (const entry of agent._managedClients?.values?.() ?? []) {
    for (const n of entry.toolNames) dynamicNames.add(n)
  }
  const preserved = agent.tools.filter(
    (t) => t.name === 'load_mcp_server' || t.name === 'skill' || t.name === 'skill_resource'
      || dynamicNames.has(t.name) || META_TOOL_NAMES.has(t.name)
  )
  agent.tools = [...getDemoLocalTools(), ...getAllMcpTools(), ...preserved]
}

/**
 * 挂载一个 MCP server(追加,不影响已有连接)。
 * 同名 server 会先卸载再重连。
 */
async function connectMcp(spec) {
  const { command, args, name, env } = spec
  if (!command || !name) throw new Error('command 与 name 必填')

  // 同名先卸载
  if (mcpConnections.has(name)) {
    await disconnectMcp(name)
  }

  console.log(`[mcp] 正在连接 MCP Server "${name}": ${command} ${(args ?? []).join(' ')}`)

  const client = await createMCPClient({
    transport: 'stdio',
    command,
    args: args ?? [],
    env: parseMcpServerEnv(env),
    name,
    requestTimeoutMs: 120_000,
    onStderr: (chunk) => process.stderr.write(`[mcp:${name}] ${chunk}`),
    onClose: (reason) => {
      console.warn(`[mcp] ${name} 连接已关闭:`, reason)
      if (mcpConnections.has(name)) {
        const entry = mcpConnections.get(name)
        entry.tools.forEach((t) => unregisterBaseTool(t.name))
        mcpConnections.delete(name)
        refreshAgentTools()
      }
    },
  })
  const tools = await client.listTools()
  tools.forEach((t) => registerBaseTool(t.name))

  mcpConnections.set(name, { client, tools, spec })
  refreshAgentTools()

  console.log(`[mcp] 已挂载 "${name}" (${tools.length} 个工具):\n` +
    getMcpToolSummaries(tools).map((s) => `  - ${s}`).join('\n'))
  return tools
}

/** 卸载指定 name 的 MCP server。不传 name 则卸载全部。 */
async function disconnectMcp(name) {
  if (name) {
    const entry = mcpConnections.get(name)
    if (!entry) return
    entry.tools.forEach((t) => unregisterBaseTool(t.name))
    mcpConnections.delete(name)
    try { await entry.client.close() } catch (err) {
      console.warn(`[mcp] close "${name}" 失败:`, err.message)
    }
  } else {
    // 卸载全部
    for (const [n, entry] of mcpConnections) {
      entry.tools.forEach((t) => unregisterBaseTool(t.name))
      try { await entry.client.close() } catch { /* ignore */ }
    }
    mcpConnections.clear()
  }
  refreshAgentTools()
}

/** 启动时根据环境变量连接预设 MCP server(向后兼容)。 */
async function loadMcpFromEnv() {
  if (!MCP_SERVER_CMD) return
  try {
    await connectMcp({
      command: MCP_SERVER_CMD,
      args: MCP_SERVER_ARGS,
      name: MCP_SERVER_NAME,
      env: process.env.MCP_SERVER_ENV ? JSON.parse(process.env.MCP_SERVER_ENV) : undefined,
    })
  } catch (err) {
    console.warn(`[mcp] 启动时挂载失败: ${err.message}`)
    console.warn('[mcp] Agent 将继续启动,但不会带 MCP 工具。可以从浏览器面板再连。')
  }
}

let currentStrategy = 'react'

// 活动账本 —— 见 demo/lib/activity.js 的头注释:框架不缓存工具流水,主机自己攒。
const activityLedger = createActivityLedger()

// 运行时动态 MCP 加载 —— 设 DYNAMIC_MCP=1 启用 load_mcp_server 元工具,
// 让 LLM 在对话中自主决定加载 MCP 服务器(runtime-dynamic-mcp-loading 特性)。
// 默认关闭,保持与既有 demo 行为一致。
const ENABLE_DYNAMIC_MCP = process.env.DYNAMIC_MCP === '1' || process.env.DYNAMIC_MCP === 'true'

function createAgent(strategy, config = currentModelConfig, apiKey = currentApiKey) {
  currentStrategy = strategy || 'react'
  if (!apiKey) return null  // browser 模式不需要服务端 agent
  const created = new Agent({
    provider: config.provider,
    protocol: config.protocol,
    url: config.url,
    apiKey,
    model: config.model,
    ...(config.protocol === 'anthropic-messages'
      ? {
          anthropicVersion: config.anthropicVersion,
          ...(config.anthropicBeta ? { anthropicBeta: config.anthropicBeta } : {}),
          ...(config.anthropicThinking ? { anthropicThinking: config.anthropicThinking } : {}),
        }
      : {}),
    ...(config.protocol === 'openai-responses'
      ? {
          ...(config.openaiResponsesStore !== undefined
            ? { openaiResponsesStore: config.openaiResponsesStore }
            : {}),
          ...(config.openaiResponsesInclude
            ? { openaiResponsesInclude: config.openaiResponsesInclude }
            : {}),
          ...(config.openaiResponsesReasoningSummary
            ? { openaiResponsesReasoningSummary: config.openaiResponsesReasoningSummary }
            : {}),
        }
      : {}),
    // fast 别名的来源:subagent 的 `model: 'fast'` 解析到 simpleModel/simpleApiKey/simpleUrl 这三件套。
    simpleModel: process.env.SIMPLE_MODEL || undefined,
    systemPrompt: '你是一个有用的助手,可以查询时间、做数学计算、读项目笔记,并可使用当前已挂载的 MCP 工具'
      + '。注意:可用工具会在对话中动态变化(可能被挂载或卸载),请始终以本轮实际提供给你的工具列表为准,不要凭历史记录假设某个工具仍然存在'
      + getMcpPromptNote()
      + (ENABLE_SKILLS
        ? '。系统提示末尾会列出可用技能(skill);当用户请求与某个技能匹配时,先调用 skill 工具加载完整指令再作答'
        : '')
      + (ENABLE_DYNAMIC_MCP
        ? '。你还可以用 load_mcp_server 工具在对话中按需加载新的 MCP 服务器'
          + `(例如 transport="stdio"、command="node"、args=["demo/mcp-servers/web-search.js"]、serverKey="web"、name="web" 可加载内置搜索服务器,得到 mcp__web__search / mcp__web__fetch_page)`
        : '')
      + (ENABLE_SUBAGENTS
        ? '。成块的、边界清晰的活可以用 `agent` 工具派给 subagent 去做;多件事之间有依赖时用 `agent_graph` 声明依赖图'
        : '')
      + (ENABLE_SPILL
        ? '。工具输出过大时会被自动转存,你只会看到头尾摘要和一个 spill:// 地址;'
          + '需要细节时先用 spill_search 搜关键词定位,再用 spill_read 按 offset 精读,不要从头顺序读'
        : '')
      + (config.vision ? '。用户可能发来图片,请结合图片作答;需要看销售图表时调用 render_sales_chart' : '')
      + '。请用中文回答。',
    // getDemoLocalTools()：get_current_time / calculate / (skills 启用时) read_file，
    // 加 subagent 演示素材 read_note、spill 演示用的 read_build_log 与图表工具。
    tools: [...getDemoLocalTools(), ...getAllMcpTools()],
    // 贴配置 / 面板挂载的服务端都归这个共享管理器;传 MCPManager 时 Agent 只订阅、
    // 不拥有 —— 切策略重建 Agent 不会断开连接、也不会丢掉 OAuth 授权。
    mcpServers: mcpHost.manager,
    mcp: { instructions: true, resourceTools: true, asBaseTools: true },
    strategy: currentStrategy,
    // 只发给主模型（ReAct 与 plan_and_execute 的每次调用；同模型的 subagent 继承）。
    reasoningEffort: config.reasoningEffort ?? undefined,
    vision: config.vision,
    // 启用后,Agent 工具集会多一个 load_mcp_server 元工具,LLM 可自主加载 MCP 服务器;
    // 连接/关闭超时沿用默认 30s/5s。运行时加载的客户端由 Agent 持有,reset()/
    // closeMCPClients() 时统一关闭。未启用时行为不变(向后兼容)。
    enableDynamicMCP: ENABLE_DYNAMIC_MCP,
    // demo/skills/ 存在时启用 skill 系统:构造时注入 `skill` 元工具,首次
    // chat/stream 前自动 loadSkills(),Level 1 清单每轮合并进系统提示。
    ...(ENABLE_SKILLS ? {
      skills: { providers: [{ type: 'local', dir: SKILLS_DIR }] },
    } : {}),
    // Subagent 系统。未配置时 agent.subagents 恒为 null,不注入任何元工具。
    // 提问不接 hooks.onAskUser —— HTTP 服务端用 pendingQuestions()/answerQuestion()
    // 这条命令式通道更顺手,不需要在某个请求上下文里 await 一个几分钟后才有的回答。
    ...(ENABLE_SUBAGENTS
      ? {
        subagents: {
          types: SUBAGENT_TYPES,
          maxConcurrent: 2,
          maxDepth: 2,
          artifacts: { policy: 'warn' },
          // 父轮次先结束，页面收到后台通知后发起 followup。
          keepAlive: false,
          retry: { attemptTimeoutMs: Number(process.env.SUBAGENT_ATTEMPT_TIMEOUT_MS || 600000) },
          ask: { timeoutMs: 180_000 },
        },
      }
      : {}),
    // 上下文控制：窗口 / 压缩阈值 / 输出预留。SDK 默认开启，裁剪目标是
    // messageBudget（窗口 − 输出预留），首轮总是走 ContextManager，usage 锚定照常可见。
    // 不再显式传 tokenBudget —— 那会把裁剪目标钉死在 120000，盖过小窗口演示。
    context: contextOptionsFor(config),
    // Spill：单条工具结果超过上限时转存，模型侧只留头尾摘要 + 取回地址。
    // 未配置（SPILL=0）时 agent._spill 恒为 null，工具结果逐字节与从前一致。
    // Node 侧默认落临时文件目录；spill_read 工具自动注入并注册为基础工具。
    ...(ENABLE_SPILL
      ? {
        spill: {
          maxToolResultBytes: SPILL_MAX_BYTES,
          onWarn: msg => console.warn('[spill]', msg),
        },
      }
      : {}),
    // Demo 场景下 8 轮已经够覆盖 ask_user + tool_call + synth 的典型组合；
    // 默认值 300 太大，真跑起来会让用户以为卡住。subagent 开启后一轮对话里可能要
    // 「派活 → 等 → 收结果 → 起下一个节点 → 收尾」,8 轮不够用。
    maxRounds: ENABLE_SUBAGENTS ? 16 : 8,
  })
  // 账本跟着 Agent 走:每次重建(切策略 / 新会话)都清空,否则新会话会挂着上一轮的流水。
  activityLedger.clear()
  created.on('round.start', (p) => activityLedger.onRoundStart(p))
  created.on('tool.call', (p) => activityLedger.onToolCall(p))
  // 终态事件标记该 agent 可被淘汰——账本永不淘汰非终态条目(见 activity.js 头部注释)。
  created.on('agent.succeeded', (p) => activityLedger.markTerminal(p.agentId))
  created.on('agent.failed', (p) => activityLedger.markTerminal(p.agentId))
  created.on('agent.cancelled', (p) => activityLedger.markTerminal(p.agentId))
  return created
}

let agent = createAgent('react')

async function buildContextSnapshot(agent) {
  if (!agent) {
    return {
      tracks: { all: [], visible: [], model: [], artifacts: [] },
      counts: { all: 0, visible: 0, model: 0, artifacts: 0 },
    }
  }
  const all = await agent.getHistory('all')
  const visible = await agent.getHistory('visible')
  const model = await agent.getHistory('model')
  const artifacts = await agent.getArtifacts()
  return {
    tracks: { all, visible, model, artifacts },
    counts: {
      all: all.length,
      visible: visible.length,
      model: model.length,
      artifacts: artifacts.length,
    },
  }
}

/**
 * 订阅 agent 的遥测事件，把每一条事件通过 res (SSE) 转发给浏览器。
 * 注册于 chat() 前，在 session.end 后自动解绑，避免跨请求泄漏。
 * 返回解绑函数。
 */
function pipeTelemetry(agent, res) {
  if (!agent) return () => {}
  const types = [
    'session.start', 'session.end', 'round.start', 'round.end', 'llm.call', 'tool.call',
    // 上下文组装：带 tokenConfidence（usage / estimated）与各区段计价。
    // 面板上能直接看到「这一轮的 token 数是实测锚定的还是纯估的」。
    'context.assembled',
    // 上下文压缩：token 阈值触发的摘要（changed=true 表示真的写入了摘要）与失败退化。
    'context.compacted', 'context.compact_failed',
    // subagent 系统的事件。列在这里而不是订阅 '*' —— 事件流面板是给人看的,
    // 图的每一次 tick 都推过去会把真正重要的几条淹掉。
    'agent.spawn', 'agent.state', 'agent.succeeded', 'agent.failed', 'agent.cancelled',
    'graph.declared', 'graph.node.ready', 'graph.node.started', 'graph.node.settled', 'graph.closed',
    'artifact.write', 'artifact.conflict',
    'ask.user', 'ask.answered', 'ask.cancelled',
    'run.keep_alive.timeout', 'run.keep_alive.gave_up', 'run.wakeup', 'agent.retry',
  ]
  const listeners = []
  for (const t of types) {
    const fn = (payload) => {
      // 包装一层 `type: 'telemetry'`，避免和已有 stream 事件（delta / tool_start 等）
      // 的 type 空间冲突；前端通过 `event.type === 'telemetry'` 识别。
      try {
        const event = {
          type: 'telemetry',
          name: t,
          payload,
          ...(t === 'llm.call' ? { modelCall: summarizeDemoLlmCall(payload) } : {}),
        }
        res.write(`data: ${JSON.stringify(event)}\n\n`)
      } catch (_) { /* connection closed */ }
    }
    agent.on(t, fn)
    listeners.push([t, fn])
  }
  return () => { for (const [t, fn] of listeners) agent.off(t, fn) }
}

/**
 * subagent 面板要的一切:agent 列表、每张图的节点、产物轨、待回答的提问。
 * 前端在一次对话进行中轮询它 —— 后台 agent 的进展不走 SSE 的 delta 通道,
 * 只靠事件流的话面板上看不到"现在有几个在跑"。
 */
async function buildSubagentSnapshot(agent) {
  if (!agent?.subagents) {
    return { enabled: false, types: [], agents: [], graphs: [], artifacts: [], questions: [] }
  }
  const rt = agent.subagents
  const graphs = [...rt.graphs.values()].map((entry) => ({
    graphId: entry.graphId,
    label: entry.label ?? null,
    state: entry.state,
    active: entry.graphId === rt.activeGraphId,
    nodes: [...entry.graph.nodes.keys()].map((id) => {
      const n = entry.graph.get(id)
      return {
        nodeId: n.nodeId,
        description: n.description,
        state: n.state,
        dependsOn: n.dependsOn ?? [],
        agentId: n.agentId ?? null,
        blockedReason: n.blockedReason ?? null,
      }
    }),
  }))
  return {
    enabled: true,
    pendingMessages: agent._pendingInjections.length,
    types: listAgentTypes().map(t => ({ name: t.name, description: t.description })),
    // toStatus() 是一份不含函数、不含 apiKey 的快照 —— 直接下发给浏览器是安全的。
    agents: rt.registry.list({ includeFinished: true }).map((h) => {
      const status = h.toStatus()
      return { ...status, activity: activityLedger.snapshot(status.agentId) }
    }),
    graphs,
    artifacts: await agent.getArtifacts(),
    questions: agent.pendingQuestions(),
    main: activityLedger.snapshot('main'),
  }
}

let chatting = false
const server = createServer(async (req, res) => {
  // 静态页面
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    const html = await readFile(new URL('./index.html', import.meta.url), 'utf-8')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(html)
    return
  }

  // 浏览器端 Demo(browser.html) —— 直接在浏览器里跑 Agent,通过 /mcp-call
  // 代理使用服务端挂载的 MCP 工具。API key 留在前端配置栏(浏览器 demo
  // 的已知权衡)。
  if (req.method === 'GET' && req.url === '/browser') {
    const html = await readFile(new URL('./browser.html', import.meta.url), 'utf-8')
    // 替换 bundle 的相对路径,让它在 server 路由下也能加载
    const patched = html.replace('../dist/lll-web-agent.js', '/bundle.js')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(patched)
    return
  }

  // Browser demo helper is a credential-free classic script so browser.html remains usable
  // both through this server and directly via file:// during local UI work.
  if (req.method === 'GET' && req.url === '/lib/browser-model-config.js') {
    const js = await readFile(new URL('./lib/browser-model-config.js', import.meta.url), 'utf-8')
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(js)
    return
  }

  // 浏览器端 Demo 用的 IIFE bundle
  if (req.method === 'GET' && req.url === '/bundle.js') {
    try {
      const js = await readFile(new URL('../dist/lll-web-agent.js', import.meta.url))
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
      res.end(js)
    } catch (_err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('bundle 未构建。请先运行 `npm run build` 生成 dist/lll-web-agent.js')
    }
    return
  }

  // SSE 聊天接口
  if (req.method === 'POST' && req.url === '/chat') {
    if (chatting) { res.writeHead(409); res.end('A conversation is already running'); return }
    let body = ''
    for await (const chunk of req) body += chunk
    const { message, followup } = JSON.parse(body)
    if (chatting) { res.writeHead(409); res.end('A conversation is already running'); return }
    chatting = true

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    })

    // 订阅遥测事件并转发到 SSE。`unsubscribe` 在 finally 中调用以避免跨请求泄漏。
    // MCP 的进度 / 日志 / 交互请求(填表、确认、授权)也走这条流。
    const unsubscribe = pipeTelemetry(agent, res)
    const detachMcp = mcpHost.attach(res)

    try {
      if (followup) {
        const answer = await agent.followup()
        if (answer != null) res.write(`data: ${JSON.stringify({ type: 'done', content: answer, stopReason: agent.lastStopReason })}\n\n`)
      } else {
        for await (const event of agent.stream(message)) {
          res.write(`data: ${JSON.stringify(event)}\n\n`)
        }
      }
      // 把本次运行的聚合指标一起下发，前端可以直接渲染。
      const lastRun = agent.getLastRunMetrics()
      const session = agent.getSessionMetrics()
      const modelStatus = buildDemoModelStatus(currentModelConfig, agent)
      res.write(`data: ${JSON.stringify({ type: 'metrics', lastRun, session, modelStatus })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'model_status', modelStatus })}\n\n`)
      const context = await buildContextSnapshot(agent)
      res.write(`data: ${JSON.stringify({ type: 'context', context }, redactDemoContextJson)}\n\n`)
      // 一轮结束时再补一份 subagent 快照 —— 后台 agent 可能在这一轮里刚 settle,
      // 面板不该停在最后一次轮询看到的中间态。
      const subagents = await buildSubagentSnapshot(agent)
      res.write(`data: ${JSON.stringify({ type: 'subagents', subagents })}\n\n`)
    } catch (err) {
      res.write(`data: ${JSON.stringify({ type: 'error', message: err.message })}\n\n`)
    } finally {
      unsubscribe()
      detachMcp()
      chatting = false
    }
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }

  // 当前会话的 RuntimeHistory 轨道快照。
  if (req.method === 'GET' && req.url === '/context') {
    const context = await buildContextSnapshot(agent)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify(context, redactDemoContextJson))
    return
  }

  // ==================== Subagent 面板 ====================

  // 全量快照:agent / 图节点 / 产物 / 待答提问。前端在对话进行中轮询。
  if (req.method === 'GET' && req.url === '/agents') {
    const snapshot = await buildSubagentSnapshot(agent)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify(snapshot))
    return
  }

  // 只要待答提问 —— 轮询频率比全量快照高,单独开一个省带宽。
  if (req.method === 'GET' && req.url === '/questions') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify({ questions: agent?.pendingQuestions?.() ?? [] }))
    return
  }

  // 定向回答某一个提问。`askId` 是必须的:多个 agent 可能同时在问,
  // 按 askId 路由才能保证答案回到问它的那一个,也才允许乱序回答。
  if (req.method === 'POST' && req.url === '/answer') {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('Access-Control-Allow-Origin', '*')
    try {
      const { askId, answer, cancel, reason } = JSON.parse(body || '{}')
      if (!askId) throw new Error('askId 必填')
      const ok = cancel
        ? agent.cancelQuestion(askId, reason ?? '用户放弃回答')
        : agent.answerQuestion(askId, String(answer ?? ''))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      // ok=false 不是错误:两条应答通道是竞速的,后到的那条静默 no-op。
      res.end(JSON.stringify({ ok, note: ok ? undefined : '该提问已被回答或已失效' }))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: err?.message ?? String(err) }))
    }
    return
  }

  // 重置会话
  if (req.method === 'POST' && req.url === '/reset') {
    agent?.reset()
    // 重建 Agent,而不是只 reset()。`reset()` 会取消在跑的 subagent,但 AgentRegistry
    // 按 `retainCompleted` 保留已完成的 handle(这是设计:`send_message` 还能唤醒它们),
    // 所以只 reset 的话"新会话"面板里会挂着上一轮那批 agent。对一个叫"新会话"的按钮来说
    // 那是假象。共享 MCPManager 不随 Agent 重建，连接、OAuth token 与持久化配置均保留。
    agent = createAgent(currentStrategy)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end('{"ok":true}')
    return
  }

  // 切换执行策略。模型配置与共享 MCPManager 保持不变。
  if (req.method === 'POST' && req.url === '/strategy') {
    let body = ''
    for await (const chunk of req) body += chunk
    const { strategy } = JSON.parse(body)
    agent = createAgent(strategy)
    console.log(`策略切换为: ${strategy}`)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify({ ok: true, strategy: currentStrategy }))
    return
  }

  // 兼容既有页面的扁平字段，同时提供一份严格白名单的模型状态。
  if (req.method === 'GET' && req.url === '/strategy') {
    const modelStatus = buildDemoModelStatus(currentModelConfig, agent)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify({
      strategy: currentStrategy,
      provider: modelStatus.provider,
      protocol: modelStatus.protocol,
      model: modelStatus.model,
      vision: modelStatus.vision,
      reasoningEffort: modelStatus.reasoningEffort,
      context: agent?.context ?? null,
      modelConfig: modelStatus,
    }))
    return
  }

  // 服务端页面的模型配置入口。请求体只接受无凭据字段；API key 始终从服务端
  // 环境按 provider 选择。应用配置会重建 Agent（清空会话），共享 MCPManager 保持存活。
  if (req.url === '/model-config' && (req.method === 'GET' || req.method === 'POST')) {
    res.setHeader('Access-Control-Allow-Origin', '*')
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, config: buildDemoModelStatus(currentModelConfig, agent) }))
      return
    }
    if (chatting) {
      res.writeHead(409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'A conversation is already running' }))
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    try {
      const parsed = JSON.parse(body || '{}')
      const patch = parsed.config ?? parsed
      const nextConfig = patchDemoModelConfig(currentModelConfig, patch)
      const nextApiKey = resolveDemoApiKey(process.env, nextConfig.provider)
      if (!nextApiKey) throw new Error(`provider=${nextConfig.provider} 没有配置服务端 API Key`)
      const replacement = createAgent(currentStrategy, nextConfig, nextApiKey)
      agent?.reset()
      currentModelConfig = nextConfig
      currentApiKey = nextApiKey
      agent = replacement
      const config = buildDemoModelStatus(currentModelConfig, agent)
      console.log(`模型配置: provider=${config.provider}, protocol=${config.protocol}, model=${config.model}`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, config }))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: err?.message ?? String(err) }))
    }
    return
  }

  // 改思考强度。`agent.reasoningEffort` 每次请求现读，所以不重建 Agent、不清空对话；
  // 同模型的 subagent 在派生那一刻读父级，之后派出的也跟着变。null / '' = 不发。
  if (req.method === 'POST' && req.url === '/reasoning') {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('Access-Control-Allow-Origin', '*')
    try {
      const { reasoningEffort } = JSON.parse(body || '{}')
      currentModelConfig = patchDemoModelConfig(currentModelConfig, { reasoningEffort })
      if (agent) agent.reasoningEffort = currentModelConfig.reasoningEffort ?? null
      console.log(`思考强度: ${currentModelConfig.reasoningEffort ?? '(不发送)'}`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, reasoningEffort: currentModelConfig.reasoningEffort ?? null }))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: err?.message ?? String(err) }))
    }
    return
  }

  // ==================== MCP:贴配置即接入 ====================
  // 浏览器把 MCP Server README 里的 mcpServers 配置贴到这里(JSON / JSONC / Markdown 都行),
  // 服务端解析 → 连接 → 工具经 Agent 的订阅自动进入下一轮对话。
  if (req.method === 'POST' && req.url === '/mcp-config') {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('Access-Control-Allow-Origin', '*')
    try {
      const { config } = JSON.parse(body || '{}')
      if (typeof config !== 'string' && typeof config !== 'object') throw new Error('config 必填(字符串或对象)')
      const added = mcpHost.manager.addServers(config)
      for (const n of added) persistedServers.add(n)
      await saveMcpConfig()
      if (agent) {
        agent._mcpConnectPromise = null // 允许新一轮重新连接新增的服务端
        await agent.connectMCPServers()
      } else {
        await mcpHost.manager.connectAll()
      }
      const status = mcpHost.manager.status().filter((s) => added.includes(s.name))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, added, status, warnings: mcpHost.manager.warnings.slice(-20) }))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: err?.message ?? String(err), variables: err?.variables }))
    }
    return
  }

  // 当前服务端配置（宿主持久化用的导出结果；浏览器端「重新接入」也读它）。
  if (req.method === 'GET' && req.url === '/mcp-servers') {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      ok: true,
      config: mcpHost.manager.exportServers(),
      persisted: [...persistedServers],
    }))
    return
  }

  // 移除贴配置接入的服务端（body { name }；不传则全部移除）。预设挂载走 /mcp-disconnect。
  if (req.method === 'POST' && req.url === '/mcp-remove') {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('Access-Control-Allow-Origin', '*')
    try {
      const parsed = JSON.parse(body || '{}')
      const names = parsed.name ? [parsed.name] : [...mcpHost.manager.serverNames]
      const removed = []
      for (const n of names) {
        if (await mcpHost.manager.removeServer(n)) {
          removed.push(n)
          persistedServers.delete(n)
        }
      }
      await saveMcpConfig()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, removed }))
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: err?.message ?? String(err) }))
    }
    return
  }

  // 页面上"填入示例"：返回一段可直接贴的 README 片段。
  if (req.method === 'GET' && req.url === '/mcp-sample-config') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify({
      readme: sampleMcpReadme({ workspaceUrl: MCP_SAMPLE_INCLUDE_CLOUD ? workspaceServer?.url : undefined }),
      workspaceAvailable: Boolean(workspaceServer),
    }))
    return
  }

  // 需要用户处理的交互：服务端的 elicitation 表单 / URL 链接、破坏性工具的确认。
  if (req.method === 'GET' && req.url === '/mcp-interactions') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify({ pending: mcpHost.pending() }))
    return
  }

  if (req.method === 'POST' && req.url === '/mcp-respond') {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('Access-Control-Allow-Origin', '*')
    try {
      const { id, approved, action, content } = JSON.parse(body || '{}')
      const ok = mcpHost.respond(id, { approved, action, content })
      res.writeHead(ok ? 200 : 409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok }))
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: err?.message ?? String(err) }))
    }
    return
  }

  // OAuth 回调页：redirect_uri 指到这里;按 state 找到发起授权的服务端换 token,
  // 首次授权会连上,追加授权会唤醒等着的工具调用。
  if (req.method === 'GET' && req.url.startsWith('/mcp-oauth/callback')) {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`)
    const ok = !url.searchParams.has('error')
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    if (!ok) {
      res.end('<meta charset="utf-8"><p>没有完成授权，请回到应用重试。</p>')
      return
    }
    try {
      await mcpHost.manager.handleAuthorizationCallback(url.href)
      res.end('<meta charset="utf-8"><p>授权完成，可以关闭这个页面回到应用。</p>')
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<meta charset="utf-8"><p>授权失败：${String(err?.message ?? err).replace(/[<>&]/g, '')}</p>`)
    }
    return
  }

  // 当前挂载的 MCP 工具状态(供前端徽章展示)
  if (req.method === 'GET' && req.url === '/mcp-status') {
    const connections = []
    for (const [name, entry] of mcpConnections) {
      const serializedTools = entry.tools.map((t) => serializeMcpToolForBrowser(t))
      connections.push({
        name,
        toolCount: entry.tools.length,
        toolNames: serializedTools.map((t) => t.name),
        toolSummaries: entry.tools.map((t) => formatMcpToolSummary(t)),
        tools: serializedTools.map((t) => ({
          name: t.name,
          title: t.title,
          rawName: t.rawName,
          serverName: t.serverName,
          taskSupport: t.execution?.taskSupport,
          outputSchema: t.outputSchema,
        })),
        command: entry.spec.command,
      })
    }
    const allTools = getAllMcpTools()
    const allSerializedTools = allTools.map((t) => serializeMcpToolForBrowser(t))
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    const managed = mcpHost.manager.status()
    const managedTools = mcpHost.manager.getTools({ approval: false })
    const allNames = [...allTools.map((t) => t.name), ...managedTools.map((t) => t.name)]
    res.end(JSON.stringify({
      connected: mcpConnections.size > 0 || managed.some((m) => m.status === 'connected'),
      connections,
      managed,
      interactions: mcpHost.pending(),
      toolCount: allNames.length,
      toolNames: allNames,
      toolSummaries: [...allTools, ...managedTools].map((t) => formatMcpToolSummary(t)),
      serverName: connections.length === 1 ? connections[0].name : undefined,
      presets: MCP_PRESETS,
      oauthCallbackPath: '/mcp-oauth/callback',
      sampleIncludesCloud: MCP_SAMPLE_INCLUDE_CLOUD,
    }))
    return
  }

  // 浏览器面板:挂载一个 MCP server(追加,不影响已有)
  if (req.method === 'POST' && req.url === '/mcp-connect') {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('Access-Control-Allow-Origin', '*')
    try {
      const parsed = JSON.parse(body || '{}')
      let spec
      if (parsed.preset) {
        const p = MCP_PRESETS.find((x) => x.id === parsed.preset)
        if (!p) throw new Error(`未知预设: ${parsed.preset}`)
        spec = { command: p.command, args: p.args, name: p.name, env: p.env }
      } else {
        spec = parsed
      }
      const tools = await connectMcp(spec)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        serverName: spec.name,
        toolCount: tools.length,
        toolNames: tools.map((t) => t.name),
        toolSummaries: tools.map((t) => formatMcpToolSummary(t)),
        tools: tools.map((t) => serializeMcpToolForBrowser(t)),
        totalConnections: mcpConnections.size,
      }))
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: err?.message ?? String(err) }))
    }
    return
  }

  // 浏览器面板:卸载 MCP server。body: { name? } 不传则卸载全部
  if (req.method === 'POST' && req.url === '/mcp-disconnect') {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('Access-Control-Allow-Origin', '*')
    try {
      const parsed = JSON.parse(body || '{}')
      await disconnectMcp(parsed.name || undefined)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, remaining: mcpConnections.size }))
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: err?.message ?? String(err) }))
    }
    return
  }

  // 浏览器端 MCP 工具代理 —— 返回所有已挂载 server 的工具清单。
  if (req.method === 'GET' && req.url === '/mcp-tools') {
    const allTools = [...getAllMcpTools(), ...mcpHost.manager.getTools({ approval: false })]
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify({
      tools: allTools.map((t) => serializeMcpToolForBrowser(t)),
    }))
    return
  }

  // 浏览器端 MCP 工具代理 —— 转发 execute 调用。
  if (req.method === 'POST' && req.url === '/mcp-call') {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('Access-Control-Allow-Origin', '*')
    try {
      const { name, arguments: args } = JSON.parse(body)
      // 浏览器代理执行走原始工具:确认 / 追加授权只在服务端 Agent 的对话里做,
      // 浏览器端 Agent 的调用由它自己的 hooks 把关。
      const allTools = [...getAllMcpTools(), ...mcpHost.manager.getTools({ approval: false })]
      const tool = allTools.find((t) => t.name === name)
      if (!tool) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: `MCP tool not found: ${name}` }))
        return
      }
      const result = await tool.execute(args ?? {})
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ result }))
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: err?.message ?? String(err) }))
    }
    return
  }

  // 技能状态(供前端徽章/面板展示)。enabled=false 时前端隐藏面板。
  if (req.method === 'GET' && req.url === '/skills-status') {
    const skills = skillSource
      ? skillSource.list().map((d) => ({
          name: d.name,
          description: d.description,
          version: d.version,
          files: d.files.filter((f) => f !== 'SKILL.md'),
          hidden: d.disableModelInvocation,
        }))
      : []
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify({ enabled: ENABLE_SKILLS, dir: SKILLS_DIR, count: skills.length, skills }))
    return
  }

  // HTTP SkillProvider wire 协议 —— 浏览器端 Agent 的技能数据源。
  //   GET /skill-source/manifest.json
  //   GET /skill-source/skills/<name>/<relPath>
  if (req.method === 'GET' && req.url === '/skill-source/manifest.json') {
    if (!skillSource) {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
      res.end(JSON.stringify({ error: 'skills disabled (demo/skills not found)' }))
      return
    }
    const manifest = await buildSkillManifest()
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify(manifest))
    return
  }

  if (req.method === 'GET' && req.url.startsWith('/skill-source/skills/')) {
    res.setHeader('Access-Control-Allow-Origin', '*')
    try {
      const rel = decodeURIComponent(req.url.slice('/skill-source/skills/'.length))
      const target = resolve(SKILLS_DIR, rel)
      // 防目录穿越:解析后必须仍在 SKILLS_DIR 内
      if (!skillSource || rel.length === 0 || (target !== SKILLS_DIR && !target.startsWith(SKILLS_DIR + sep))) {
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end('Not Found')
        return
      }
      const content = await readFile(target, 'utf8')
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(content)
    } catch (_err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('Not Found')
    }
    return
  }

  // 当前会话的累计指标（Session_Metrics）与安全模型观测摘要。
  if (req.method === 'GET' && req.url === '/metrics') {
    const session = agent?.getSessionMetrics?.() ?? null
    const lastRun = agent?.getLastRunMetrics?.() ?? null
    const modelStatus = buildDemoModelStatus(currentModelConfig, agent)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
    res.end(JSON.stringify({ lastRun, session, modelStatus }))
    return
  }

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    })
    res.end()
    return
  }

  res.writeHead(404)
  res.end('Not Found')
})

// 先加载 MCP 工具(如果配置了),再启动 HTTP 服务。这样 agent 构造时就能
// 拿到正确的 tools 数组;未配置 MCP_SERVER_CMD 时 loadMcpFromEnv 直接 return,
// 对向后兼容无影响。connectMcp 内部已重建 agent。
await loadMcpFromEnv()

// 加载 server 侧技能注册表(/skills-status 与 /skill-source/* 的数据源)。
// 失败不阻塞启动 —— 单技能解析失败注册表内部已 warn+skip。
if (skillSource) {
  try {
    await skillSource.load()
  } catch (err) {
    console.warn(`[skills] 技能目录加载失败: ${err.message}`)
  }
}

// 启动 HTTP server —— 端口被占时自动 +1 重试(最多试 10 次)
function startServer(port, retries = 10) {
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && retries > 0) {
      console.warn(`端口 ${port} 已被占用,尝试 ${port + 1}...`)
      startServer(port + 1, retries - 1)
    } else {
      console.error(`无法启动 server: ${err.message}`)
      process.exit(1)
    }
  })
  server.listen(port, () => {
    const actualPort = server.address().port
    mcpHost.setRedirectUrl(`http://localhost:${actualPort}/mcp-oauth/callback`)
    // 持久化恢复的服务端此时才连：OAuth 需要重新授权时，回调地址已经可用。
    mcpHost.manager.connectAll().catch(() => {})
    console.log(`Demo 运行中: http://localhost:${actualPort}`)
    console.log(`  • 服务端 Agent: http://localhost:${actualPort}/`)
    console.log(`  • 浏览器端 Agent: http://localhost:${actualPort}/browser`)
    const modelStatus = buildDemoModelStatus(currentModelConfig, agent)
    if (modelStatus.credentialConfigured) {
      console.log(`模型: provider=${modelStatus.provider}, protocol=${modelStatus.protocol}, model=${modelStatus.model}`)
      console.log(`端点: ${modelStatus.url ?? '(未解析)'}`)
    }
    console.log(`视觉输入: ${modelStatus.vision ? '开启' : '关闭（模型能看图时用 VISION=1 / ANTHROPIC_VISION=1 / OPENAI_RESPONSES_VISION=1 开启）'}`)
    console.log(`默认策略: ${currentStrategy}`)
    console.log(`思考强度: ${modelStatus.reasoningEffort ?? '(不发送，用供应商默认；页面设置里可改，或 REASONING_EFFORT=high)'}`)
    if (modelStatus.protocol === 'anthropic-messages') {
      console.log(`Anthropic: version=${modelStatus.anthropic.version}, beta=${modelStatus.anthropic.beta.join(',') || '(无)'}, thinking=${modelStatus.anthropic.thinking?.type ?? '(省略)'}, maxOutputTokens=${modelStatus.maxOutputTokens ?? 4096}`)
    }
    if (modelStatus.protocol === 'openai-responses') {
      console.log(`Responses: store=${modelStatus.responses.store ?? '(默认)'}, include=${modelStatus.responses.include.join(',') || '(无)'}, reasoningSummary=${modelStatus.responses.reasoningSummary ?? '(省略)'}, maxOutputTokens=${modelStatus.maxOutputTokens ?? '(不发送)'}`)
    }
    if (mcpConnections.size > 0) {
      const names = [...mcpConnections.keys()].join(', ')
      console.log(`MCP: 已挂载 ${getAllMcpTools().length} 个工具 (servers: ${names})`)
    } else {
      console.log(`MCP: 未挂载 (可从浏览器面板一键挂载,或设置 MCP_SERVER_CMD 环境变量)`)
    }
    console.log(`动态 MCP (load_mcp_server 元工具): ${ENABLE_DYNAMIC_MCP ? '已启用 (LLM 可在对话中自主加载)' : '未启用 (设 DYNAMIC_MCP=1 开启)'}`)
    console.log(`MCP 配置式接入: 浏览器面板里可贴 mcpServers 配置${workspaceServer ? `（示例服务端 ${workspaceServer.url}）` : ''}`)
    console.log(`MCP 持久化: 配置 ${MCP_CONFIG_FILE}，凭据 ${MCP_AUTH_FILE}（贴进来的服务端与 OAuth 授权重启后自动恢复）`)
    if (ENABLE_SKILLS) {
      const names = skillSource.list().map((d) => d.name).join(', ') || '(空)'
      console.log(`Skills: 已加载 ${skillSource.list().length} 个技能 (${names}),目录: ${SKILLS_DIR}`)
    } else {
      console.log(`Skills: 未启用 (技能目录不存在: ${SKILLS_DIR})`)
    }
    if (!ENABLE_SUBAGENTS) {
      console.log('Subagent: 未启用 (SUBAGENTS=0)')
    } else if (!agent) {
      // 没有 key 就没有服务端 Agent,类型也就没被注册过 —— 这时候报"已启用"
      // 会让人对着一个不存在的 agent 找问题。
      console.log('Subagent: 配置已开启,但服务端 Agent 未创建(缺 API Key);/browser 页面里的 Agent 不受影响')
    } else {
      console.log(`Subagent: 已启用 —— ${SUBAGENT_TOOL_NAMES.length} 个元工具, `
        + `类型: ${listAgentTypes().map(t => t.name).join(', ')} (设 SUBAGENTS=0 关闭)`)
    }
  })
}
startServer(PORT)

// 优雅关机:关闭所有 MCP client 避免子进程泄漏
async function shutdown() {
  await disconnectMcp()  // 卸载全部面板/环境变量挂载的 MCP server
  // 关闭 LLM 通过 load_mcp_server 运行时加载的 MCP client(enableDynamicMCP 启用时)
  try { await agent?.closeMCPClients?.() } catch { /* ignore */ }
  // 后台 subagent 会跨 chat() 存活,不收尾进程不会自然退出;同时 reject 掉所有
  // 待答提问,避免悬挂的 Promise 卡住退出。
  try { await agent?.closeSubagents?.() } catch { /* ignore */ }
  try { await mcpHost.close() } catch { /* ignore */ }
  try { await workspaceServer?.close() } catch { /* ignore */ }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

// 防止未捕获的异常导致服务器崩溃
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err.message)
})
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err.message || err)
})
