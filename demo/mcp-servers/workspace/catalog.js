/**
 * 资源、资源模板、提示词与参数补全。纯函数，只读 store。
 */
import { ErrorCode, RpcError, isObject } from './jsonrpc.js'
import { LOGO_PNG, noteMarkdown, noteSummary } from './data.js'

const README_URI = 'workspace://readme'
const LOGO_URI = 'workspace://logo.png'

const README_TEXT = `# 团队知识库

这是一个演示用的 MCP 服务，内置十几篇团队工程笔记（入职、发布、值班、架构、复盘等）。

- 笔记资源：\`note://n-001\` … 每篇一份 markdown
- 按标签浏览：\`note://tag/发布\`（资源模板 \`note://tag/{tag}\`）
- 工具：检索、阅读、新建 / 删除笔记、导出报表、重建索引，以及借用客户端模型的总结与分诊
- 提示词：\`weekly_report\`（团队周报）、\`explain_note\`（讲解笔记）

数据只保存在内存里，服务重启后恢复为初始内容。
`

export const TEAMS = ['平台组', '前端组', '数据组', '基础架构组']
const WEEKS = ['本周', '上周', '下周']

// ==================== 资源 ====================

function noteResource(note) {
  return {
    uri: `note://${note.id}`,
    name: note.id,
    title: note.title,
    description: note.archived ? `（已归档）${noteSummary(note)}` : noteSummary(note),
    mimeType: 'text/markdown',
    size: Buffer.byteLength(noteMarkdown(note)),
    annotations: {
      audience: ['user', 'assistant'],
      priority: note.archived ? 0.2 : 0.7,
      lastModified: note.updatedAt,
    },
  }
}

export function listResources(store) {
  return [
    {
      uri: README_URI,
      name: 'readme',
      title: '知识库说明',
      description: '这个 MCP 服务提供什么、怎么用',
      mimeType: 'text/markdown',
      size: Buffer.byteLength(README_TEXT),
      annotations: { audience: ['user', 'assistant'], priority: 1 },
    },
    ...store.all().map(noteResource),
    {
      uri: LOGO_URI,
      name: 'logo.png',
      title: '知识库标志',
      description: '32×32 的 PNG 图标',
      mimeType: 'image/png',
      size: LOGO_PNG.length,
      annotations: { audience: ['user'], priority: 0.1 },
    },
  ]
}

export const RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'note://{id}',
    name: 'note',
    title: '按编号读取笔记',
    description: '笔记全文（markdown），id 形如 n-001',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'note://tag/{tag}',
    name: 'notes-by-tag',
    title: '按标签列出笔记',
    description: '某个标签下全部笔记的清单（markdown）',
    mimeType: 'text/markdown',
  },
]

/**
 * 把 URI 解析成资源描述；不属于本服务的 URI 返回 null。
 * 标签部分接受原文或百分号编码（`note://tag/%E5%8F%91%E5%B8%83`）。
 */
export function parseUri(uri) {
  if (typeof uri !== 'string') return null
  if (uri === README_URI) return { kind: 'readme', key: uri }
  if (uri === LOGO_URI) return { kind: 'logo', key: uri }
  if (!uri.startsWith('note://')) return null
  const rest = uri.slice('note://'.length)
  if (rest.startsWith('tag/')) {
    let tag
    try {
      tag = decodeURIComponent(rest.slice(4))
    } catch {
      return null
    }
    return tag ? { kind: 'tag', tag, key: `note://tag/${tag}` } : null
  }
  return /^n-\d{3,}$/.test(rest) ? { kind: 'note', id: rest, key: `note://${rest}` } : null
}

function notFound(uri) {
  return new RpcError(ErrorCode.ResourceNotFound, `资源不存在：${uri}`, { uri })
}

export function readResource(store, uri) {
  const parsed = parseUri(uri)
  if (!parsed) throw notFound(uri)
  switch (parsed.kind) {
    case 'readme':
      return [{ uri, mimeType: 'text/markdown', text: README_TEXT }]
    case 'logo':
      return [{ uri, mimeType: 'image/png', blob: LOGO_PNG.toString('base64') }]
    case 'note': {
      const note = store.get(parsed.id)
      if (!note) throw notFound(uri)
      return [{ uri, mimeType: 'text/markdown', text: noteMarkdown(note) }]
    }
    case 'tag': {
      const notes = store.byTag(parsed.tag)
      if (notes.length === 0) throw notFound(uri)
      const lines = [
        `# 标签：${parsed.tag}`,
        '',
        `共 ${notes.length} 篇笔记。`,
        '',
        ...notes.map(n => `- [${n.id}] ${n.title}${n.archived ? '（已归档）' : ''} —— note://${n.id}`),
      ]
      return [{ uri, mimeType: 'text/markdown', text: `${lines.join('\n')}\n` }]
    }
  }
  throw notFound(uri)
}

// ==================== 提示词 ====================

