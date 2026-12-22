#!/usr/bin/env node
/**
 * 团队知识库 MCP Server —— 覆盖 MCP 2025-11-25 全部协议特性的演示服务（零依赖）。
 *
 * 工具（检索/阅读/新建/删除笔记、导出报表、任务、采样、征询、roots、ping、列表变更）、
 * 资源（含订阅与模板）、提示词、参数补全、日志；传输支持 stdio、Streamable HTTP（含续传与
 * 轮询）、旧版 HTTP+SSE，以及可选的 OAuth 鉴权。
 *
 * 启动：
 *   node demo/mcp-servers/workspace-server.js                  # stdio（默认）
 *   node demo/mcp-servers/workspace-server.js --http           # http://127.0.0.1:3921/mcp
 *   node demo/mcp-servers/workspace-server.js --http --auth    # 带 OAuth
 *
 * 进程内使用（测试 / 示例 / demo）：
 *   import { startWorkspaceServer } from './demo/mcp-servers/workspace-server.js'
 *   const server = await startWorkspaceServer({ port: 0 })
 *   // server.url → http://127.0.0.1:<port>/mcp；用完 await server.close()
 */
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { startWorkspaceServer } from './workspace/http.js'
import { serveStdio } from './workspace/stdio.js'

export { startWorkspaceServer } from './workspace/http.js'
export { createWorkspaceProtocol } from './workspace/protocol.js'
export { serveStdio } from './workspace/stdio.js'

const USAGE = `用法：
  node demo/mcp-servers/workspace-server.js [选项]

不带 --http 时走 stdio 传输。

HTTP 选项：
  --http                      以 HTTP 模式启动（Streamable HTTP：/mcp；旧版 SSE：/sse + /messages）
  --port <端口>               监听端口，默认 3921（0 表示随机）
  --host <地址>               监听地址，默认 127.0.0.1
  --public-url <URL>          对外地址（反向代理或隧道之后），默认 http://<host>:<port>
  --sse-polling               POST 的 SSE 流发完首个事件即断开，让客户端用 Last-Event-ID 轮询
  --auth                      开启 OAuth 鉴权
  --token-ttl <秒>            访问令牌有效期
  --m2m-client <id:secret>    预置机器客户端（client_credentials），可重复；可写成 id:secret:scope1,scope2
  --allow-insecure-cimd       允许 http://localhost 形式的 Client ID Metadata Document
其他：
  --time-scale <倍率>         长任务耗时倍率（演示 / 测试用），默认 1
  -h, --help                  显示本帮助
`

function parseArgs(argv) {
  const opts = { http: false, port: 3921, host: '127.0.0.1', m2mClients: [] }
  const args = [...argv]
  const take = flag => {
    const v = args.shift()
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} 需要一个值`)
    return v
  }
  while (args.length) {
    let arg = args.shift()
    const eq = arg.indexOf('=')
    if (arg.startsWith('--') && eq > 0) {
      args.unshift(arg.slice(eq + 1))
      arg = arg.slice(0, eq)
    }
    switch (arg) {
      case '--http': opts.http = true; break
      case '--port': {
        const n = Number(take(arg))
        if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error('--port 必须是 0–65535 的整数')
        opts.port = n
        break
      }
      case '--host': opts.host = take(arg); break
      case '--public-url': opts.publicUrl = take(arg); break
      case '--auth': opts.auth = true; break
      case '--token-ttl': {
        const n = Number(take(arg))
        if (!(n > 0)) throw new Error('--token-ttl 必须是正数（秒）')
        opts.tokenTtlSec = n
        break
      }
      case '--m2m-client': {
        // id:secret[:scope1,scope2] —— 只按前两个冒号切分，scope 本身（notes:read）含冒号
        const value = take(arg)
        const a = value.indexOf(':')
        const b = a === -1 ? -1 : value.indexOf(':', a + 1)
        const clientId = a === -1 ? value : value.slice(0, a)
        const clientSecret = a === -1 ? '' : value.slice(a + 1, b === -1 ? undefined : b)
        const scopes = b === -1 ? '' : value.slice(b + 1)
        if (!clientId || !clientSecret) throw new Error('--m2m-client 的格式是 id:secret[:scope1,scope2]（secret 不能含冒号）')
        opts.m2mClients.push({ clientId, clientSecret, ...(scopes && { scopes: scopes.split(',').filter(Boolean) }) })
        break
      }
      case '--allow-insecure-cimd': opts.allowInsecureCimd = true; break
      case '--sse-polling': opts.ssePolling = true; break
      case '--time-scale': {
        const n = Number(take(arg))
        if (!(n > 0)) throw new Error('--time-scale 必须是正数')
        opts.timeScale = n
        break
      }
      case '-h':
      case '--help': opts.help = true; break
      default: throw new Error(`不认识的参数：${arg}`)
    }
  }
  return opts
}

const stderrLog = line => process.stderr.write(`${line}\n`)

async function main(argv) {
  let opts
  try {
    opts = parseArgs(argv)
  } catch (err) {
    process.stderr.write(`[workspace-mcp] ${err.message}\n\n${USAGE}`)
    process.exitCode = 2
    return
  }
  if (opts.help) {
    process.stderr.write(USAGE)
    return
  }

  if (!opts.http) {
    if (opts.auth) stderrLog('[workspace-mcp] stdio 模式不支持 --auth，已忽略')
    const { closed, close } = serveStdio({ log: stderrLog, timeScale: opts.timeScale })
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, close)
    await closed
    // 正常情况下事件循环会自然清空；兜底防止残留句柄拖住进程
    setTimeout(() => process.exit(0), 2000).unref()
    return
  }

  const server = await startWorkspaceServer({
    port: opts.port,
    host: opts.host,
    publicUrl: opts.publicUrl,
    auth: !!opts.auth,
    tokenTtlSec: opts.tokenTtlSec,
    m2mClients: opts.m2mClients,
    allowInsecureCimd: !!opts.allowInsecureCimd,
    ssePolling: !!opts.ssePolling,
    timeScale: opts.timeScale,
    log: stderrLog,
  })
  stderrLog(`[workspace-mcp] listening on ${server.url} (auth: ${opts.auth ? 'on' : 'off'})`)

  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    setTimeout(() => process.exit(0), 3000).unref()
    await server.close()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMainModule()) {
  main(process.argv.slice(2)).catch(err => {
    process.stderr.write(`[workspace-mcp] 启动失败：${err?.message ?? err}\n`)
    process.exit(1)
  })
}
