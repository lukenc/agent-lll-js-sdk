/**
 * 工具定义与实现。
 *
 * 每个工具：`def` 是 tools/list 里下发的定义；`run(args, ctx)` 返回 CallToolResult；
 * `describe(args)` 生成调用时 info 级日志的一句话描述。
 *
 * ctx 由 protocol.js 注入：
 *   store / signal / delay(ms) / progress(k, total, msg) / log(level, data)
 *   request(method, params, opts) —— 发往客户端的请求（采样、征询、roots、ping）
 *   client.capabilities / session（会话级开关）/ connect（URL 征询登记处，仅 HTTP）
 */
import { performance } from 'node:perf_hooks'
import { ErrorCode, RpcError, isObject } from './jsonrpc.js'
import { lookupOwner, noteMarkdown, noteSummary } from './data.js'

/** 需要 notes:write 权限的工具（鉴权模式按它判断所需 scope）。 */
export const WRITE_TOOLS = new Set(['create_note', 'delete_note', 'purge_archived'])

const NOTE_ID = { type: 'string', pattern: '^n-\\d{3,}$', description: '笔记编号，形如 n-001' }

const text = t => ({ type: 'text', text: t })
const ok = t => ({ content: [text(t)] })
const fail = t => ({ content: [text(t)], isError: true })

function sampledText(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [result?.content]
  return blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n').trim()
}

function errorText(err) {
  if (err instanceof RpcError) return `${err.message}（错误码 ${err.code}）`
  return err?.message ?? String(err)
}

// ==================== 读 ====================

const SEARCH_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, title: { type: 'string' }, score: { type: 'number' } },
        required: ['id', 'title', 'score'],
      },
    },
    total: { type: 'integer' },
  },
  required: ['results', 'total'],
}

const STATS_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    total: { type: 'integer' },
    archived: { type: 'integer' },
    byTag: { type: 'object', additionalProperties: { type: 'integer' } },
  },
  required: ['total', 'archived', 'byTag'],
}

