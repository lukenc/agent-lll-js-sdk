/**
 * 团队知识库的内存数据：预置笔记、检索打分、标签统计、变更事件。
 *
 * 一个 server 实例共享一份 store —— 多个会话看到同一份数据，某个会话里新建的笔记
 * 会通过 `onChange` 推给其他会话的订阅者。进程退出即丢失，演示用。
 */
import { encodePng } from '../../lib/png.js'

/** 预置笔记。updatedAt 固定，保证测试与演示输出可复现。 */
const SEED_NOTES = [
  {
    id: 'n-001',
    title: '新人入职指南',
    tags: ['入职'],
    updatedAt: '2026-11-02T09:30:00Z',
    author: '刘洋',
    body: [
      '欢迎加入！第一周请按顺序完成以下事项：',
      '',
      '1. 找 IT 领取电脑并开通邮箱、企业微信与代码仓库权限；',
      '2. 阅读《系统架构总览》（n-006）和《本地开发环境搭建》（n-007）；',
      '3. 认领一个标记为 good-first-issue 的小需求，走完一次完整的代码评审（见 n-004）；',
      '4. 第二周开始旁听值班，熟悉《值班手册》（n-003）。',
      '',
      '有任何问题先在 #team-help 频道提问，导师会在一个工作日内回复。',
    ].join('\n'),
  },
  {
    id: 'n-002',
    title: '版本发布流程',
    tags: ['发布', '规范'],
    updatedAt: '2026-11-18T14:00:00Z',
    author: '王磊',
    body: [
      '每周二、周四 15:00 为固定发布窗口，节假日前一天不发布。',
      '',
      '1. 发布负责人在周一下班前冻结 release 分支，只允许合入缺陷修复；',
      '2. 在预发环境跑完回归用例，QA 在发布单上签字；',
      '3. 按《灰度发布与回滚》（n-008）先放 5% 流量，观察 30 分钟核心指标；',
      '4. 全量后在 #release 频道同步变更摘要与回滚预案。',
      '',
      '紧急发布需要技术负责人审批，并在 24 小时内补发布单。',
    ].join('\n'),
  },
  {
    id: 'n-003',
    title: '值班手册',
    tags: ['值班'],
    updatedAt: '2026-10-28T08:15:00Z',
    author: '李娜',
    body: [
      '值班周期为一周，周一 10:00 交接。值班同学需要保证手机畅通、15 分钟内响应 P1 告警。',
      '',
      '- 收到告警先在 #oncall 频道认领，再按《监控告警分级》（n-009）判断级别；',
      '- P1 故障立即拉起应急群并通知技术负责人，每 30 分钟同步一次进展；',
      '- 故障恢复后 48 小时内完成复盘文档（参考 n-005）。',
      '',
      '交接时请写清楚未关闭的告警、进行中的变更和需要关注的指标。',
    ].join('\n'),
  },
  {
    id: 'n-004',
    title: '代码评审规范',
    tags: ['规范', '协作'],
    updatedAt: '2026-09-21T11:00:00Z',
    author: '周婷',
    body: [
      '每个合并请求至少需要一位非作者的评审通过，涉及数据库或公共接口的改动需要两位。',
      '',
      '- 单个合并请求控制在 400 行以内，超过请拆分；',
      '- 评审意见分为「必须修改」「建议」「疑问」三类，作者需要逐条回应；',
      '- 评审者应在一个工作日内给出首轮意见；',
      '- 禁止在评审中讨论个人风格偏好，格式问题交给自动化工具。',
    ].join('\n'),
  },
  {
    id: 'n-005',
    title: '支付超时故障复盘（2026-10）',
    tags: ['复盘', '值班'],
    updatedAt: '2026-10-16T16:45:00Z',
    author: '陈杰',
    body: [
      '## 概述',
      '10 月 14 日 20:05–20:47，支付回调接口大面积超时，影响约 3% 的订单。',
      '',
      '## 根因',
      '新上线的对账任务与回调共用数据库连接池，对账任务批量查询占满连接，回调请求排队超时。',
      '',
      '## 改进项',
      '1. 对账任务改用独立的只读连接池（负责人：赵敏）；',
      '2. 连接池使用率超过 80% 时触发 P2 告警（负责人：李娜）；',
      '3. 发布评审清单增加「是否新增定时任务」一项（负责人：王磊）。',
    ].join('\n'),
  },
  {
    id: 'n-006',
    title: '系统架构总览',
    tags: ['架构'],
    updatedAt: '2026-11-10T10:20:00Z',
    author: '陈杰',
    body: [
      '整体分为接入层、业务服务层和数据层：',
      '',
      '- 接入层：网关负责鉴权、限流和灰度路由；',
      '- 业务服务层：订单、支付、内容、用户四个核心服务，服务间通过消息队列解耦；',
      '- 数据层：业务库使用主从复制，分析数据每小时同步到数据仓库。',
      '',
      '新增服务前请先在架构评审会上讲清楚边界与依赖，评审纪要归档在知识库。',
    ].join('\n'),
  },
  {
    id: 'n-007',
    title: '本地开发环境搭建',
    tags: ['入职', '工具'],
    updatedAt: '2026-10-05T13:10:00Z',
    author: '刘洋',
    body: [
      '1. 安装 Node.js 20 LTS 与 Docker Desktop；',
      '2. 克隆主仓库后执行 `make bootstrap`，会拉起本地数据库与消息队列；',
      '3. 复制 `.env.example` 为 `.env.local`，向导师索取测试环境的只读凭据；',
      '4. 运行 `make dev`，浏览器打开 http://localhost:8080 能看到首页即成功。',
      '',
      '常见问题：端口被占用时先执行 `make down` 清理旧容器。',
    ].join('\n'),
  },
  {
    id: 'n-008',
    title: '灰度发布与回滚',
    tags: ['发布', '值班'],
    updatedAt: '2026-11-12T15:30:00Z',
    author: '王磊',
    body: [
      '灰度按 5% → 25% → 100% 三档推进，每档至少观察 30 分钟。',
      '',
      '观察指标：错误率、P99 延迟、核心转化率。任一指标较基线恶化超过 10% 立即回滚。',
      '',
      '回滚步骤：',
      '1. 在发布平台点击「回滚到上一版本」，无需审批；',
      '2. 在 #release 频道说明回滚原因；',
      '3. 由发布负责人决定是否需要复盘。',
    ].join('\n'),
  },
  {
    id: 'n-009',
    title: '监控告警分级',
    tags: ['值班', '监控'],
    updatedAt: '2026-10-30T09:00:00Z',
    author: '李娜',
    body: [
      '- P1：核心链路不可用或资损风险，15 分钟内响应，立即升级；',
      '- P2：部分功能降级或指标持续异常，1 小时内响应；',
      '- P3：非核心问题，下一个工作日处理。',
      '',
      '告警规则需要标注负责人和处理手册链接，没有手册的告警不允许上线。',
    ].join('\n'),
  },
  {
    id: 'n-010',
    title: '数据库变更规范',
    tags: ['规范', '数据'],
    updatedAt: '2026-09-15T17:20:00Z',
    author: '赵敏',
    body: [
      '- 所有表结构变更通过迁移脚本提交，禁止手工在生产库执行 DDL；',
      '- 大表加字段、加索引需在业务低峰期执行，并提前评估锁表时间；',
      '- 删除字段分两次发布：先停止读写，下个版本再删除；',
      '- 变更前在发布单中附上回滚脚本。',
    ].join('\n'),
  },
  {
    id: 'n-011',
    title: '旧版 CI 流水线说明',
    tags: ['发布', '工具'],
    updatedAt: '2025-06-03T10:00:00Z',
    author: '王磊',
    archived: true,
    body: '旧版 CI 基于自建 Jenkins，已于 2025 年下半年迁移到新的流水线平台。本文仅供查阅历史构建记录时参考。',
  },
  {
    id: 'n-012',
    title: '2025 年度架构评审纪要',
    tags: ['架构', '复盘'],
    updatedAt: '2025-12-20T09:00:00Z',
    author: '陈杰',
    archived: true,
    body: '记录了 2025 年度各服务的拆分决策与遗留问题。其中消息队列选型与服务拆分结论已并入《系统架构总览》（n-006）。',
  },
]

