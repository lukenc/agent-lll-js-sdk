/**
 * MCP 配置加载 —— 让用户把 MCP 服务端 README 里的那段配置原样贴进来就能用。
 *
 * 接受的输入:
 *   - 对象:`{ mcpServers: {...} }`(Claude Desktop / Claude Code / Cursor / Windsurf / Cline)、
 *     `{ servers: {...}, inputs?: [...] }`(VS Code `mcp.json`)、`{ mcp: { servers, inputs } }`
 *     (VS Code settings.json)、`{ context_servers: {...} }`(Zed),或单个服务端条目
 *     `{ command, args }` / `{ url }`(此时用 `options.name` 命名);
 *   - 字符串:JSON / JSONC(允许注释与尾逗号)、README 片段(只有 `"name": { ... }` 没有外层
 *     大括号),或整段 Markdown —— 取其中的代码块逐个解析,含服务端配置的合并起来。
 *
 * 服务端条目的写法差异在这里抹平:
 *   - 传输:`type` / `transport` 取 `stdio` | `http` | `streamable-http` | `streamableHttp` |
 *     `sse` | `local`(→ stdio)| `remote`(→ auto);没写时有 `command` 即 stdio,
 *     `httpUrl` 即 Streamable HTTP(Gemini CLI),`url` / `serverUrl` 即 `auto`(先试
 *     Streamable HTTP、4xx 再退回 SSE);
 *   - `command` 可以是数组(opencode 的写法),拆成 command + args;
 *   - `environment`(opencode)等同 `env`;`disabled: true` / `enabled: false` 跳过;
 *   - 工具筛选:`includeTools` / `excludeTools`(Gemini CLI)、`disabledTools`(Cline);
 *   - 免确认:`autoApprove` / `alwaysAllow`(Cline)、`trust: true`(Gemini CLI);
 *   - 超时:`timeout`(毫秒)。
 *
 * 变量展开(command / args / env / url / headers / cwd):
 *   `${VAR}`、`${VAR:-默认值}`(Claude Code)、`${env:VAR}`(VS Code / Cursor)、
 *   `${input:id}`(VS Code inputs,值由 `options.inputs` 或 `options.resolveInput` 提供)、
 *   `${workspaceFolder}`、`${userHome}`、`${pathSeparator}`。`$$` 不处理,`$VAR` 不展开。
 *   缺失的变量默认抛 `MCPConfigError`(只列变量**名**,绝不带值)。
 *
 * 只做解析与归一化,不连接;连接见 `MCPManager`。
 */

import { MCPConfigError } from './errors.js'

const CONTAINER_KEYS = ['mcpServers', 'servers', 'context_servers']
const SERVER_HINT_KEYS = ['command', 'url', 'serverUrl', 'httpUrl', 'type', 'transport']

/**
 * @typedef {object} McpServerSpec
 * @property {string} name
 * @property {boolean} disabled
 * @property {object} options        可直接交给 `createMCPClient` 的选项(含 name / transport)
 * @property {{ include?: string[], exclude?: string[] }} toolFilter
 * @property {{ trust: boolean, autoApprove: string[] }} approval
 * @property {object | undefined} oauth  原样保留的 oauth 配置块
 */

/**
 * @param {string | object} input
 * @param {{
 *   name?: string,                       单条目输入时的服务端名
 *   env?: Record<string, string | undefined>,  变量来源,默认 process.env(浏览器为 {})
 *   inputs?: Record<string, string>,     `${input:id}` 的取值
 *   resolveInput?: (input: { id: string, description?: string, password?: boolean, type?: string }) => string | undefined,
 *   workspaceFolder?: string,            `${workspaceFolder}` 的取值,默认 process.cwd()
 *   onMissingVariable?: 'error' | 'empty',
 * }} [options]
 * @returns {{ servers: McpServerSpec[], warnings: string[] }}
 */
export function parseMcpConfig(input, options = {}) {
  const warnings = []
  const root = toConfigObject(input, options, warnings)
  const { entries, inputs } = extractServerEntries(root, options)
  if (entries.length === 0) {
    throw new MCPConfigError('no MCP server entries found in the configuration', { reason: 'empty' })
  }

  const ctx = {
    env: options.env ?? defaultEnv(),
    inputs: options.inputs ?? {},
    inputDefs: new Map(inputs.map((i) => [i.id, i])),
    resolveInput: options.resolveInput,
    workspaceFolder: options.workspaceFolder ?? defaultCwd(),
    onMissing: options.onMissingVariable === 'empty' ? 'empty' : 'error',
  }

  const seen = new Set()
  const servers = []
  for (const [name, raw] of entries) {
    if (seen.has(name)) {
      warnings.push(`server "${name}" is defined more than once; the last definition wins`)
      const idx = servers.findIndex((s) => s.name === name)
      if (idx !== -1) servers.splice(idx, 1)
    }
    seen.add(name)
    servers.push(normalizeServer(name, raw, ctx, warnings))
  }
  return { servers, warnings }
}

