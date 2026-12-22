/**
 * JSON-RPC 与 MCP 通用小工具：错误码、消息分类、分页游标、极简 JSON Schema 校验。
 */

export const LATEST_PROTOCOL_VERSION = '2025-11-25'
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
/** HTTP 请求没带 MCP-Protocol-Version 头时按规范假定的版本。 */
export const FALLBACK_HTTP_PROTOCOL_VERSION = '2025-03-26'

export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  RequestTimeout: -32001,
  ResourceNotFound: -32002,
  UrlElicitationRequired: -32042,
}

export const RELATED_TASK_META_KEY = 'io.modelcontextprotocol/related-task'

/** 以 JSON-RPC error 回给对端的错误。data 只放可公开的标量/结构。 */
export class RpcError extends Error {
  constructor(code, message, data) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    if (data !== undefined) this.data = data
  }

  toJSON() {
    return { code: this.code, message: this.message, ...(this.data !== undefined && { data: this.data }) }
  }
}

/** 请求被取消（notifications/cancelled、tasks/cancel 或会话关闭）。 */
export class AbortedError extends Error {
  constructor(reason = '已取消') {
    super(String(reason))
    this.name = 'AbortedError'
  }
}

export function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isRequestId(v) {
  return typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))
}

/** 'request' | 'notification' | 'response' | null（不是合法的 JSON-RPC 2.0 消息） */
export function classify(msg) {
  if (!isObject(msg) || msg.jsonrpc !== '2.0') return null
  if (typeof msg.method === 'string') {
    if ('params' in msg && msg.params !== undefined && !isObject(msg.params)) return null
    if (!('id' in msg)) return 'notification'
    return isRequestId(msg.id) ? 'request' : null
  }
  if ('method' in msg) return null
  if (!isRequestId(msg.id) && !('error' in msg && msg.id == null)) return null
  if ('result' in msg && !('error' in msg)) return 'response'
  if ('error' in msg && !('result' in msg) && isObject(msg.error)) return 'response'
  return null
}

/** 把任意错误转成 JSON-RPC error 对象。非 RpcError 一律按内部错误报，不泄漏堆栈。 */
export function toRpcErrorObject(err) {
  if (err instanceof RpcError) return err.toJSON()
  return { code: ErrorCode.InternalError, message: `服务器内部错误：${err?.message ?? String(err)}` }
}

// ==================== 分页 ====================

export function encodeCursor(kind, offset) {
  return Buffer.from(JSON.stringify({ k: kind, o: offset })).toString('base64url')
}

function decodeCursor(kind, cursor) {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (parsed?.k === kind && Number.isInteger(parsed.o) && parsed.o >= 0) return parsed.o
  } catch { /* 落到下面的统一报错 */ }
  throw new RpcError(ErrorCode.InvalidParams, '无效的分页游标（cursor）')
}

/** 不透明游标分页。游标越界（列表变短）时返回空页而不是报错。 */
export function paginate(items, cursor, pageSize, kind) {
  if (cursor !== undefined && typeof cursor !== 'string') {
    throw new RpcError(ErrorCode.InvalidParams, 'cursor 必须是字符串')
  }
  const offset = cursor === undefined ? 0 : decodeCursor(kind, cursor)
  const page = items.slice(offset, offset + pageSize)
  const next = offset + pageSize
  return { page, nextCursor: next < items.length ? encodeCursor(kind, next) : undefined }
}

// ==================== 极简 JSON Schema 校验 ====================

const TYPE_NAMES = { string: '字符串', integer: '整数', number: '数字', boolean: '布尔值', array: '数组', object: '对象' }

function typeOk(type, v) {
  switch (type) {
    case 'string': return typeof v === 'string'
    case 'integer': return Number.isInteger(v)
    case 'number': return typeof v === 'number' && Number.isFinite(v)
    case 'boolean': return typeof v === 'boolean'
    case 'array': return Array.isArray(v)
    case 'object': return isObject(v)
    default: return true
  }
}

function checkValue(schema, v, path, errors) {
  if (schema.type && !typeOk(schema.type, v)) {
    errors.push(`${path} 应为${TYPE_NAMES[schema.type] ?? schema.type}`)
    return
  }
  if (schema.enum && !schema.enum.includes(v)) errors.push(`${path} 只能取 ${schema.enum.join(' / ')}`)
  if (typeof v === 'string') {
    if (schema.minLength !== undefined && v.trim().length < schema.minLength) errors.push(`${path} 不能为空`)
    if (schema.maxLength !== undefined && v.length > schema.maxLength) errors.push(`${path} 最长 ${schema.maxLength} 个字符`)
    if (schema.pattern && !new RegExp(schema.pattern).test(v)) errors.push(`${path} 格式不正确`)
  }
  if (typeof v === 'number') {
    if (schema.minimum !== undefined && v < schema.minimum) errors.push(`${path} 不能小于 ${schema.minimum}`)
    if (schema.maximum !== undefined && v > schema.maximum) errors.push(`${path} 不能大于 ${schema.maximum}`)
  }
  if (Array.isArray(v)) {
    if (schema.minItems !== undefined && v.length < schema.minItems) errors.push(`${path} 至少需要 ${schema.minItems} 项`)
    if (schema.maxItems !== undefined && v.length > schema.maxItems) errors.push(`${path} 最多 ${schema.maxItems} 项`)
    if (schema.items) v.forEach((item, i) => checkValue(schema.items, item, `${path}[${i}]`, errors))
  }
  if (isObject(v) && schema.type === 'object') checkObject(schema, v, path, errors)
}

function checkObject(schema, obj, path, errors) {
  const props = schema.properties ?? {}
  for (const key of schema.required ?? []) {
    if (obj[key] === undefined) errors.push(`缺少必填参数 ${path ? `${path}.` : ''}${key}`)
  }
  for (const [key, value] of Object.entries(obj)) {
    const sub = props[key]
    const subPath = path ? `${path}.${key}` : key
    if (!sub) {
      if (schema.additionalProperties === false) errors.push(`不认识的参数 ${subPath}`)
      continue
    }
    if (value === undefined) continue
    checkValue(sub, value, subPath, errors)
  }
}

/** @returns {string[]} 中文错误列表；空数组表示通过 */
export function validateArgs(schema, value) {
  const errors = []
  if (!isObject(value)) return ['参数必须是对象']
  checkObject(schema, value, '', errors)
  return errors
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError(signal.reason))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new AbortedError(signal.reason))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
