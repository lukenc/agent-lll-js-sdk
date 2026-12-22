import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { parseMcpConfig, extractCodeBlocks, tryParseLoose } from './config.js'
import { MCPConfigError } from './errors.js'

const env = { HOME: '/home/u', GITHUB_TOKEN: 'ghp_real', API_KEY: 'k-1' }

describe('parseMcpConfig: input shapes', () => {
  test('Claude Desktop / Claude Code mcpServers', () => {
    const { servers } = parseMcpConfig({
      mcpServers: {
        github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN}' } },
        linear: { type: 'http', url: 'https://mcp.linear.app/mcp' },
        legacy: { type: 'sse', url: 'https://example.com/sse', headers: { Authorization: 'Bearer ${API_KEY}' } },
        remote: { url: 'https://example.com/mcp' },
      },
    }, { env })
    const by = Object.fromEntries(servers.map((s) => [s.name, s.options]))
    assert.deepEqual(by.github, {
      name: 'github', transport: 'stdio', command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_real' },
    })
    assert.equal(by.linear.transport, 'http')
    assert.equal(by.legacy.transport, 'sse')
    assert.equal(by.legacy.headers.Authorization, 'Bearer k-1')
    assert.equal(by.remote.transport, 'auto', 'url without type → auto (Streamable HTTP, then SSE)')
  })

  test('VS Code mcp.json with inputs', () => {
    const { servers } = parseMcpConfig({
      inputs: [{ type: 'promptString', id: 'gh', description: 'GitHub token', password: true }],
      servers: { github: { type: 'stdio', command: 'docker', args: ['run', '-i', '-e', 'TOKEN', 'img'], env: { TOKEN: '${input:gh}' } } },
    }, { env, inputs: { gh: 'from-input' } })
    assert.equal(servers[0].options.env.TOKEN, 'from-input')
  })

  test('VS Code settings.json nesting + resolveInput callback', () => {
    const seen = []
    const { servers } = parseMcpConfig({
      mcp: {
        inputs: [{ id: 'k', description: 'Key' }],
        servers: { s: { command: 'node', args: ['${workspaceFolder}/server.js'], env: { K: '${input:k}' } } },
      },
    }, { env, workspaceFolder: '/repo', resolveInput: (i) => { seen.push(i); return 'resolved' } })
    assert.deepEqual(servers[0].options.args, ['/repo/server.js'])
    assert.equal(servers[0].options.env.K, 'resolved')
    assert.equal(seen[0].description, 'Key')
  })

  test('opencode style: command array, environment, type local / remote', () => {
    const { servers } = parseMcpConfig({
      mcpServers: {
        a: { type: 'local', command: ['bun', 'x', 'my-server'], environment: { X: '1' } },
        b: { type: 'remote', url: 'https://x.dev/mcp' },
      },
    }, { env })
    assert.equal(servers[0].options.command, 'bun')
    assert.deepEqual(servers[0].options.args, ['x', 'my-server'])
    assert.deepEqual(servers[0].options.env, { X: '1' })
    assert.equal(servers[1].options.transport, 'auto')
  })

  test('Gemini CLI httpUrl, includeTools / excludeTools, trust, timeout', () => {
    const { servers } = parseMcpConfig({
      mcpServers: {
        g: { httpUrl: 'https://g.dev/mcp', includeTools: ['a', 'b'], excludeTools: ['b'], trust: true, timeout: 5000 },
      },
    }, { env })
    assert.equal(servers[0].options.transport, 'http')
    assert.equal(servers[0].options.requestTimeoutMs, 5000)
    assert.deepEqual(servers[0].toolFilter, { include: ['a', 'b'], exclude: ['b'] })
    assert.equal(servers[0].approval.trust, true)
  })

  test('Cline style: disabled, autoApprove / alwaysAllow, disabledTools', () => {
    const { servers } = parseMcpConfig({
      mcpServers: {
        off: { command: 'x', disabled: true },
        on: { command: 'y', autoApprove: ['read'], alwaysAllow: ['list'], disabledTools: ['nuke'] },
      },
    }, { env })
    assert.equal(servers[0].disabled, true)
    assert.deepEqual(servers[1].approval.autoApprove, ['read', 'list'])
    assert.deepEqual(servers[1].toolFilter.exclude, ['nuke'])
  })

  test('Windsurf serverUrl and single bare entry with options.name', () => {
    assert.equal(parseMcpConfig({ mcpServers: { w: { serverUrl: 'https://w.dev/mcp' } } }).servers[0].options.url, 'https://w.dev/mcp')
    const single = parseMcpConfig({ command: 'node', args: ['s.js'] }, { name: 'mine' })
    assert.equal(single.servers[0].name, 'mine')
  })
})

