/**
 * MCP stdio Transport —— 基于 `child_process.spawn` 的本地子进程 transport.
 *
 * 语义(对齐 MCP 2025-03-26 规范):
 *   - stdin / stdout 作为双向 JSON-RPC 通道,每条消息一行(换行结尾);
 *   - stderr 作为 server 的日志通道,透传给 `options.onStderr`(未配置则
 *     `console.warn`),不参与 JSON-RPC;
 *   - 子进程 exit / error 映射为一次 `onClose({ code, signal, cause? })` 回调,
 *     之后 `send()` 立即 reject,以避免把消息写进已关闭的管道。
 *
 * ## 自注册
 *
 * 模块加载时调用 `_setBuiltinTransport('stdio', stdioFactory)` 将自己注册到
 * transport 注册表。`createMCPClient` 在需要时 `await import('./stdio.js')` 懒加
 * 载本模块,因此自注册与懒加载互不冲突。
 *
 * ## 公开符号
 *
 * - `stdioFactory(options)` —— 异步返回 `MCP_Transport` 对象({ send, onMessage,
 *   onError, onClose, close }).
 * - `createLineBuffer({ onLine })` —— 内部行帧缓冲工厂,供属性测试(task 11.4)
 *   直接消费以避免重复实现。对外保持独立导出,纯函数可安全在不同测试场景复用。
 *
 * @see Requirements 1.2, 2.4, 2.5, 2.6, 7.4
 */

import { codec } from '../codec.js'
import { _setBuiltinTransport } from './index.js'

/**
 * 行帧缓冲器 —— 将字节流按 `\n` 切分为整行,并在每条非空行上调用 `onLine`.
 *
 * 设计要点:
 *   - 支持字符串或 Buffer chunk(Buffer 会被 `.toString('utf8')` 解码,
 *     上层也可预先 `setEncoding('utf8')` 让 'data' 直接是字符串).
 *   - 空行(`\n\n` 之间零字节,或 `\r` 之后的空串)被直接忽略,满足 Req 2.4.
 *   - 末尾未带 `\n` 的残片保留在 buffer 中,待下个 chunk 拼接或 `flush()` 强行提交.
 *   - `onLine` 抛出的异常 **不会** 被本模块吞掉(上层调用 codec.decodeLine 有自己的
 *     try/catch);这样能避免 transport 层静默丢弃业务逻辑 bug.
 *
 * @param {{ onLine: (line: string) => void }} handlers
 * @returns {{ push(chunk: string | Buffer): void, flush(): void }}
 */
export function createLineBuffer(handlers) {
  if (!handlers || typeof handlers.onLine !== 'function') {
    throw new TypeError('createLineBuffer: handlers.onLine must be a function')
  }
  const onLine = handlers.onLine
  let buffer = ''

  function emit(line) {
    // 允许 \r\n 行尾:剥掉末尾 \r 以兼容 Windows 换行风格的 server.
    const normalized = line.length > 0 && line.charCodeAt(line.length - 1) === 0x0d
      ? line.slice(0, -1)
      : line
    if (normalized.length === 0) return
    onLine(normalized)
  }

  return {
    push(chunk) {
      if (chunk === null || chunk === undefined) return
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (str.length === 0) return
      buffer += str
      let idx = buffer.indexOf('\n')
      while (idx !== -1) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        emit(line)
        idx = buffer.indexOf('\n')
      }
    },
    flush() {
      if (buffer.length === 0) return
      const line = buffer
      buffer = ''
      emit(line)
    },
  }
}