/** triage_question 的 lookup_owner 工具查的负责人表。 */
export const AREA_OWNERS = {
  发布: '王磊',
  值班: '李娜',
  监控: '李娜',
  架构: '陈杰',
  数据库: '赵敏',
  数据: '赵敏',
  前端: '周婷',
  代码评审: '周婷',
  入职: '刘洋',
  开发环境: '刘洋',
}

export function lookupOwner(area) {
  const key = String(area ?? '').trim()
  if (AREA_OWNERS[key]) return { area: key, owner: AREA_OWNERS[key] }
  const hit = Object.keys(AREA_OWNERS).find(k => key.includes(k) || k.includes(key))
  return hit ? { area: hit, owner: AREA_OWNERS[hit] } : { area: key, owner: null }
}

/** 32×32 的知识库标志：蓝底白色「书页」。 */
export const LOGO_PNG = encodePng(32, 32, (x, y) => {
  const inBook = x >= 6 && x < 26 && y >= 7 && y < 25
  if (!inBook) return [37, 99, 235]
  if (x === 15 || x === 16) return [30, 64, 175] // 书脊
  const line = (y - 10) % 4 === 0 && y >= 10 && y < 23 && ((x >= 8 && x < 14) || (x >= 18 && x < 24))
  return line ? [148, 163, 184] : [255, 255, 255]
})

const CJK = /[㐀-鿿]/