describe('parseMcpConfig: text input', () => {
  test('JSONC with comments and trailing commas', () => {
    const text = `{
      // comment
      "mcpServers": {
        "fs": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp",], }, /* block */
      },
    }`
    assert.equal(parseMcpConfig(text).servers[0].options.command, 'npx')
  })

  test('README fragment without outer braces', () => {
    const text = `"github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"]
    }`
    assert.equal(parseMcpConfig(text).servers[0].name, 'github')
  })

  test('whole README markdown: picks the config code blocks, ignores the rest', () => {
    const md = [
      '# GitHub MCP Server',
      '',
      'Install with:',
      '```bash',
      'npm i -g something',
      '```',
      '',
      'Add to your `claude_desktop_config.json`:',
      '',
      '```json',
      '{',
      '  "mcpServers": {',
      '    "github": {',
      '      "command": "npx",',
      '      "args": ["-y", "@modelcontextprotocol/server-github"],',
      '      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<YOUR_TOKEN>" }',
      '    }',
      '  }',
      '}',
      '```',
      '',
      'For VS Code:',
      '~~~jsonc',
      '{ "servers": { "remote-gh": { "type": "http", "url": "https://api.githubcopilot.com/mcp/" } } }',
      '~~~',
    ].join('\n')
    const { servers, warnings } = parseMcpConfig(md, { env })
    assert.deepEqual(servers.map((s) => s.name), ['github', 'remote-gh'])
    assert.ok(warnings.some((w) => w.includes('GITHUB_PERSONAL_ACCESS_TOKEN') && w.includes('placeholder')))
  })

  test('nothing usable → MCPConfigError', () => {
    assert.throws(() => parseMcpConfig('# just a readme\n```bash\nls\n```'), (e) => e instanceof MCPConfigError && e.reason === 'not_found')
  })
})

describe('parseMcpConfig: variables', () => {
  test('${VAR:-default}, ${env:VAR}, ${userHome}', () => {
    const { servers } = parseMcpConfig({
      mcpServers: { s: { command: 'x', args: ['${MISSING:-fallback}', '${env:API_KEY}', '${userHome}/d'] } },
    }, { env })
    assert.deepEqual(servers[0].options.args, ['fallback', 'k-1', '/home/u/d'])
  })

  test('missing variable → error that names the variable but never a value', () => {
    let err
    try {
      parseMcpConfig({ mcpServers: { s: { command: 'x', env: { A: '${NOPE}', B: '${API_KEY}' } } } }, { env })
    } catch (e) { err = e }
    assert.ok(err instanceof MCPConfigError)
    assert.deepEqual(err.variables, ['NOPE'])
    assert.equal(err.serverName, 's')
    assert.ok(!err.message.includes('k-1'), 'existing values must not leak into the message')
  })

  test('onMissingVariable: "empty" degrades to a warning', () => {
    const { servers, warnings } = parseMcpConfig({ mcpServers: { s: { command: 'x', args: ['${NOPE}'] } } }, { env, onMissingVariable: 'empty' })
    assert.deepEqual(servers[0].options.args, [''])
    assert.ok(warnings[0].includes('NOPE'))
  })

  test('disabled servers do not fail on missing variables', () => {
    const { servers } = parseMcpConfig({ mcpServers: { s: { command: 'x', args: ['${NOPE}'], disabled: true } } }, { env })
    assert.equal(servers[0].disabled, true)
  })

  test('env null removes an inherited variable', () => {
    const { servers } = parseMcpConfig({ mcpServers: { s: { command: 'x', env: { HTTP_PROXY: null } } } }, { env })
    assert.equal(servers[0].options.env.HTTP_PROXY, null)
  })
})

test('helpers: extractCodeBlocks / tryParseLoose', () => {
  assert.deepEqual(extractCodeBlocks('a\n```json\n{"x":1}\n```\nb'), ['{"x":1}'])
  assert.deepEqual(tryParseLoose('"a": 1,'), { a: 1 })
  assert.equal(tryParseLoose('not json'), undefined)
})