/**
 * stdio transport 工厂.
 *
 * 参数契约(`CreateMCPClientOptions` 中 `transport: 'stdio'` 分支):
 *   - `command: string`(required)
 *   - `args?: string[]`
 *   - `env?: Record<string,string>` —— 只有显式传入才覆盖;默认继承父进程环境.
 *   - `cwd?: string`
 *   - `onStderr?: (chunk: string) => void`
 *
 * 返回的 transport 对象约定:
 *   - `send(msg)`:encode + append `'\n'`;stdin 已关闭或子进程已退出 → reject.
 *   - `onMessage(cb)` / `onError(cb)` / `onClose(cb)`:生命周期内最多注册一次.
 *     若 `onClose` 在子进程已退出之后才注册,回调会在下一 microtask 用
 *     缓存的 reason 调用一次.
 *   - `close()`:幂等;`stdin.end()` → 等 `closeGraceMs`(默认 2s)→ SIGTERM →
 *     等 `killGraceMs`(默认 2s)→ SIGKILL;子进程退出即 resolve,最坏情况下也会返回.
 *
 * @param {object} options
 * @returns {Promise<{
 *   send: (msg: object) => Promise<void>,
 *   onMessage: (cb: (msg: object) => void) => void,
 *   onError: (cb: (err: { kind: string, cause?: unknown }) => void) => void,
 *   onClose: (cb: (reason?: { code?: number|null, signal?: string|null, cause?: unknown }) => void) => void,
 *   close: () => Promise<void>,
 * }>}
 */
