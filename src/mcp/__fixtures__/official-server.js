// 测试专用:用官方 `@modelcontextprotocol/sdk`(devDependency)写的 MCP 服务端。
//
// 互通测试拿它当"参照实现":自家 mock 只能证明客户端和自己的理解一致,
// 对上官方实现才能证明和规范一致(审计 MCP-1 ~ MCP-8 正是这样暴露的)。
//
// 作为脚本直接运行时走 stdio;测试里也可以 import `buildOfficialServer()` 挂到
// HTTP / SSE 传输上。

import { pathToFileURL } from 'node:url'

const SDK = '@modelcontextprotocol/sdk'

export async function loadOfficialSdk() {
  const [{ McpServer, ResourceTemplate }, { z }] = await Promise.all([
    import(`${SDK}/server/mcp.js`),
    import('zod'),
  ])
  return { McpServer, ResourceTemplate, z }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * @param {{ McpServer: any, ResourceTemplate: any, z: any }} sdk
 */
export function buildOfficialServer({ McpServer, ResourceTemplate, z }) {
  const server = new McpServer(
    { name: 'official-fixture', version: '1.0.0' },
    {
      capabilities: { logging: {}, completions: {} },
      instructions: 'Fixture server built with the official SDK.',
    },
  )

  server.registerTool('echo', {
    description: 'Echo text back',
    inputSchema: { text: z.string() },
  }, async ({ text }) => ({ content: [{ type: 'text', text }] }))

  // 服务端反向请求客户端:ping / roots / elicitation / sampling 全走一遍。
  server.registerTool('ask_client', {
    description: 'Round-trips server-to-client requests',
    inputSchema: {},
  }, async () => {
    const out = {}
    await server.server.ping()
    out.ping = 'ok'
    out.roots = (await server.server.listRoots()).roots
    out.elicitation = await server.server.elicitInput({
      message: 'Proceed?',
      requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
    })
    const sampled = await server.server.createMessage({
      messages: [{ role: 'user', content: { type: 'text', text: 'say hi' } }],
      maxTokens: 20,
    })
    out.sampling = { model: sampled.model, text: sampled.content?.text }
    return { content: [{ type: 'text', text: JSON.stringify(out) }] }
  })

  // 服务端发出 elicitation 后 150ms 主动放弃(AbortSignal)→ 官方 SDK 会发 notifications/cancelled。
  server.registerTool('abandon_elicitation', {
    description: 'Starts an elicitation then cancels it',
    inputSchema: {},
  }, async () => {
    try {
      await server.server.elicitInput(
        { message: 'never answered', requestedSchema: { type: 'object', properties: {} } },
        { signal: AbortSignal.timeout(150) },
      )
      return { content: [{ type: 'text', text: 'unexpectedly answered' }] }
    } catch {
      return { content: [{ type: 'text', text: 'abandoned' }] }
    }
  })

  server.registerTool('slow', {
    description: 'Reports progress while working',
    inputSchema: { steps: z.number().int(), delayMs: z.number().int() },
  }, async ({ steps, delayMs }, extra) => {
    const token = extra._meta?.progressToken
    for (let i = 1; i <= steps; i++) {
      await sleep(delayMs)
      if (token !== undefined) {
        await extra.sendNotification({
          method: 'notifications/progress',
          params: { progressToken: token, progress: i, total: steps, message: `step ${i}` },
        })
      }
    }
    return { content: [{ type: 'text', text: `done after ${steps} steps` }] }
  })

  server.registerTool('embedded', {
    description: 'Returns an embedded resource',
    inputSchema: {},
  }, async () => ({
    content: [
      { type: 'text', text: 'Here is the file:' },
      { type: 'resource', resource: { uri: 'file:///a/config.yaml', mimeType: 'text/yaml', text: 'port: 8080' } },
      { type: 'resource_link', uri: 'file:///a/other.md', name: 'other.md', mimeType: 'text/markdown', description: 'Another file' },
    ],
  }))

  server.registerTool('structured', {
    description: 'Structured output',
    inputSchema: {},
    outputSchema: { total: z.number(), names: z.array(z.string()) },
  }, async () => ({
    content: [{ type: 'text', text: '{"total":2,"names":["a","b"]}' }],
    structuredContent: { total: 2, names: ['a', 'b'] },
  }))

  server.registerTool('log_something', {
    description: 'Emits a log message',
    inputSchema: {},
  }, async () => {
    await server.sendLoggingMessage({ level: 'warning', logger: 'fixture', data: 'something happened' })
    return { content: [{ type: 'text', text: 'logged' }] }
  })

  server.registerTool('add_tool_later', {
    description: 'Registers another tool shortly after returning',
    inputSchema: {},
  }, async () => {
    setTimeout(() => {
      server.registerTool('late_tool', { description: 'late', inputSchema: {} }, async () => ({
        content: [{ type: 'text', text: 'late' }],
      }))
    }, 100)
    return { content: [{ type: 'text', text: 'scheduled' }] }
  })

  server.registerResource('readme', 'file:///readme.md', { mimeType: 'text/markdown', description: 'Readme' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: '# Readme' }] }))

  server.registerResource('note', new ResourceTemplate('note://{id}', {
    list: undefined,
    complete: { id: (value) => ['n-1', 'n-2', 'x-9'].filter((v) => v.startsWith(value)) },
  }), { mimeType: 'text/plain' }, async (uri, { id }) => ({
    contents: [{ uri: uri.href, mimeType: 'text/plain', text: `note ${id}` }],
  }))

  server.registerPrompt('greet', {
    description: 'Greets someone',
    argsSchema: { name: z.string() },
  }, ({ name }) => ({
    messages: [{ role: 'user', content: { type: 'text', text: `Please greet ${name}.` } }],
  }))

  return server
}

// 直接运行:stdio 服务端。
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const sdk = await loadOfficialSdk()
  const { StdioServerTransport } = await import(`${SDK}/server/stdio.js`)
  await buildOfficialServer(sdk).connect(new StdioServerTransport())
}
