/**
 * MCP 配置即接入 —— 把 MCP Server README 里的那段配置原样交给 Agent。
 *
 * 示例服务端是 `demo/mcp-servers/workspace-server.js`（团队知识库，覆盖 MCP 2025-11-25
 * 的全部协议能力）。同一份 README 里挂两个服务端：
 *
 *   - workspace        本地 stdio 子进程（照抄 README 的 command / args / env）
 *   - workspace-cloud  远程 Streamable HTTP，开着 OAuth（授权码 + PKCE，初始只给 notes:read）
 *
 * 这是**混合**用例：每一幕都把新能力和一项既有能力放在一起跑。
 *
 *   1. 贴 README → 连接；远程服务端走 OAuth（本机回环回调）；意图识别 + 工具过滤 + 默认摘要 memory 同场
 *   2. 资源与提示词：模型用 mcp_read_resource / mcp_get_prompt
 *   3. elicitation（服务端要用户填表）+ 审批（破坏性工具先问人）
 *   4. sampling：服务端借 Agent 自己的模型做总结，以及 sampling 带工具（真实供应商）
 *   5. progress + logging + tasks（长任务进度、日志、以 task 方式执行的工具）
 *   6. 追加授权：只读 token 调写工具 → 403 insufficient_scope → 用户同意 → 自动重试
 *   7. 子 Agent 用 MCP 工具（工具按名从父级下发）
 *   8. 会话过期 → 透明重新握手；reset() 不拆配置式服务端；最后统一关闭
 *   9. 持久化：exportServers / importServers 往返；文件凭据存储模拟"应用重启"后免授权；
 *      removeServer 清凭据；pruneCredentials 清孤儿
 *
 * 断言判的是**发生了什么**（调了哪个工具、服务端收到了什么、状态对不对），不是模型措辞；
 * 任一条不成立以非 0 退出。
 *
 * "用户"的动作（在授权页点允许、填表、确认删除）默认由脚本代做，并在输出里标明；
 * `INTERACTIVE=1` 时改为真的问你（授权链接请自己在浏览器里打开）。
 *
 * 运行（需要真实 API Key）：
 *
 *   OPENAI_API_KEY=sk-xxx node examples/mcp-config.js
 *   DEEPSEEK_API_KEY=sk-xxx node examples/mcp-config.js
 *   PROVIDER=xiaomi MIMO_API_KEY=sk-xxx MODEL=mimo-v2.6-pro LLM_URL=https://.../v1/chat/completions node examples/mcp-config.js
 */
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Agent, MCPManager, createFileAuthStorage } from '../src/index.js'
import { startWorkspaceServer } from '../demo/mcp-servers/workspace-server.js'

// ---------------------------------------------------------------------------
// 0. 配置
// ---------------------------------------------------------------------------

const KEY_BY_PROVIDER = {
  openai: process.env.OPENAI_API_KEY,
  deepseek: process.env.DEEPSEEK_API_KEY,
  qwen: process.env.DASHSCOPE_API_KEY || process.env.QWEN_API_KEY,
  moonshot: process.env.MOONSHOT_API_KEY,
  zhipu: process.env.ZHIPU_API_KEY,
  'x-grok': process.env.XAI_API_KEY || process.env.GROK_API_KEY,
  xiaomi: process.env.MIMO_API_KEY,
}
const DEFAULT_MODEL = { openai: 'gpt-4o-mini', deepseek: 'deepseek-chat' }
const PROVIDER = process.env.PROVIDER || Object.keys(KEY_BY_PROVIDER).find((p) => KEY_BY_PROVIDER[p]) || 'openai'
const API_KEY = KEY_BY_PROVIDER[PROVIDER] || process.env.LLM_API_KEY
const MODEL = process.env.MODEL || DEFAULT_MODEL[PROVIDER]
const LLM_URL = process.env.LLM_URL || undefined
const INTERACTIVE = process.env.INTERACTIVE === '1'
if (!API_KEY || !MODEL) {
  console.error(`需要 API Key 与模型（provider: ${PROVIDER}, model: ${MODEL ?? '(未设置)'}）：`)
  console.error('  OPENAI_API_KEY=sk-xxx node examples/mcp-config.js')
  console.error('  PROVIDER=<名> LLM_API_KEY=sk-xxx MODEL=<模型> [LLM_URL=...] node examples/mcp-config.js')
  process.exit(1)
}