export async function stdioFactory(options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('stdioFactory: options must be an object')
  }
  if (typeof options.command !== 'string' || options.command.length === 0) {
    throw new TypeError('stdioFactory: options.command must be a non-empty string')
  }

  // Keep Node-only process APIs behind a dynamic import so the browser IIFE can include
  // the stdio feature without installing a static `node:child_process` loader.
  const { spawn } = await import('node:child_process')

  // env 是**合并**而不是替换:`mcpServers` 配置里的 `env` 只写新增变量(token 之类),
  // 若整体替换,PATH 跟着没了,`npx` / `node` 直接 ENOENT。见 buildChildEnv。
  const spawnOptions = {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildChildEnv({ env: options.env, inheritEnv: options.inheritEnv }),
  }
  if (options.cwd !== undefined) spawnOptions.cwd = options.cwd

  const { command, args } = resolveSpawnCommand(options.command, options.args ?? [], spawnOptions)
  const child = spawn(command, args, spawnOptions)
  const closeGraceMs = positiveOr(options.closeGraceMs, 2000)
  const killGraceMs = positiveOr(options.killGraceMs, 2000)

  /** @type {null | ((msg: object) => void)} */
  let onMessageCb = null
  /** @type {null | ((err: { kind: string, cause?: unknown }) => void)} */
  let onErrorCb = null
  /** @type {null | ((reason?: object) => void)} */
  let onCloseCb = null

  /** 已经发出 onClose / 等价处于 closed 状态? 防止重复触发. */
  let closed = false
  /** 最近一次 close reason,供迟到的 onClose 注册使用. */
  let closeReason = null
  /** close() 幂等 Promise 缓存. */
  let closePromise = null

  // ----- stdout: 行帧 → codec.decodeLine → onMessage / onError -----
  child.stdout.setEncoding('utf8')
  const stdoutBuffer = createLineBuffer({
    onLine: (line) => {
      let msg
      try {
        msg = codec.decodeLine(line)
      } catch (err) {
        // codec 已经保证抛 MCPProtocolError({ kind: 'malformed_frame' })
        if (onErrorCb) {
          try {
            onErrorCb({ kind: 'malformed_frame', cause: err })
          } catch (_cbErr) {
            // 吞掉回调内部错误以保护 transport 生命周期
          }
        }
        return
      }
      if (onMessageCb) {
        onMessageCb(msg)
      }
    },
  })
  child.stdout.on('data', (chunk) => {
    stdoutBuffer.push(chunk)
  })
  child.stdout.on('end', () => {
    // EOF 时把残余未换行的内容也递交(理论上 server 不会这么干,但防御性处理)
    stdoutBuffer.flush()
  })
  child.stdout.on('error', () => {
    // stdout 读取错误不单独触发 onError;父级 'exit' / 'error' 会覆盖终态.
  })

  // ----- stderr: 透传或 console.warn -----
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    if (typeof options.onStderr === 'function') {
      try {
        options.onStderr(chunk)
      } catch (_cbErr) {
        // 用户回调抛错不破坏 transport
      }
    } else {
      // 默认:仍然给开发者留一条肉眼可见的线索,生产环境可由调用方覆盖 onStderr.
      // eslint-disable-next-line no-console
      console.warn('[mcp:stdio:stderr]', chunk)
    }
  })
  child.stderr.on('error', () => {
    // 同 stdout: 静默,终态由父级 'exit' / 'error' 决定
  })

  // ----- 子进程生命周期: exit / error → onClose -----
  function fireClose(reason) {
    if (closed) return
    closed = true
    closeReason = reason
    if (onCloseCb) {
      try {
        onCloseCb(reason)
      } catch (_cbErr) {
        // 吞掉回调异常,transport 不应再抛
      }
    }
  }
  child.on('exit', (code, signal) => {
    fireClose({ code, signal })
  })
  child.on('error', (err) => {
    fireClose({ cause: err })
  })
  // child.stdin 写入失败时 (EPIPE) 也会触发 'error' 事件,我们静默处理,
  // 真正的关闭信号由 'exit' 给出;若 'error' 先于 'exit' 到达,fireClose 仍会执行.
  child.stdin.on('error', () => {
    // EPIPE / ERR_STREAM_DESTROYED 等由 send() 的 write callback 处理, 这里不再重复
  })

  // ----- 公共方法 -----

  function send(msg) {
    return new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error('stdio transport: child process exited'))
        return
      }
      const stdin = child.stdin
      if (!stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
        reject(new Error('stdio transport: stdin closed'))
        return
      }
      let payload
      try {
        payload = codec.encode(msg) + '\n'
      } catch (err) {
        reject(err)
        return
      }
      stdin.write(payload, (err) => {
        if (err) reject(err)
        else resolve()
      })
    })
  }

  function onMessage(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('stdio transport: onMessage callback must be a function')
    }
    onMessageCb = cb
  }

  function onError(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('stdio transport: onError callback must be a function')
    }
    onErrorCb = cb
  }

  function onClose(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('stdio transport: onClose callback must be a function')
    }
    onCloseCb = cb
    // 若已经处于 closed 状态,则在 microtask 中回放一次,避免丢失终态.
    if (closed) {
      const reason = closeReason
      queueMicrotask(() => {
        try {
          cb(reason)
        } catch (_cbErr) {
          // 吞掉回调异常
        }
      })
    }
  }

  function close() {
    if (closePromise) return closePromise
    closePromise = new Promise((resolve) => {
      if (closed) {
        resolve()
        return
      }

      // 规范建议的关停顺序:关 stdin → 等它自己退出 → SIGTERM → 再等 → SIGKILL。
      // 只发 SIGTERM 不升级的话,忽略 SIGTERM 的服务端会让 close() 永远不返回。
      const timers = []
      const finish = () => {
        for (const t of timers) clearTimeout(t)
        resolve()
      }
      child.once('exit', finish)
      child.once('error', finish)

      try {
        if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
          child.stdin.end()
        }
      } catch (_err) {
        // stdin 已坏:直接走信号升级。
      }

      const alive = () => child.exitCode === null && child.signalCode === null
      timers.push(setTimeout(() => {
        if (!alive()) return
        try { child.kill('SIGTERM') } catch (_err) { /* 已退出 */ }
        timers.push(setTimeout(() => {
          if (!alive()) return
          try { child.kill('SIGKILL') } catch (_err) { /* 已退出 */ }
          // SIGKILL 之后仍收不到 exit(僵尸 / 平台差异)也不再无限等。
          timers.push(setTimeout(finish, 1000))
        }, killGraceMs))
      }, closeGraceMs))
    })
    return closePromise
  }

  return { send, onMessage, onError, onClose, close }
}

// ─────────────────────────────────────────────────────────────────────────────
// 子进程环境与命令解析
// ─────────────────────────────────────────────────────────────────────────────

