import { contentResult } from '../content/parts.js'

/**
 * CallToolResult 归一化 —— 把 MCP `tools/call` 的结果变成模型能读的形态。
 *
 * 返回值:
 *   - 一般情况:单个字符串;
 *   - 非 `isError` 且含白名单格式图片(`image` 块,或 blob 为图片的嵌入资源)时:
 *     `contentResult`(文本块 + `image_url` 块),由 Agent 按 `vision` 决定发给模型,
 *     或以 `unsupported_content` 工具级失败(见 docs/design/multimodal.md)。
 *
 * 各内容块的文本形态:
 *   - `text`          → 原文;
 *   - `image`         → 白名单格式且可上行时见上;否则 `[mcp:image mimeType=<mime>]`;
 *   - `audio`         → `[mcp:audio mimeType=<mime>]`;
 *   - `resource_link` → `[mcp:resource_link uri=<uri> name="<name>" mimeType=<mime>]`,
 *                       有 description 时另起一行附上 —— 模型据此决定要不要去读这个资源;
 *   - `resource`(嵌入资源)→ 带 `text` 时**原文全文**跟在 `[mcp:resource uri=… mimeType=…]`
 *                       头后面(早先只留占位符,模型看不到文件内容);`blob` 为白名单图片时
 *                       当图片处理,其余 blob 只给 `[mcp:resource uri=… mimeType=… blob=<n> bytes]`;
 *   - 未知 type        → `[mcp:<type>]`。
 * `content` 为空时退回 `structuredContent` 的 JSON。`isError: true` 时加前缀
 * `Error from MCP tool "<rawName>": `,且图片一律只留占位(错误结果不带图)。
 */

const WIRE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function attr(name, value) {
  if (value === undefined || value === null || value === '') return ''
  const s = String(value)
  return /[\s"\]]/.test(s) ? ` ${name}="${s.replace(/"/g, '\\"')}"` : ` ${name}=${s}`
}

function base64Bytes(data) {
  if (typeof data !== 'string') return 0
  const clean = data.replace(/\s+/g, '')
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor(clean.length * 3 / 4) - padding)
}

/**
 * 单个内容块的纯文本形态(不做图片上行)。
 *
 * @param {object} part
 * @returns {string}
 */
export function renderContentPart(part) {
  if (part === null || typeof part !== 'object') {
    return '[mcp:unknown]'
  }
  switch (part.type) {
    case 'text':
      return typeof part.text === 'string' ? part.text : ''
    case 'image':
      return `[mcp:image mimeType=${String(part.mimeType ?? '')}]`
    case 'audio':
      return `[mcp:audio mimeType=${String(part.mimeType ?? '')}]`
    case 'resource_link': {
      const head = `[mcp:resource_link${attr('uri', part.uri)}${attr('name', part.title ?? part.name)}${attr('mimeType', part.mimeType)}]`
      return typeof part.description === 'string' && part.description.length > 0
        ? `${head}\n${part.description}`
        : head
    }
    case 'resource': {
      const resource = part.resource && typeof part.resource === 'object' ? part.resource : {}
      const head = `[mcp:resource${attr('uri', resource.uri)}${attr('mimeType', resource.mimeType)}`
      if (typeof resource.text === 'string') return `${head}]\n${resource.text}`
      if (typeof resource.blob === 'string') return `${head} blob=${base64Bytes(resource.blob)} bytes]`
      return `${head}]`
    }
    default:
      return `[mcp:${String(part.type ?? 'unknown')}]`
  }
}

/** 是否可作为图片直接发给视觉模型:白名单格式 + 非空 base64。 */
function wireImageOf(part) {
  if (part?.type === 'image') {
    const mime = String(part.mimeType ?? '').toLowerCase()
    if (typeof part.data === 'string' && part.data.length > 0 && WIRE_IMAGE_TYPES.has(mime)) {
      return { mime, data: part.data }
    }
    return null
  }
  if (part?.type === 'resource' && part.resource && typeof part.resource === 'object') {
    const mime = String(part.resource.mimeType ?? '').toLowerCase()
    if (typeof part.resource.blob === 'string' && part.resource.blob.length > 0 && WIRE_IMAGE_TYPES.has(mime)) {
      return { mime, data: part.resource.blob }
    }
  }
  return null
}

function normalizeContent(result) {
  const content = result?.content
  if (Array.isArray(content) && content.length > 0) {
    return content.map(renderContentPart).join('\n')
  }
  const structured = result?.structuredContent
  if (structured !== undefined && structured !== null) {
    try {
      return JSON.stringify(structured)
    } catch {
      return ''
    }
  }
  return ''
}

/**
 * @param {object} result   MCP CallToolResult
 * @param {string} rawToolName
 * @returns {string | object}  字符串,或含图片时的 contentResult
 */
export function normalizeCallToolResult(result, rawToolName) {
  const body = normalizeContent(result ?? {})
  if (result?.isError === true) {
    return `Error from MCP tool "${String(rawToolName ?? '')}": ${body}`
  }
  const content = result?.content
  if (Array.isArray(content) && content.some((p) => wireImageOf(p))) {
    const parts = []
    for (const part of content) {
      const img = wireImageOf(part)
      if (img) {
        // 嵌入资源形式的图片:先给一行出处,再给图。
        if (part.type === 'resource') parts.push({ type: 'text', text: `[mcp:resource${attr('uri', part.resource.uri)}${attr('mimeType', img.mime)}]` })
        parts.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.data}` } })
      } else {
        parts.push({ type: 'text', text: renderContentPart(part) })
      }
    }
    return contentResult(parts)
  }
  return body
}

/**
 * `resources/read` 结果(`{ contents: [...] }`)的模型可读形态,规则与嵌入资源一致。
 *
 * @param {object} result
 * @returns {string | object}
 */
export function normalizeReadResourceResult(result) {
  const contents = Array.isArray(result?.contents) ? result.contents : []
  const asParts = contents.map((c) => ({ type: 'resource', resource: c }))
  if (asParts.length === 0) return ''
  return normalizeCallToolResult({ content: asParts }, '')
}