// ─────────────────────────────────────────────────────────────────────────────
// 输入 → 对象
// ─────────────────────────────────────────────────────────────────────────────

function toConfigObject(input, options, warnings) {
  if (input && typeof input === 'object') return input
  if (typeof input !== 'string' || input.trim() === '') {
    throw new MCPConfigError('MCP configuration must be an object or a non-empty string', { reason: 'invalid_input' })
  }

  // 1) 整段就是 JSON / JSONC / 片段
  const direct = tryParseLoose(input)
  if (direct !== undefined && looksLikeConfig(direct, options)) return direct

  // 2) Markdown:逐个代码块解析,把含服务端配置的合并起来
  const blocks = extractCodeBlocks(input)
  const merged = { mcpServers: {}, inputs: [] }
  let found = 0
  for (const block of blocks) {
    const parsed = tryParseLoose(block)
    if (parsed === undefined || !looksLikeConfig(parsed, options)) continue
    const { entries, inputs } = extractServerEntries(parsed, options)
    for (const [name, raw] of entries) {
      if (merged.mcpServers[name] !== undefined) {
        warnings.push(`server "${name}" appears in more than one code block; using the later one`)
      }
      merged.mcpServers[name] = raw
    }
    merged.inputs.push(...inputs)
    found++
  }
  if (found > 0) return merged

  throw new MCPConfigError(
    'could not find an MCP server configuration (expected JSON with "mcpServers" / "servers", or a Markdown code block containing one)',
    { reason: 'not_found' },
  )
}

function looksLikeConfig(obj, options) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
  if (CONTAINER_KEYS.some((k) => obj[k] && typeof obj[k] === 'object')) return true
  if (obj.mcp && typeof obj.mcp === 'object' && obj.mcp.servers) return true
  if (isServerEntry(obj)) return typeof options.name === 'string' || true
  // 片段 `"name": { "command": ... }` 包上大括号后,值是服务端条目
  const values = Object.values(obj)
  return values.length > 0 && values.every((v) => isServerEntry(v))
}

function isServerEntry(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v) && SERVER_HINT_KEYS.some((k) => k in v)
    && (typeof v.command === 'string' || Array.isArray(v.command) || typeof v.url === 'string'
      || typeof v.serverUrl === 'string' || typeof v.httpUrl === 'string')
}

/** 返回 `[[name, entry], ...]` 与 VS Code `inputs` 定义。 */
function extractServerEntries(obj, options) {
  const inputs = []
  const collectInputs = (list) => {
    if (Array.isArray(list)) for (const i of list) if (i && typeof i.id === 'string') inputs.push(i)
  }
  collectInputs(obj.inputs)

  let container
  for (const key of CONTAINER_KEYS) {
    if (obj[key] && typeof obj[key] === 'object' && !Array.isArray(obj[key])) {
      container = obj[key]
      break
    }
  }
  if (!container && obj.mcp && typeof obj.mcp === 'object') {
    container = obj.mcp.servers
    collectInputs(obj.mcp.inputs)
  }
  if (!container && isServerEntry(obj)) {
    const name = typeof options.name === 'string' && options.name ? options.name : deriveName(obj)
    return { entries: [[name, obj]], inputs }
  }
  if (!container) {
    const values = Object.entries(obj).filter(([, v]) => isServerEntry(v))
    return { entries: values, inputs }
  }
  return {
    entries: Object.entries(container).filter(([, v]) => v && typeof v === 'object'),
    inputs,
  }
}

function deriveName(entry) {
  const cmd = Array.isArray(entry.command) ? entry.command[0] : entry.command
  if (typeof cmd === 'string') {
    // `npx -y @scope/server-github` → server-github
    const args = Array.isArray(entry.command) ? entry.command.slice(1) : entry.args ?? []
    const pkg = args.find((a) => typeof a === 'string' && !a.startsWith('-'))
    const base = (pkg ?? cmd).split('/').pop().replace(/@[\d.]+.*$/, '')
    return base || 'mcp'
  }
  const url = entry.url ?? entry.serverUrl ?? entry.httpUrl
  try {
    return new URL(url).hostname.split('.').filter((p) => p !== 'www' && p !== 'mcp')[0] || 'mcp'
  } catch {
    return 'mcp'
  }
}