const searchNotes = {
  def: {
    name: 'search_notes',
    title: '检索笔记',
    description: '按关键词检索团队知识库，返回最相关的笔记编号、标题与相关度。可按标签过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, description: '检索关键词，多个词用空格分隔' },
        tag: { type: 'string', description: '只在该标签下检索，如“发布”“值班”' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 5, description: '最多返回几条，默认 5' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    outputSchema: SEARCH_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  describe: a => `检索「${a.query}」${a.tag ? `（标签：${a.tag}）` : ''}`,
  run({ query, tag, limit = 5 }, ctx) {
    const { total, results } = ctx.store.search(query, { tag, limit })
    const structured = {
      results: results.map(r => ({ id: r.note.id, title: r.note.title, score: r.score })),
      total,
    }
    return { content: [text(JSON.stringify(structured))], structuredContent: structured }
  },
}

const readNote = {
  def: {
    name: 'read_note',
    title: '阅读笔记',
    description: '按编号读取一篇笔记的全文（markdown），以嵌入资源的形式返回。',
    inputSchema: {
      type: 'object',
      properties: { id: NOTE_ID },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  describe: a => `阅读笔记 ${a.id}`,
  run({ id }, ctx) {
    const note = ctx.store.get(id)
    if (!note) return fail(`找不到笔记 ${id}。可以先用 search_notes 检索正确的编号。`)
    const head = `《${note.title}》（${note.id}），标签：${note.tags.join('、')}${note.archived ? '，已归档' : ''}。全文如下：`
    return {
      content: [
        text(head),
        { type: 'resource', resource: { uri: `note://${note.id}`, mimeType: 'text/markdown', text: noteMarkdown(note) } },
      ],
    }
  },
}

const listNoteLinks = {
  def: {
    name: 'list_note_links',
    title: '按标签列出笔记链接',
    description: '列出带指定标签的所有笔记，以资源链接（resource_link）形式返回，客户端可按需读取。',
    inputSchema: {
      type: 'object',
      properties: { tag: { type: 'string', minLength: 1, description: '标签名，如“发布”' } },
      required: ['tag'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  describe: a => `列出标签「${a.tag}」下的笔记`,
  run({ tag }, ctx) {
    const notes = ctx.store.byTag(tag)
    if (notes.length === 0) return ok(`没有带「${tag}」标签的笔记。`)
    return {
      content: [
        text(`标签「${tag}」下共有 ${notes.length} 篇笔记：`),
        ...notes.map(n => ({
          type: 'resource_link',
          uri: `note://${n.id}`,
          name: n.id,
          title: n.title,
          description: n.archived ? `（已归档）${noteSummary(n)}` : noteSummary(n),
          mimeType: 'text/markdown',
        })),
      ],
    }
  },
}

const workspaceStats = {
  def: {
    name: 'workspace_stats',
    title: '知识库统计',
    description: '统计笔记总数、归档数量以及各标签下的笔记数。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: STATS_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  describe: () => '统计知识库',
  run(_args, ctx) {
    const stats = ctx.store.stats()
    return { content: [text(JSON.stringify(stats))], structuredContent: stats }
  },
}

// ==================== 写 ====================

const CREATE_CONFIRM_SCHEMA = {
  type: 'object',
  properties: {
    confirm: { type: 'boolean', title: '确认创建', default: true },
    visibility: {
      type: 'string',
      title: '可见范围',
      enum: ['team', 'private'],
      enumNames: ['全组', '仅自己'],
      default: 'team',
    },
    extraTags: { type: 'string', title: '追加标签（逗号分隔）' },
  },
  required: ['confirm'],
}

function supportsFormElicitation(caps) {
  const e = caps?.elicitation
  if (!isObject(e)) return false
  // 空对象按规范视为支持表单模式（向后兼容）
  return e.form !== undefined || e.url === undefined
}

const createNote = {
  def: {
    name: 'create_note',
    title: '新建笔记',
    description: '在知识库中新建一篇笔记。客户端支持征询（elicitation）时会先请用户确认并选择可见范围。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 80, description: '标题' },
        body: { type: 'string', minLength: 1, maxLength: 20000, description: '正文（markdown）' },
        tags: { type: 'array', items: { type: 'string' }, maxItems: 8, description: '标签列表' },
      },
      required: ['title', 'body'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  describe: a => `新建笔记《${a.title}》`,
  async run({ title, body, tags = [] }, ctx) {
    let visibility = 'team'
    let allTags = [...tags]
    if (supportsFormElicitation(ctx.client.capabilities)) {
      let answer
      try {
        answer = await ctx.request('elicitation/create', {
          mode: 'form',
          message: `即将在团队知识库中创建笔记《${title}》，请确认并选择可见范围。`,
          requestedSchema: CREATE_CONFIRM_SCHEMA,
        })
      } catch (err) {
        if (err?.name === 'AbortedError') throw err
        return fail(`无法向用户确认（${errorText(err)}），笔记未创建。`)
      }
      if (answer?.action !== 'accept') {
        return ok(`用户${answer?.action === 'decline' ? '拒绝' : '取消'}了创建，笔记《${title}》未创建。`)
      }
      const content = isObject(answer.content) ? answer.content : {}
      if (content.confirm !== true) return ok(`用户没有勾选确认，笔记《${title}》未创建。`)
      if (content.visibility === 'private' || content.visibility === 'team') visibility = content.visibility
      if (typeof content.extraTags === 'string') allTags.push(...content.extraTags.split(/[,，、\s]+/))
    }
    const note = ctx.store.create({ title, body, tags: allTags, visibility })
    ctx.log('info', `已创建笔记 ${note.id}《${note.title}》`)
    return ok(
      `已创建笔记 ${note.id}《${note.title}》，标签：${note.tags.join('、') || '无'}，可见范围：${visibility === 'private' ? '仅自己' : '全组'}。资源地址 note://${note.id}`,
    )
  },
}

const deleteNote = {
  def: {
    name: 'delete_note',
    title: '删除笔记',
    description: '按编号删除一篇笔记，删除后不可恢复。',
    inputSchema: {
      type: 'object',
      properties: { id: NOTE_ID },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  describe: a => `删除笔记 ${a.id}`,
  run({ id }, ctx) {
    const note = ctx.store.delete(id)
    if (!note) return fail(`找不到笔记 ${id}，没有删除任何内容。`)
    return ok(`已删除笔记 ${note.id}《${note.title}》。`)
  },
}

// ==================== 长任务 ====================

const EXPORT_STEPS = ['读取笔记', '按标签汇总', '计算更新时间分布', '生成报表正文', '校验与收尾']

function csvCell(v) {
  const s = String(v)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function buildReport(notes, format, tag) {
  if (format === 'csv') {
    const rows = [['id', 'title', 'tags', 'author', 'updatedAt', 'archived']]
    for (const n of notes) rows.push([n.id, n.title, n.tags.join('|'), n.author, n.updatedAt, n.archived])
    return rows.map(r => r.map(csvCell).join(',')).join('\n')
  }
  const lines = [
    `# 知识库报表${tag ? `：${tag}` : ''}`,
    '',
    `共 ${notes.length} 篇笔记，其中归档 ${notes.filter(n => n.archived).length} 篇。`,
    '',
    '| 编号 | 标题 | 标签 | 作者 | 更新日期 |',
    '| --- | --- | --- | --- | --- |',
    ...notes.map(n => `| ${n.id} | ${n.title}${n.archived ? '（已归档）' : ''} | ${n.tags.join('、')} | ${n.author} | ${n.updatedAt.slice(0, 10)} |`),
  ]
  return lines.join('\n')
}

const exportReport = {
  def: {
    name: 'export_report',
    title: '导出报表',
    description: '把知识库（或某个标签下的笔记）导出为 markdown 表格或 CSV。耗时约 2.5 秒，支持进度通知、取消，以及以任务（task）方式后台执行。',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['markdown', 'csv'], description: '导出格式' },
        tag: { type: 'string', description: '只导出该标签下的笔记' },
      },
      required: ['format'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    execution: { taskSupport: 'optional' },
  },
  describe: a => `导出${a.format === 'csv' ? ' CSV ' : ' markdown '}报表${a.tag ? `（标签：${a.tag}）` : ''}`,
  async run({ format, tag }, ctx) {
    for (let k = 1; k <= EXPORT_STEPS.length; k++) {
      await ctx.delay(500)
      const message = `第 ${k}/${EXPORT_STEPS.length} 步：${EXPORT_STEPS[k - 1]}`
      ctx.progress(k, EXPORT_STEPS.length, message)
      ctx.log('debug', `export_report ${message}`)
    }
    const notes = tag ? ctx.store.byTag(tag) : ctx.store.all()
    return ok(buildReport(notes, format, tag))
  },
}

const rebuildIndex = {
  def: {
    name: 'rebuild_index',
    title: '重建检索索引',
    description: '重建知识库的检索索引，耗时约 1.5 秒。只能以任务（task）方式调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    execution: { taskSupport: 'required' },
  },
  describe: () => '重建检索索引',
  async run(_args, ctx) {
    const started = performance.now()
    const phases = ['扫描笔记', '切分词条', '写入索引']
    for (let k = 1; k <= phases.length; k++) {
      await ctx.delay(500)
      ctx.progress(k, phases.length, `第 ${k}/${phases.length} 步：${phases[k - 1]}`)
    }
    ctx.store.markIndexBuilt()
    const stats = ctx.store.stats()
    const tags = Object.keys(stats.byTag).length
    return ok(`索引已重建：${stats.total} 篇笔记、${tags} 个标签，耗时 ${Math.round(performance.now() - started)} ms。`)
  },
}

// ==================== 借用客户端能力 ====================

const summarizeNotes = {
  def: {
    name: 'summarize_notes',
    title: '总结笔记',
    description: '借助客户端的模型（sampling）把几篇笔记总结成三句话。需要客户端支持 sampling。',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: NOTE_ID, minItems: 1, maxItems: 10, description: '要总结的笔记编号' },
      },
      required: ['ids'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: false },
  },
  describe: a => `总结笔记 ${a.ids.join('、')}`,
  async run({ ids }, ctx) {
    if (!isObject(ctx.client.capabilities?.sampling)) {
      return fail('客户端没有声明 sampling 能力，无法借用客户端模型生成总结。')
    }
    const notes = ids.map(id => ctx.store.get(id))
    const missing = ids.filter((_, i) => !notes[i])
    if (missing.length) return fail(`找不到笔记：${missing.join('、')}`)
    const material = notes.map(n => noteMarkdown(n)).join('\n---\n\n')
    let result
    try {
      result = await ctx.request('sampling/createMessage', {
        messages: [{ role: 'user', content: { type: 'text', text: `请用三句话总结以下笔记：\n\n${material}` } }],
        systemPrompt: '你是团队知识库助手，只根据给出的笔记内容作答，使用简洁的中文。',
        maxTokens: 400,
        modelPreferences: { hints: [{ name: 'fast' }], speedPriority: 0.8 },
      })
    } catch (err) {
      if (err?.name === 'AbortedError') throw err
      return fail(`客户端未能完成采样：${errorText(err)}`)
    }
    const summary = sampledText(result)
    if (!summary) return fail('客户端模型没有返回文本内容。')
    return ok(`${summary}\n\n（由客户端模型 ${result.model ?? '未知'} 生成）`)
  },
}

const LOOKUP_OWNER_TOOL = {
  name: 'lookup_owner',
  description: '查询某个领域（如 发布、值班、架构、数据库、前端、入职）的负责人。',
  inputSchema: {
    type: 'object',
    properties: { area: { type: 'string', description: '领域名称' } },
    required: ['area'],
  },
}

const triageQuestion = {
  def: {
    name: 'triage_question',
    title: '问题分诊',
    description: '借助客户端模型（带工具的 sampling）判断一个问题该找谁：模型可以调用 lookup_owner 查询负责人。需要客户端支持 sampling.tools。',
    inputSchema: {
      type: 'object',
      properties: { question: { type: 'string', minLength: 1, description: '需要分诊的问题' } },
      required: ['question'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: false },
  },
  describe: a => `分诊问题「${a.question.slice(0, 30)}」`,
  async run({ question }, ctx) {
    if (!isObject(ctx.client.capabilities?.sampling?.tools)) {
      return fail('客户端没有声明 sampling.tools 能力，无法进行带工具的采样。')
    }
    const messages = [{ role: 'user', content: { type: 'text', text: `同事提出了这个问题，请判断应该找哪位负责人：\n${question}` } }]
    const lookups = []
    const MAX_ROUNDS = 3
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      const last = round === MAX_ROUNDS
      let result
      try {
        result = await ctx.request('sampling/createMessage', {
          messages,
          systemPrompt: '你是团队知识库的分诊助手。先用 lookup_owner 查到负责人，再用一两句中文给出建议。',
          maxTokens: 400,
          tools: [LOOKUP_OWNER_TOOL],
          // 最后一轮禁止再调工具，逼模型给出结论
          toolChoice: { mode: last ? 'none' : 'auto' },
        })
      } catch (err) {
        if (err?.name === 'AbortedError') throw err
        return fail(`客户端未能完成采样：${errorText(err)}`)
      }
      const blocks = Array.isArray(result.content) ? result.content : [result.content]
      const uses = blocks.filter(b => b?.type === 'tool_use')
      if (uses.length === 0 || last) {
        const answer = sampledText(result) || '模型没有给出结论。'
        const trail = lookups.length ? `\n\n查询记录：${lookups.map(l => `${l.area} → ${l.owner ?? '未找到'}`).join('；')}` : ''
        return ok(`${answer}${trail}`)
      }
      messages.push({ role: 'assistant', content: blocks })
      const results = uses.map(use => {
        if (use.name !== LOOKUP_OWNER_TOOL.name) {
          return { type: 'tool_result', toolUseId: use.id, content: [text(`未知工具 ${use.name}`)], isError: true }
        }
        const found = lookupOwner(use.input?.area)
        lookups.push(found)
        ctx.log('debug', `lookup_owner(${found.area}) → ${found.owner ?? '未找到'}`)
        return {
          type: 'tool_result',
          toolUseId: use.id,
          content: [text(found.owner ? `${found.area} 的负责人是 ${found.owner}` : `没有找到「${found.area}」的负责人`)],
          structuredContent: found,
        }
      })
      messages.push({ role: 'user', content: results })
    }
    return fail('分诊未能在限定轮数内完成。')
  },
}

const listWorkspaceRoots = {
  def: {
    name: 'list_workspace_roots',
    title: '查看客户端根目录',
    description: '向客户端请求它暴露的根目录（roots/list），用于确认知识库可以访问哪些本地目录。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  describe: () => '查询客户端根目录',
  async run(_args, ctx) {
    if (!isObject(ctx.client.capabilities?.roots)) return fail('客户端没有声明 roots 能力。')
    let result
    try {
      result = await ctx.request('roots/list', {})
    } catch (err) {
      if (err?.name === 'AbortedError') throw err
      return fail(`客户端未能返回根目录：${errorText(err)}`)
    }
    const roots = Array.isArray(result?.roots) ? result.roots : []
    if (roots.length === 0) return ok('客户端没有暴露任何根目录。')
    return ok(`客户端共暴露 ${roots.length} 个根目录：\n${roots.map(r => `- ${r.name ? `${r.name}：` : ''}${r.uri}`).join('\n')}`)
  },
}

const pingClient = {
  def: {
    name: 'ping_client',
    title: '探测客户端',
    description: '向客户端发送 ping，返回往返耗时（毫秒）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  describe: () => 'ping 客户端',
  async run(_args, ctx) {
    const t0 = performance.now()
    try {
      await ctx.request('ping', undefined, { timeoutMs: 10_000 })
    } catch (err) {
      if (err?.name === 'AbortedError') throw err
      return fail(`客户端没有响应 ping：${errorText(err)}`)
    }
    const ms = Math.round((performance.now() - t0) * 10) / 10
    return ok(`客户端响应了 ping，往返 ${ms} ms。`)
  },
}

const connectCalendar = {
  modes: ['http', 'sse'],
  def: {
    name: 'connect_calendar',
    title: '连接工作日历',
    description: '把你的工作日历连接到知识库（演示 URL 模式征询：需要在浏览器里打开链接并点击授权）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  describe: () => '连接工作日历',
  async run(_args, ctx) {
    if (ctx.session.calendarConnected) return ok('工作日历已经连接，无需重复授权。')
    const { elicitationId, url } = ctx.connect.begin()
    const message = '请在浏览器中打开链接，授权团队知识库读取你的工作日历（演示页面，不会访问任何真实账号）。'
    if (!isObject(ctx.client.capabilities?.elicitation?.url)) {
      throw new RpcError(ErrorCode.UrlElicitationRequired, '需要先在浏览器中完成日历授权，完成后请重试。', {
        elicitations: [{ mode: 'url', elicitationId, url, message }],
      })
    }
    let answer
    try {
      answer = await ctx.request('elicitation/create', { mode: 'url', elicitationId, url, message })
    } catch (err) {
      if (err?.name === 'AbortedError') throw err
      return fail(`无法请用户打开授权链接：${errorText(err)}`)
    }
    if (answer?.action !== 'accept') {
      return ok(`用户${answer?.action === 'decline' ? '拒绝' : '取消'}了打开授权链接，日历未连接。`)
    }
    ctx.log('info', '等待用户在浏览器中完成日历授权…')
    const outcome = await ctx.connect.wait(elicitationId, { signal: ctx.signal, timeoutMs: 120_000 })
    if (outcome === 'completed') return ok('工作日历已连接。')
    if (outcome === 'declined') return ok('用户在授权页面上拒绝了连接，日历未连接。')
    return fail('等待授权超时（120 秒），日历未连接。')
  },
}

// ==================== 管理 ====================

const enableAdminTools = {
  def: {
    name: 'enable_admin_tools',
    title: '启用管理工具',
    description: '为当前会话启用管理工具（purge_archived），启用后服务器会发出 tools/list_changed 通知。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  describe: () => '启用管理工具',
  run(_args, ctx) {
    if (ctx.session.adminEnabled) return ok('管理工具已经启用。')
    ctx.session.enableAdminTools()
    return ok('已启用管理工具 purge_archived，工具列表已更新。')
  },
}

const purgeArchived = {
  admin: true,
  def: {
    name: 'purge_archived',
    title: '清理归档笔记',
    description: '永久删除所有已归档的笔记，不可恢复。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  describe: () => '清理归档笔记',
  run(_args, ctx) {
    const removed = ctx.store.purgeArchived()
    if (removed.length === 0) return ok('没有已归档的笔记，无需清理。')
    return ok(`已永久删除 ${removed.length} 篇归档笔记：${removed.map(n => `${n.id}《${n.title}》`).join('、')}。`)
  },
}

export const ALL_TOOLS = [
  searchNotes,
  readNote,
  listNoteLinks,
  workspaceStats,
  createNote,
  deleteNote,
  exportReport,
  rebuildIndex,
  summarizeNotes,
  triageQuestion,
  listWorkspaceRoots,
  pingClient,
  connectCalendar,
  enableAdminTools,
  purgeArchived,
]
