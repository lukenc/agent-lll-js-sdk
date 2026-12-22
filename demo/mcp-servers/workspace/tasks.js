/**
 * 任务（tasks）：工具调用以 task 方式增强时，立刻返回 CreateTaskResult，在后台执行，
 * 客户端用 tasks/get 轮询、tasks/result 阻塞取结果、tasks/cancel 取消、tasks/list 列举。
 *
 * 任务绑定在会话上（鉴权模式下会话又绑定 client），其他会话看不到。
 */
import { randomUUID } from 'node:crypto'
import {
  ErrorCode, RELATED_TASK_META_KEY, RpcError, AbortedError, paginate, toRpcErrorObject,
} from './jsonrpc.js'

const DEFAULT_TTL_MS = 60_000
const MIN_TTL_MS = 1_000
const MAX_TTL_MS = 600_000
const POLL_INTERVAL_MS = 500
const PAGE_SIZE = 10
const TERMINAL = new Set(['completed', 'failed', 'cancelled'])

function clampTtl(ttl) {
  if (typeof ttl !== 'number' || !Number.isFinite(ttl)) return DEFAULT_TTL_MS
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.round(ttl)))
}

function snapshot(entry) {
  const t = entry.task
  return {
    taskId: t.taskId,
    status: t.status,
    ...(t.statusMessage !== undefined && { statusMessage: t.statusMessage }),
    createdAt: t.createdAt,
    lastUpdatedAt: t.lastUpdatedAt,
    ttl: t.ttl,
    pollInterval: t.pollInterval,
  }
}

export class TaskManager {
  /** @param {{ notify: (method: string, params: object) => void }} opts */
  constructor({ notify }) {
    this._notify = notify
    this._tasks = new Map()
  }

  /**
   * 创建任务并在后台运行 `work({ taskId, signal, setStatusMessage })`。
   * work 的返回值是 CallToolResult；isError 结果记为 failed，抛错记为 failed 并保留 JSON-RPC 错误。
   */
  start(taskParams, work, { immediateResponse } = {}) {
    const now = new Date().toISOString()
    const ac = new AbortController()
    let settle
    const entry = {
      task: {
        taskId: randomUUID(),
        status: 'working',
        statusMessage: '已开始执行',
        createdAt: now,
        lastUpdatedAt: now,
        ttl: clampTtl(taskParams?.ttl),
        pollInterval: POLL_INTERVAL_MS,
      },
      ac,
      done: new Promise(resolve => { settle = resolve }),
      settle,
      outcome: null,
      expired: false,
      timer: null,
    }
    const { taskId } = entry.task
    this._tasks.set(taskId, entry)
    // ttl 从创建时起算；到期时仍在执行的任务等它结束后再删
    entry.timer = setTimeout(() => this._expire(taskId), entry.task.ttl)
    entry.timer.unref?.()

    const setStatusMessage = message => {
      if (TERMINAL.has(entry.task.status)) return
      entry.task.statusMessage = message
      entry.task.lastUpdatedAt = new Date().toISOString()
    }
    Promise.resolve()
      .then(() => work({ taskId, signal: ac.signal, setStatusMessage }))
      .then(
        result => {
          if (result?.isError) this._finish(entry, 'failed', { result }, '工具返回了错误结果')
          else this._finish(entry, 'completed', { result }, '已完成')
        },
        err => {
          if (ac.signal.aborted || err instanceof AbortedError) return
          this._finish(entry, 'failed', { error: toRpcErrorObject(err) }, `执行失败：${err?.message ?? err}`)
        },
      )

    return {
      task: snapshot(entry),
      ...(immediateResponse && { _meta: { 'io.modelcontextprotocol/model-immediate-response': immediateResponse } }),
    }
  }

  _finish(entry, status, outcome, statusMessage) {
    if (TERMINAL.has(entry.task.status)) return
    entry.task.status = status
    entry.task.statusMessage = statusMessage
    entry.task.lastUpdatedAt = new Date().toISOString()
    entry.outcome = outcome
    entry.settle()
    this._notify('notifications/tasks/status', snapshot(entry))
    if (entry.expired) this._tasks.delete(entry.task.taskId)
  }

  _expire(taskId) {
    const entry = this._tasks.get(taskId)
    if (!entry) return
    if (TERMINAL.has(entry.task.status)) this._tasks.delete(taskId)
    else entry.expired = true
  }

  _lookup(taskId) {
    if (typeof taskId !== 'string') throw new RpcError(ErrorCode.InvalidParams, 'taskId 必须是字符串')
    const entry = this._tasks.get(taskId)
    if (!entry) throw new RpcError(ErrorCode.InvalidParams, `任务不存在或已过期：${taskId}`)
    return entry
  }

  get(taskId) {
    return snapshot(this._lookup(taskId))
  }

  /** 阻塞到任务进入终态，返回原请求本该得到的结果（或同样的 JSON-RPC 错误）。 */
  async result(taskId, signal) {
    const entry = this._lookup(taskId)
    if (!TERMINAL.has(entry.task.status)) {
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(new AbortedError(signal.reason))
        if (signal?.aborted) return onAbort()
        signal?.addEventListener('abort', onAbort, { once: true })
        entry.done.then(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        })
      })
    }
    const { outcome } = entry
    if (outcome?.error) throw new RpcError(outcome.error.code, outcome.error.message, outcome.error.data)
    if (!outcome?.result) throw new RpcError(ErrorCode.InternalError, `任务已${entry.task.status === 'cancelled' ? '取消' : '结束'}，没有可返回的结果`)
    const { result } = outcome
    return { ...result, _meta: { ...result._meta, [RELATED_TASK_META_KEY]: { taskId } } }
  }

  list(cursor) {
    const all = [...this._tasks.values()].map(snapshot)
    const { page, nextCursor } = paginate(all, cursor, PAGE_SIZE, 'tasks')
    return { tasks: page, ...(nextCursor && { nextCursor }) }
  }

  cancel(taskId) {
    const entry = this._lookup(taskId)
    if (TERMINAL.has(entry.task.status)) {
      throw new RpcError(ErrorCode.InvalidParams, `任务已处于终态（${entry.task.status}），不能取消`)
    }
    entry.ac.abort('客户端取消了任务')
    this._finish(entry, 'cancelled', { cancelled: true }, '客户端取消了任务')
    return snapshot(entry)
  }

  closeAll() {
    for (const entry of this._tasks.values()) {
      clearTimeout(entry.timer)
      if (!TERMINAL.has(entry.task.status)) {
        entry.ac.abort('会话已关闭')
        entry.task.status = 'cancelled'
        entry.settle()
      }
    }
    this._tasks.clear()
  }
}