export const PROMPTS = [
  {
    name: 'weekly_report',
    title: '团队周报',
    description: '结合知识库近期更新，为指定团队起草一份周报。',
    arguments: [
      { name: 'team', title: '团队', description: '团队名称，如“平台组”', required: true },
      { name: 'week', title: '周次', description: '如“本周”“上周”，默认本周', required: false },
    ],
  },
  {
    name: 'explain_note',
    title: '讲解笔记',
    description: '把一篇笔记讲给刚入职的同事听，附带笔记原文。',
    arguments: [{ name: 'id', title: '笔记编号', description: '如 n-001', required: true }],
  },
]

function requireArg(args, name) {
  const v = args[name]
  if (typeof v !== 'string' || v.trim() === '') {
    throw new RpcError(ErrorCode.InvalidParams, `缺少必填参数：${name}`)
  }
  return v.trim()
}

export function getPrompt(store, name, args = {}) {
  if (!isObject(args)) throw new RpcError(ErrorCode.InvalidParams, 'arguments 必须是对象')
  if (name === 'weekly_report') {
    const team = requireArg(args, 'team')
    const week = typeof args.week === 'string' && args.week.trim() ? args.week.trim() : '本周'
    const recent = store.all()
      .filter(n => !n.archived)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 5)
    const material = recent.map(n => `- ${n.id}《${n.title}》（${n.updatedAt.slice(0, 10)} 更新，标签：${n.tags.join('、')}）`).join('\n')
    return {
      description: `${team}${week}周报`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `请为${team}起草${week}的周报，包含「本周进展」「风险与问题」「下周计划」三部分，每部分不超过三条。\n\n可参考知识库最近更新的笔记：\n${material}`,
          },
        },
      ],
    }
  }
  if (name === 'explain_note') {
    const id = requireArg(args, 'id')
    const note = store.get(id)
    if (!note) throw new RpcError(ErrorCode.InvalidParams, `找不到笔记 ${id}`)
    return {
      description: `讲解笔记《${note.title}》`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'resource',
            resource: { uri: `note://${note.id}`, mimeType: 'text/markdown', text: noteMarkdown(note) },
          },
        },
        {
          role: 'user',
          content: {
            type: 'text',
            text: `上面是知识库笔记《${note.title}》的原文。请用通俗的语言讲给刚入职的同事听：先一句话说明它解决什么问题，再列出最需要记住的三点。`,
          },
        },
      ],
    }
  }
  throw new RpcError(ErrorCode.InvalidParams, `未知的提示词：${name}`)
}

// ==================== 参数补全 ====================

const MAX_VALUES = 100

function complete(candidates, value) {
  const v = String(value ?? '')
  const matched = candidates.filter(c => c.startsWith(v))
  return {
    values: matched.slice(0, MAX_VALUES),
    total: matched.length,
    hasMore: matched.length > MAX_VALUES,
  }
}

function noteIdCandidates(store, value) {
  const ids = store.all().map(n => n.id)
  const byPrefix = ids.filter(id => id.startsWith(value))
  if (byPrefix.length || !value) return byPrefix
  // 输入的不是编号前缀时，按标题包含匹配
  return store.all().filter(n => n.title.includes(value)).map(n => n.id)
}

export function completeArgument(store, ref, argument) {
  if (!isObject(ref) || !isObject(argument) || typeof argument.name !== 'string') {
    throw new RpcError(ErrorCode.InvalidParams, 'ref 与 argument 必须是对象，argument.name 必须是字符串')
  }
  const value = typeof argument.value === 'string' ? argument.value : ''
  if (ref.type === 'ref/prompt') {
    const prompt = PROMPTS.find(p => p.name === ref.name)
    if (!prompt) throw new RpcError(ErrorCode.InvalidParams, `未知的提示词：${ref.name}`)
    if (prompt.name === 'weekly_report' && argument.name === 'team') return complete(TEAMS, value)
    if (prompt.name === 'weekly_report' && argument.name === 'week') return complete(WEEKS, value)
    if (prompt.name === 'explain_note' && argument.name === 'id') {
      const ids = noteIdCandidates(store, value)
      return { values: ids.slice(0, MAX_VALUES), total: ids.length, hasMore: ids.length > MAX_VALUES }
    }
    return { values: [], total: 0, hasMore: false }
  }
  if (ref.type === 'ref/resource') {
    if (ref.uri === 'note://tag/{tag}') {
      if (argument.name !== 'tag') return { values: [], total: 0, hasMore: false }
      return complete(Object.keys(store.tagCounts()).sort(), value)
    }
    if (ref.uri === 'note://{id}') {
      if (argument.name !== 'id') return { values: [], total: 0, hasMore: false }
      const ids = noteIdCandidates(store, value)
      return { values: ids.slice(0, MAX_VALUES), total: ids.length, hasMore: ids.length > MAX_VALUES }
    }
    throw new RpcError(ErrorCode.InvalidParams, `未知的资源模板：${ref.uri}`)
  }
  throw new RpcError(ErrorCode.InvalidParams, `不支持的 ref 类型：${ref.type}`)
}