/** 中文按二元组切分，英文/数字按词切分 —— 够演示用的极简检索。 */
function bigrams(text) {
  const out = new Set()
  const s = text.replace(/\s+/g, '')
  for (let i = 0; i < s.length - 1; i++) {
    if (CJK.test(s[i]) || CJK.test(s[i + 1])) out.add(s.slice(i, i + 2))
  }
  return out
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let n = 0
  let at = haystack.indexOf(needle)
  while (at !== -1 && n < 5) {
    n++
    at = haystack.indexOf(needle, at + needle.length)
  }
  return n
}

function scoreNote(note, terms) {
  const title = note.title.toLowerCase()
  const body = note.body.toLowerCase()
  const tags = note.tags.map(t => t.toLowerCase())
  let score = 0
  for (const term of terms) {
    let hit = 0
    if (title.includes(term)) hit += 3
    if (tags.some(t => t === term || t.includes(term))) hit += 2
    hit += Math.min(countOccurrences(body, term), 3) * 0.5
    if (hit === 0 && term.length > 2 && CJK.test(term)) {
      // 整词没命中时退化为二元组重叠率
      const grams = bigrams(term)
      const text = title + body
      let found = 0
      for (const g of grams) if (text.includes(g)) found++
      if (grams.size) hit += (found / grams.size) * 1.5
    }
    score += hit
  }
  return Math.round(score * 100) / 100
}

/**
 * @returns 知识库 store。所有写操作都会触发 onChange 监听者：
 *   `{ type: 'created' | 'deleted', note }`
 */
export function createStore() {
  const notes = new Map(SEED_NOTES.map(n => [n.id, { archived: false, visibility: 'team', ...n, tags: [...n.tags] }]))
  const listeners = new Set()
  let indexBuiltAt = null

  const emit = event => {
    for (const fn of listeners) {
      try { fn(event) } catch { /* 监听者自己的错误不影响写操作 */ }
    }
  }

  const nextId = () => {
    let max = 0
    for (const id of notes.keys()) max = Math.max(max, Number(id.slice(2)) || 0)
    return `n-${String(max + 1).padStart(3, '0')}`
  }

  return {
    onChange(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },

    /** 按 id 排序的全部笔记（含归档）。 */
    all() {
      return [...notes.values()].sort((a, b) => a.id.localeCompare(b.id))
    },

    get(id) {
      return notes.get(id) ?? null
    },

    /** 标签 → 笔记数（含归档笔记）。 */
    tagCounts() {
      const counts = {}
      for (const n of notes.values()) for (const t of n.tags) counts[t] = (counts[t] ?? 0) + 1
      return counts
    },

    byTag(tag) {
      return this.all().filter(n => n.tags.includes(tag))
    },

    search(query, { tag, limit = 5 } = {}) {
      const terms = String(query).toLowerCase().split(/[\s,，;；、]+/).filter(Boolean)
      const scored = []
      for (const note of this.all()) {
        if (tag && !note.tags.includes(tag)) continue
        const score = scoreNote(note, terms)
        if (score > 0) scored.push({ note, score: note.archived ? Math.round(score * 50) / 100 : score })
      }
      scored.sort((a, b) => b.score - a.score || a.note.id.localeCompare(b.note.id))
      return { total: scored.length, results: scored.slice(0, limit) }
    },

    stats() {
      const all = this.all()
      return {
        total: all.length,
        archived: all.filter(n => n.archived).length,
        byTag: this.tagCounts(),
      }
    },

    create({ title, body, tags = [], visibility = 'team', author = '知识库用户' }) {
      const note = {
        id: nextId(),
        title,
        body,
        tags: [...new Set(tags.map(t => String(t).trim()).filter(Boolean))],
        visibility,
        author,
        archived: false,
        updatedAt: new Date().toISOString(),
      }
      notes.set(note.id, note)
      emit({ type: 'created', note })
      return note
    },

    delete(id) {
      const note = notes.get(id)
      if (!note) return null
      notes.delete(id)
      emit({ type: 'deleted', note })
      return note
    },

    purgeArchived() {
      const removed = this.all().filter(n => n.archived)
      for (const n of removed) {
        notes.delete(n.id)
        emit({ type: 'deleted', note: n })
      }
      return removed
    },

    markIndexBuilt() {
      indexBuiltAt = new Date().toISOString()
      return indexBuiltAt
    },

    get indexBuiltAt() {
      return indexBuiltAt
    },
  }
}

/** 笔记全文（markdown）。 */
export function noteMarkdown(note) {
  const meta = [
    `编号：${note.id}`,
    `标签：${note.tags.join('、') || '无'}`,
    `作者：${note.author}`,
    `更新于：${note.updatedAt.slice(0, 10)}`,
  ]
  if (note.archived) meta.push('状态：已归档')
  if (note.visibility === 'private') meta.push('可见范围：仅自己')
  return `# ${note.title}\n\n> ${meta.join(' · ')}\n\n${note.body}\n`
}

/** 正文第一行的纯文本摘要。 */
export function noteSummary(note, max = 60) {
  const line = note.body.split('\n').find(l => l.trim()) ?? ''
  const text = line.replace(/^[-#>\d.\s]+/, '').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}
