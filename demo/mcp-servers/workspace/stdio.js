/**
 * stdio 传输：stdin/stdout 上按行分隔的 JSON-RPC。stdout 只写协议帧，诊断日志走 stderr。
 */
import readline from 'node:readline'
import { createStore } from './data.js'
import { createWorkspaceProtocol } from './protocol.js'
import { ErrorCode } from './jsonrpc.js'

/**
 * @param {object} [options]
 * @param {NodeJS.ReadableStream} [options.input=process.stdin]
 * @param {NodeJS.WritableStream} [options.output=process.stdout]
 * @param {(line: string) => void} [options.log]
 * @param {number} [options.timeScale=1]
 * @returns {{ session, closed: Promise<void>, close(): void }}
 */
export function serveStdio({ input = process.stdin, output = process.stdout, log, timeScale = 1 } = {}) {
  const session = createWorkspaceProtocol({ store: createStore(), kind: 'stdio', log, timeScale })
  const write = message => output.write(`${JSON.stringify(message)}\n`)
  session.attach({ send: write })

  const rl = readline.createInterface({ input, crlfDelay: Infinity })
  rl.on('line', line => {
    const raw = line.trim()
    if (!raw) return
    let message
    try {
      message = JSON.parse(raw)
    } catch {
      write({ jsonrpc: '2.0', error: { code: ErrorCode.ParseError, message: 'JSON 解析失败' } })
      return
    }
    // 2025-03-26 的批量消息：逐条处理
    for (const m of Array.isArray(message) ? message : [message]) session.handle(m)
  })

  const closed = new Promise(resolve => {
    rl.once('close', () => {
      session.close('标准输入已关闭')
      resolve()
    })
  })
  return { session, closed, close: () => rl.close() }
}