const SERVER_ENTRY = fileURLToPath(new URL('../demo/mcp-servers/workspace-server.js', import.meta.url))
const failures = []
const check = (ok, label) => {
  console.log(`   ${ok ? '✓' : '✗'} ${label}`)
  if (!ok) failures.push(label)
}

// ---------------------------------------------------------------------------
// 1. 远程服务端（带 OAuth）—— 真实场景里它在别人的机器上，这里在本进程里起一个
// ---------------------------------------------------------------------------

const cloud = await startWorkspaceServer({ port: 0, auth: true, timeScale: 0.3 })

// 一段"从服务端 README 复制来的"配置：Markdown + JSONC，原样交给 Agent。
const README = `
# 团队知识库 MCP Server

## 本地运行

\`\`\`bash
node demo/mcp-servers/workspace-server.js
\`\`\`

## 在客户端里配置

把下面这段加进你的 \`mcpServers\`：

\`\`\`jsonc
{
  "mcpServers": {
    // 本地 stdio
    "workspace": {
      "command": "node",
      "args": ["${SERVER_ENTRY.replace(/\\/g, '\\\\')}"],
      "env": { "WORKSPACE_TEAM": "\${WORKSPACE_TEAM:-平台组}" },
    },
    // 远程（需要登录）
    "workspace-cloud": {
      "url": "${cloud.url}",
      "oauth": { "scope": "notes:read" },
    },
  },
}
\`\`\`
`

// ---------------------------------------------------------------------------
// 2. "用户"：授权页、表单、确认
// ---------------------------------------------------------------------------

const rl = INTERACTIVE ? createInterface({ input: process.stdin, output: process.stdout }) : null
const userLog = (s) => console.log(`   👤 ${s}`)