/** POSIX 下 `inheritEnv: false` 时保留的变量(官方 SDK 的默认集,另加临时目录与语言)。 */
const DEFAULT_ENV_POSIX = ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE']
/** Windows 下同上。 */
const DEFAULT_ENV_WINDOWS = [
  'APPDATA', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'PATH', 'PATHEXT', 'PROCESSOR_ARCHITECTURE',
  'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERNAME', 'USERPROFILE', 'PROGRAMFILES', 'COMSPEC',
]
/** 网络相关:`npx` 拉包要走代理 / 自定义 CA 的环境里缺了它们就装不上服务端。 */
const DEFAULT_ENV_NETWORK = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS',
]

/**
 * `inheritEnv: false` 时子进程拿到的最小环境:足以找到解释器、拉包,但不带父进程里的
 * API key 之类的变量(第三方 MCP server 不该默认看到它们)。
 *
 * @returns {Record<string, string>}
 */
export function getDefaultEnvironment() {
  const names = [
    ...(process.platform === 'win32' ? DEFAULT_ENV_WINDOWS : DEFAULT_ENV_POSIX),
    ...DEFAULT_ENV_NETWORK,
  ]
  const out = {}
  for (const name of names) {
    const value = process.env[name]
    // 以 "()" 开头的是 bash 导出的函数体,传下去有 shellshock 类风险。
    if (typeof value === 'string' && !value.startsWith('()')) out[name] = value
  }
  return out
}

/**
 * 计算子进程环境。
 *
 * - `inheritEnv !== false`(默认):继承整个父进程环境,再叠加 `env`。与改动前不传 `env`
 *   时的行为一致,也是多数 IDE / CLI 宿主的做法。
 * - `inheritEnv === false`:只从 `getDefaultEnvironment()` 起步,再叠加 `env`(官方 SDK 的做法)。
 * - `env` 里值为 `null` / `undefined` 的键表示**删掉**该变量;其余值转成字符串。
 *
 * @param {{ env?: Record<string, unknown>, inheritEnv?: boolean }} opts
 * @returns {Record<string, string>}
 */
export function buildChildEnv({ env, inheritEnv } = {}) {
  const base = inheritEnv === false ? getDefaultEnvironment() : { ...process.env }
  if (env && typeof env === 'object') {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined || value === null) delete base[key]
      else base[key] = String(value)
    }
  }
  return base
}

/**
 * Windows 上 `npx` / `uvx` 等是 `.cmd` 包装脚本,Node 18.20+ 不允许不经 shell 直接 spawn
 * `.cmd`;这里照 cross-spawn 的做法改由 `cmd.exe /d /s /c "..."` 执行并自行转义参数。
 * 其他平台原样返回。
 *
 * @param {string} command
 * @param {string[]} args
 * @param {object} spawnOptions  会被就地补上 `windowsVerbatimArguments`
 * @param {string} [platform]
 * @returns {{ command: string, args: string[] }}
 */
export function resolveSpawnCommand(command, args, spawnOptions, platform = process.platform) {
  const list = Array.isArray(args) ? args.map(String) : []
  if (platform !== 'win32' || /\.(exe|com)$/i.test(command)) {
    return { command, args: list }
  }
  const line = [escapeWindowsCommand(command), ...list.map(escapeWindowsArgument)].join(' ')
  spawnOptions.windowsVerbatimArguments = true
  return {
    command: spawnOptions.env?.COMSPEC || spawnOptions.env?.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
  }
}

const WINDOWS_META = /([()\][%!^"`<>&|;, *?])/g

function escapeWindowsCommand(cmd) {
  return String(cmd).replace(WINDOWS_META, '^$1')
}

function escapeWindowsArgument(arg) {
  let out = String(arg)
  // MSVCRT 规则:引号前的反斜杠加倍再转义引号;结尾的反斜杠也要加倍(后面要包一层引号)。
  out = out.replace(/(\\*)"/g, '$1$1\\"')
  out = out.replace(/(\\*)$/, '$1$1')
  out = `"${out}"`
  return out.replace(WINDOWS_META, '^$1')
}

function positiveOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

// 自注册到内置 transport 注册表. 必须在模块加载时同步完成,以便
// `await import('./stdio.js')` 触发后 `resolveTransport('stdio')` 立即可用.
_setBuiltinTransport('stdio', stdioFactory)