/** Markdown 代码块(``` 或 ~~~ 围栏)的内容;不认语言标签,都试一遍。 */
export function extractCodeBlocks(markdown) {
  const out = []
  const re = /(^|\n)[ \t]*(```|~~~)[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/g
  let m
  while ((m = re.exec(markdown)) !== null) out.push(m[3])
  return out
}

/**
 * 宽松 JSON:去注释、去尾逗号;失败时再试"包一层大括号"(README 片段常见)。
 * 解析失败返回 undefined。
 */
export function tryParseLoose(text) {
  const base = stripJsonComments(String(text)).trim()
  if (base === '') return undefined
  // 片段末尾常带一个逗号(从更大的对象里剪出来的),包上大括号后才成为"尾逗号"。
  for (const candidate of [base, `{${base}}`]) {
    try {
      return JSON.parse(stripTrailingCommas(candidate))
    } catch {
      // 继续下一个候选
    }
  }
  return undefined
}

function stripJsonComments(text) {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const next = text[i + 1]
    if (inString) {
      out += c
      if (c === '\\') { out += next ?? ''; i++ } else if (c === '"') inString = false
      continue
    }
    if (c === '"') { inString = true; out += c; continue }
    if (c === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (c === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    out += c
  }
  return out
}

function stripTrailingCommas(text) {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      out += c
      if (c === '\\') { out += text[i + 1] ?? ''; i++ } else if (c === '"') inString = false
      continue
    }
    if (c === '"') { inString = true; out += c; continue }
    if (c === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j])) j++
      if (text[j] === '}' || text[j] === ']') continue
    }
    out += c
  }
  return out
}

// ─────────────────────────────────────────────────────────────────────────────
// 条目归一化
// ─────────────────────────────────────────────────────────────────────────────

const TRANSPORT_ALIASES = Object.freeze({
  stdio: 'stdio',
  local: 'stdio',
  http: 'http',
  'streamable-http': 'http',
  streamablehttp: 'http',
  streamable_http: 'http',
  sse: 'sse',
  remote: 'auto',
  auto: 'auto',
})

function normalizeServer(name, raw, ctx, warnings) {
  const missing = new Set()
  const expand = (value) => expandVariables(value, ctx, missing)

  const disabled = raw.disabled === true || raw.enabled === false
  const typeRaw = raw.type ?? raw.transport
  let transport
  if (typeof typeRaw === 'string') {
    transport = TRANSPORT_ALIASES[typeRaw.toLowerCase()]
    if (!transport) {
      // 不认识的名字原样交给 createMCPClient —— 可能是用户 registerTransport 的自定义传输。
      transport = typeRaw
    }
  }

  let command = raw.command
  let args = Array.isArray(raw.args) ? raw.args.slice() : []
  if (Array.isArray(command)) {
    args = [...command.slice(1), ...args]
    command = command[0]
  }
  const url = raw.httpUrl ?? raw.url ?? raw.serverUrl
  if (!transport) {
    if (typeof command === 'string') transport = 'stdio'
    else if (typeof raw.httpUrl === 'string') transport = 'http'
    else if (typeof url === 'string') transport = 'auto'
  }
  if (!transport) {
    throw new MCPConfigError(`MCP server "${name}" has neither "command" nor "url"`, { serverName: name, reason: 'missing_target' })
  }

  const options = { name, transport }
  if (transport === 'stdio') {
    if (typeof command !== 'string' || command.length === 0) {
      throw new MCPConfigError(`MCP server "${name}" uses stdio but has no "command"`, { serverName: name, field: 'command', reason: 'missing_command' })
    }
    options.command = expand(command)
    options.args = args.map((a) => expand(String(a)))
    const env = raw.env ?? raw.environment
    if (env && typeof env === 'object') {
      options.env = {}
      for (const [k, v] of Object.entries(env)) {
        if (v === null) options.env[k] = null
        else options.env[k] = expand(String(v))
      }
    }
    if (typeof raw.cwd === 'string') options.cwd = expand(raw.cwd)
    if (raw.inheritEnv === false) options.inheritEnv = false
  } else {
    if (typeof url !== 'string' || url.length === 0) {
      throw new MCPConfigError(`MCP server "${name}" has no "url"`, { serverName: name, field: 'url', reason: 'missing_url' })
    }
    options.url = expand(url)
    if (raw.headers && typeof raw.headers === 'object') {
      options.headers = {}
      for (const [k, v] of Object.entries(raw.headers)) options.headers[k] = expand(String(v))
    }
  }
  if (typeof raw.timeout === 'number' && raw.timeout > 0) options.requestTimeoutMs = raw.timeout

  if (missing.size > 0) {
    if (ctx.onMissing === 'error' && !disabled) {
      const names = [...missing]
      throw new MCPConfigError(
        `MCP server "${name}" references undefined variable(s): ${names.join(', ')}`,
        { serverName: name, reason: 'missing_variables', variables: names },
      )
    }
    warnings.push(`server "${name}": undefined variable(s) replaced with empty strings: ${[...missing].join(', ')}`)
  }

  // README 里常见的占位符没替换就会以"认证失败"的形式暴露,提前提醒(只报键名)。
  for (const [where, map] of [['env', options.env], ['headers', options.headers]]) {
    if (!map) continue
    for (const [k, v] of Object.entries(map)) {
      if (typeof v === 'string' && looksLikePlaceholder(v)) {
        warnings.push(`server "${name}": ${where}.${k} looks like an unreplaced placeholder`)
      }
    }
  }

  const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : undefined)
  const exclude = [...(strList(raw.excludeTools) ?? []), ...(strList(raw.disabledTools) ?? [])]
  return {
    name,
    disabled,
    options,
    toolFilter: {
      include: strList(raw.includeTools),
      exclude: exclude.length > 0 ? exclude : undefined,
    },
    approval: {
      trust: raw.trust === true,
      autoApprove: [...(strList(raw.autoApprove) ?? []), ...(strList(raw.alwaysAllow) ?? [])],
    },
    oauth: raw.oauth && typeof raw.oauth === 'object' ? { ...raw.oauth } : undefined,
  }
}

function looksLikePlaceholder(v) {
  return /^<[^>]+>$/.test(v.trim())
    || /^(your[_-]|YOUR[_-]|xxx+$|XXX+$|<YOUR)/.test(v.trim())
    || /^(sk|ghp|github_pat)[-_]x{4,}/i.test(v.trim())
}

/**
 * 展开 `${...}`。未定义的变量记入 `missing`,先替换为空串(是否报错由调用方决定)。
 *
 * @param {string} value
 * @param {{ env: object, inputs: object, inputDefs: Map, resolveInput?: Function, workspaceFolder: string }} ctx
 * @param {Set<string>} missing
 */
export function expandVariables(value, ctx, missing = new Set()) {
  if (typeof value !== 'string' || value.indexOf('${') === -1) return value
  return value.replace(/\$\{([^}]+)\}/g, (whole, body) => {
    const expr = body.trim()
    if (expr === 'workspaceFolder' || expr === 'workspaceRoot') return ctx.workspaceFolder ?? ''
    if (expr === 'userHome') return ctx.env.HOME ?? ctx.env.USERPROFILE ?? ''
    if (expr === 'pathSeparator' || expr === '/') return pathSeparator()
    if (expr.startsWith('input:')) {
      const id = expr.slice('input:'.length)
      if (Object.prototype.hasOwnProperty.call(ctx.inputs, id)) return String(ctx.inputs[id])
      if (typeof ctx.resolveInput === 'function') {
        const def = ctx.inputDefs.get(id) ?? { id }
        const v = ctx.resolveInput({ id, description: def.description, password: def.password, type: def.type })
        if (typeof v === 'string') return v
      }
      missing.add(`input:${id}`)
      return ''
    }
    let name = expr.startsWith('env:') ? expr.slice(4) : expr
    let fallback
    const dash = name.indexOf(':-')
    if (dash !== -1) {
      fallback = name.slice(dash + 2)
      name = name.slice(0, dash)
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return whole // 不像变量名:原样保留
    const v = ctx.env[name]
    if (typeof v === 'string' && v.length > 0) return v
    if (fallback !== undefined) return fallback
    missing.add(name)
    return ''
  })
}

function defaultEnv() {
  return typeof process !== 'undefined' && process.env ? process.env : {}
}

function defaultCwd() {
  try {
    return typeof process !== 'undefined' && typeof process.cwd === 'function' ? process.cwd() : ''
  } catch {
    return ''
  }
}

function pathSeparator() {
  return typeof process !== 'undefined' && process.platform === 'win32' ? '\\' : '/'
}