/** 代替用户在授权页点"允许"：打开页面、提交确认表单、浏览器跟随 302 回到本机回调。 */
async function clickAllow(authorizationUrl) {
  const html = await (await fetch(authorizationUrl)).text()
  const form = /<form method="post" action="([^"]+)"><input type="hidden" name="request_id" value="([^"]+)">/.exec(html)
  if (!form) throw new Error('授权页里没有确认表单')
  const res = await fetch(form[1], {
    method: 'POST',
    body: new URLSearchParams({ request_id: form[2], decision: 'approve' }),
    redirect: 'manual',
  })
  await fetch(res.headers.get('location')) // 浏览器回到 redirect_uri（本机回环监听）
}

const seen = { authUrls: [], elicitations: [], approvals: [], samplings: [], progress: [], logs: [], toolCalls: [] }

async function onAuthorizationUrl(url, { serverName }) {
  seen.authUrls.push({ serverName, scope: new URL(url).searchParams.get('scope') })
  if (INTERACTIVE) {
    console.log(`\n   🔐 ${serverName} 需要授权，请在浏览器打开：\n   ${url}\n`)
    return
  }
  userLog(`在 ${serverName} 的授权页点了"允许"（申请权限：${new URL(url).searchParams.get('scope')}）`)
  setTimeout(() => clickAllow(url).catch((e) => console.error('   授权页操作失败：', e.message)), 50)
}

async function onElicitation(req) {
  seen.elicitations.push(req)
  if (req.mode === 'url') {
    userLog(`打开链接完成操作：${req.url}`)
    return { action: 'accept' }
  }
  const fields = Object.entries(req.requestedSchema?.properties ?? {}).map(([k, v]) => `${v.title ?? k}`).join(' / ')
  console.log(`   📝 服务端请求填写表单：${req.message}（字段：${fields}）`)
  if (INTERACTIVE) {
    const yes = (await rl.question('   确认吗？[Y/n] ')).trim().toLowerCase() !== 'n'
    return yes ? { action: 'accept', content: { confirm: true, visibility: 'team' } } : { action: 'decline' }
  }
  userLog('勾选"确认创建"，可见范围选"全组"，提交')
  return { action: 'accept', content: { confirm: true, visibility: 'team', extraTags: '示例' } }
}

async function onApproval(req) {
  seen.approvals.push(req)
  const flags = req.annotations?.destructiveHint === false ? '' : '（可能有破坏性）'
  console.log(`   ⚠️  工具 ${req.serverName}/${req.rawName}${flags} 参数 ${JSON.stringify(req.args)}`)
  if (INTERACTIVE) return (await rl.question('   允许执行吗？[y/N] ')).trim().toLowerCase() === 'y'
  userLog('允许执行')
  return true
}

// ---------------------------------------------------------------------------
// 3. Agent：mcpServers 就是那段 README
// ---------------------------------------------------------------------------

const agent = new Agent({
  provider: PROVIDER,
  url: LLM_URL,
  apiKey: API_KEY,
  model: MODEL,
  simpleModel: MODEL,
  systemPrompt: '你是团队知识库助手。用户明确要求用某个工具时就照做；工具结果是事实来源，不要编造。请用中文简洁回答。',
  enableIntentRecognition: true, // 既有功能：意图识别 + 工具过滤（MCP 工具登记为 base tool，不会被滤掉）
  maxRounds: 12,
  mcpServers: README,
  mcp: {
    oauth: { loopback: true, onAuthorizationUrl },
    approval: { policy: 'destructive', approve: onApproval },
    elicitation: onElicitation,
    elicitationModes: ['form', 'url'],
    sampling: true, // 服务端的 sampling 请求由本 Agent 的模型回答
    approveSampling: async (params) => {
      seen.samplings.push({ tools: Array.isArray(params.tools) ? params.tools.map((t) => t.name) : [] })
      return true
    },
    roots: [process.cwd()],
    logLevel: 'info',
    onLog: (m) => seen.logs.push(m),
    onProgress: (p) => {
      seen.progress.push(p)
      console.log(`   ⏳ ${p.toolName} ${p.progress}/${p.total ?? '?'} ${p.message ?? ''}`)
    },
    clientOptions: { onStderr: () => {} },
  },
  subagents: {
    types: [{
      name: 'researcher',
      description: '只读检索：在团队知识库里查资料并汇报结论。',
      systemPrompt: '你是只读检索子 agent。用知识库工具查到事实后，先给结论再给出处（笔记 id）。',
      tools: ['mcp__workspace__search_notes', 'mcp__workspace__read_note'],
      maxRounds: 8,
    }],
    maxConcurrent: 1,
  },
})

agent.on('tool.call', (p) => seen.toolCalls.push({ name: p.name, ok: p.ok, agent: p.agentName ?? 'main' }))
const calledSince = (mark, name) => seen.toolCalls.slice(mark).some((c) => c.name === name && c.ok)

async function ask(title, prompt) {
  console.log(`\n${title}\n> ${prompt}`)
  const answer = await agent.chat(prompt)
  console.log(`< ${String(answer).replace(/\n+/g, '\n  ').slice(0, 600)}`)
  return answer
}

const statusOf = (name) => agent.mcp.status().find((s) => s.name === name)
async function waitFor(fn, ms = 20000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

try {
  // ── 幕 1 ─────────────────────────────────────────────────────────────────
  console.log('\n━━ 幕 1：贴 README → 连接（远程走 OAuth）')
  await agent.connectMCPServers()
  for (const w of agent.mcp.warnings) console.log(`   ⚠ ${w}`)
  check(statusOf('workspace')?.status === 'connected', 'stdio 服务端按 README 的 command / args / env 连上')
  check(statusOf('workspace-cloud')?.status === 'auth_required' || statusOf('workspace-cloud')?.status === 'connected', '远程服务端要求授权')
  check(await waitFor(() => statusOf('workspace-cloud')?.status === 'connected'), '用户授权后远程服务端自动连上（回环回调）')
  check(agent.tools.some((t) => t.name === 'mcp__workspace-cloud__search_notes'), '远程服务端的工具已进入 Agent')
  let mark = seen.toolCalls.length
  await ask('问一个需要查知识库的问题', '查一下知识库里关于"值班"的笔记，读最相关的那一篇，告诉我值班交接要注意什么。用 workspace 服务端的工具。')
  check(calledSince(mark, 'mcp__workspace__search_notes'), '模型调用了 search_notes')
  check(calledSince(mark, 'mcp__workspace__read_note'), '模型调用了 read_note（嵌入资源正文进入上下文）')

  // ── 幕 2 ─────────────────────────────────────────────────────────────────
  console.log('\n━━ 幕 2：资源与提示词')
  mark = seen.toolCalls.length
  await ask('读资源', '用 mcp_read_resource 读 workspace 服务端的 workspace://readme，用一句话说明这个知识库怎么用。')
  check(calledSince(mark, 'mcp_read_resource'), '模型调用了 mcp_read_resource')
  mark = seen.toolCalls.length
  await ask('取提示词模板', '用 mcp_get_prompt 取 workspace 服务端的 weekly_report 提示词（team=平台组），照着它给出周报的三个小标题。')
  check(calledSince(mark, 'mcp_get_prompt'), '模型调用了 mcp_get_prompt')

  // ── 幕 3 ─────────────────────────────────────────────────────────────────
  console.log('\n━━ 幕 3：elicitation + 审批')
  mark = seen.toolCalls.length
  let elicitBefore = seen.elicitations.length
  await ask('新建笔记（服务端会弹表单确认）', '用 workspace 服务端的 create_note 新建一篇笔记：标题"示例：发布检查单"，正文"发布前确认回滚方案和值班人"，标签"发布"。')
  check(calledSince(mark, 'mcp__workspace__create_note'), 'create_note 执行成功')
  check(seen.elicitations.length > elicitBefore, '服务端发来了 elicitation 表单并收到填写结果')
  const store = await agent.mcp.getClient('workspace').callTool('search_notes', { query: '示例：发布检查单' })
  const created = store.structuredContent?.results?.find((r) => r.title === '示例：发布检查单')
  check(Boolean(created), '新笔记确实写进了服务端')
  mark = seen.toolCalls.length
  const approvalsBefore = seen.approvals.length
  await ask('删除笔记（破坏性操作先问人）', `把刚才那篇笔记（id ${created?.id}）用 workspace 服务端的 delete_note 删掉。`)
  check(seen.approvals.slice(approvalsBefore).some((a) => a.rawName === 'delete_note'), 'delete_note 执行前问了用户')
  check(calledSince(mark, 'mcp__workspace__delete_note'), 'delete_note 执行成功')

  // ── 幕 4 ─────────────────────────────────────────────────────────────────
  console.log('\n━━ 幕 4：sampling（服务端借用本 Agent 的模型）')
  const samplingBefore = seen.samplings.length
  mark = seen.toolCalls.length
  await ask('总结笔记', '用 workspace 服务端的 summarize_notes 总结 n-001 和 n-002，把工具返回的总结原样告诉我。')
  check(calledSince(mark, 'mcp__workspace__summarize_notes'), 'summarize_notes 执行成功')
  check(seen.samplings.length > samplingBefore, '服务端发来 sampling 请求，由本 Agent 的模型回答')
  const toolSamplingBefore = seen.samplings.length
  mark = seen.toolCalls.length
  await ask('分诊问题（sampling 带工具）', '用 workspace 服务端的 triage_question 分诊这个问题："线上发布卡住了该找谁？"，把结论告诉我。')
  check(calledSince(mark, 'mcp__workspace__triage_question'), 'triage_question 执行成功')
  check(seen.samplings.slice(toolSamplingBefore).some((s) => s.tools.includes('lookup_owner')), 'sampling 请求带了工具（2025-11-25 sampling with tools）')

  // ── 幕 5 ─────────────────────────────────────────────────────────────────
  console.log('\n━━ 幕 5：progress + logging + tasks')
  const progressBefore = seen.progress.length
  mark = seen.toolCalls.length
  await ask('导出报表（长任务，带进度）', '用 workspace 服务端的 export_report 导出 markdown 格式的报表，告诉我报表第一行写了什么。')
  check(calledSince(mark, 'mcp__workspace__export_report'), 'export_report 执行成功')
  check(seen.progress.length > progressBefore, '收到进度通知')
  mark = seen.toolCalls.length
  await ask('重建索引（只能以 task 方式执行）', '用 workspace 服务端的 rebuild_index 重建索引，告诉我结果。')
  check(calledSince(mark, 'mcp__workspace__rebuild_index'), 'rebuild_index 以 task 方式执行完成')
  check(seen.logs.length > 0, `收到服务端日志 notifications/message（${seen.logs.length} 条）`)

  // ── 幕 6 ─────────────────────────────────────────────────────────────────
  console.log('\n━━ 幕 6：追加授权（远程服务端只给了 notes:read）')
  const authBefore = seen.authUrls.length
  mark = seen.toolCalls.length
  await ask('在远程知识库写笔记', '用 workspace-cloud 服务端的 create_note 新建笔记：标题"远程示例"，正文"追加授权测试"。')
  const stepUp = seen.authUrls.slice(authBefore).find((a) => a.serverName === 'workspace-cloud')
  check(Boolean(stepUp) && /notes:write/.test(stepUp.scope ?? ''), '403 insufficient_scope → 申请 notes:write')
  check(calledSince(mark, 'mcp__workspace-cloud__create_note'), '用户同意后自动重试成功')

  // ── 幕 7 ─────────────────────────────────────────────────────────────────
  console.log('\n━━ 幕 7：子 Agent 用 MCP 工具')
  let spawned = 0
  let succeeded = 0
  agent.on('agent.spawn', () => { spawned++ })
  agent.on('agent.succeeded', () => { succeeded++ })
  mark = seen.toolCalls.length
  await ask('派 researcher 子 agent', '派一个 researcher 子 agent 去知识库查"发布流程"有哪些步骤，等它回来后把结论告诉我。')
  await waitFor(() => succeeded > 0, 120000)
  check(spawned > 0 && succeeded > 0, 'researcher 子 agent 被派出并成功完成')
  check(seen.toolCalls.slice(mark).some((c) => c.agent !== 'main' && c.name.startsWith('mcp__workspace__')), '子 agent 调用了 MCP 工具')

  // ── 幕 8 ─────────────────────────────────────────────────────────────────
  console.log('\n━━ 幕 8：会话过期 + reset')
  cloud.expireSessions()
  mark = seen.toolCalls.length
  await ask('会话过期后继续用远程服务端', '用 workspace-cloud 服务端的 workspace_stats 告诉我一共有多少篇笔记。')
  check(calledSince(mark, 'mcp__workspace-cloud__workspace_stats'), '会话过期后调用照常成功')
  check(agent.mcp.getClient('workspace-cloud').sessionRecoveries >= 1, '客户端透明地重新握手了')
  agent.reset()
  check(agent.mcp.status().every((s) => s.status === 'connected'), 'reset() 不拆配置式服务端')
  mark = seen.toolCalls.length
  await ask('reset 之后', '用 workspace 服务端的 search_notes 搜"入职"，告诉我第一条结果的标题。')
  check(calledSince(mark, 'mcp__workspace__search_notes'), 'reset 之后工具照常可用')

  // ── 幕 9 ─────────────────────────────────────────────────────────────────
  console.log('\n━━ 幕 9：持久化（配置导出/导入 + 凭据复用 + 清理）')
  const exported = agent.mcp.exportServers()
  check(Boolean(exported.mcpServers.workspace?.command), 'exportServers() 还原出 stdio 的 command / args')
  check(exported.mcpServers['workspace-cloud']?.url === cloud.url, 'exportServers() 保留远程服务端的 url')

  const probe = new MCPManager({
    servers: { mcpServers: { probe: { url: 'https://example.test/mcp', headers: { Authorization: 'Bearer s3cret', 'X-Team': 'platform' } } } },
    config: { env: {} },
  })
  const masked = probe.exportServers({ redact: true }).mcpServers.probe.headers
  check(masked.Authorization === '***' && masked['X-Team'] === 'platform', 'exportServers({ redact: true }) 打码凭据、保留普通头')

  // 模拟"重启":文件凭据存储 + 导出的配置 → 新管理器直接复用 token,不再要授权。
  const stateDir = await mkdtemp(join(tmpdir(), 'lll-mcp-persist-'))
  try {
    const storage = createFileAuthStorage(join(stateDir, 'auth.json'))
    const managerOpts = (onAuth) => ({
      oauth: { storage, loopback: true, onAuthorizationUrl: onAuth },
      approval: { policy: 'never' },
      clientOptions: { onStderr: () => {} },
      reconnect: { enabled: false },
    })

    let authPrompts = 0
    const first = new MCPManager({
      servers: { mcpServers: { remembered: { url: cloud.url, oauth: { scope: 'notes:read' } } } },
      ...managerOpts((url) => {
        authPrompts++
        return onAuthorizationUrl(url, { serverName: 'remembered' })
      }),
    })
    try {
      await first.connectAll()
      // 回环模式下 connectAll() 先返回 auth_required，用户在授权页点完后才连上。
      check(await waitFor(() => first.status()[0]?.status === 'connected'), '第一个管理器完成 OAuth 后连上')
      check(authPrompts === 1, '首次连接要求了一次授权')
      const savedConfig = first.exportServers()
      check((await storage.keys('mcp:remembered:')).some((k) => k.endsWith(':tokens')), '凭据写进了文件存储')
      await first.close()

      let reauth = 0
      const second = new MCPManager({
        servers: savedConfig,
        ...managerOpts(() => { reauth++ }),
      })
      try {
        await second.connectAll()
        check(await waitFor(() => second.status()[0]?.status === 'connected', 10000), '新管理器按导出的配置连上')
        check(reauth === 0, 'token 复用,没有再次要求授权')
        await second.removeServer('remembered')
        check((await storage.keys('mcp:remembered:')).length === 0, 'removeServer 清掉了该服务端的凭据')
        await storage.set('mcp:ghost:https://nowhere.test/mcp:tokens', { access_token: 'x' })
        const pruned = await second.pruneCredentials()
        check(pruned.supported && pruned.removed.length === 1, 'pruneCredentials 清掉了孤儿凭据')
      } finally {
        await second.close()
      }
    } finally {
      await first.close().catch(() => {})
    }
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
} catch (err) {
  console.error('\n示例异常：', err)
  failures.push(`uncaught: ${err?.message ?? err}`)
} finally {
  await agent.closeMCPClients()
  await agent.closeSubagents?.()
  await cloud.close()
  rl?.close()
}

console.log(`\n${failures.length === 0 ? '✅ 全部通过' : `❌ ${failures.length} 项未通过：\n  - ${failures.join('\n  - ')}`}`)
process.exit(failures.length === 0 ? 0 : 1)
