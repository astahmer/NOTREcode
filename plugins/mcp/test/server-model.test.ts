import { assert, describe, it } from '@effect/vitest'
import type { ServerStatus } from '../src/contracts/servers.ts'
import { ServerModel } from '../src/ui/server-model.ts'

/**
 * What the MCP servers popover and Settings section decide without a kernel (owner round 35, item 7;
 * `plugins/mcp/README.md`): the failed-first order, the one status line, the command line
 * parsed to argv without a shell (ported from dshfiles' `command-line.ts`), and the form that becomes `mcp.servers.add`'s
 * `ServerConfig` with credentials only ever as `secret:` references.
 */

const status = (name: string, over: Partial<ServerStatus> = {}): ServerStatus => ({
  name,
  source: 'configured',
  transport: 'stdio',
  target: 'npx -y server',
  state: 'connected',
  error: null,
  problem: null,
  operations: [`mcp.${name}.read`, `mcp.${name}.write`],
  serverInfo: null,
  enabled: true,
  ...over,
})

describe('the MCP servers list', () => {
  it('puts what needs a person first: failed, then disconnected, then connected, each by name, and what was switched off last', () => {
    const sorted = ServerModel.sorted([
      status('off', { state: 'disconnected', enabled: false, operations: [] }),
      status('zeta'),
      status('alpha'),
      status('docs', { state: 'disconnected', operations: [] }),
      status('github', { state: 'failed', error: 'connect ECONNREFUSED\nat socket', operations: [] }),
    ])
    assert.deepStrictEqual(
      sorted.map(row => row.name),
      ['github', 'docs', 'alpha', 'zeta', 'off'],
    )
  })

  it('says one line per server: the tools a connected one gives, the plugin’s plain words for a failure, never the raw error', () => {
    assert.strictEqual(ServerModel.statusLine(status('fs')), 'Connected · 2 tools')
    assert.strictEqual(ServerModel.statusLine(status('one', { operations: ['mcp.one.x'] })), 'Connected · 1 tool')
    assert.strictEqual(
      ServerModel.statusLine(
        status('gh', {
          state: 'failed',
          error: 'connect ECONNREFUSED\nat socket',
          problem: { summary: 'Can’t reach the server', fix: 'retry', detail: 'x' },
        }),
      ),
      'Can’t reach the server',
    )
    assert.strictEqual(ServerModel.statusLine(status('gh', { state: 'failed', error: 'connect ECONNREFUSED' })), 'Couldn’t connect')
    assert.strictEqual(ServerModel.statusLine(status('gh', { state: 'disconnected' })), 'Disconnected')
    assert.strictEqual(ServerModel.statusLine(status('gh', { state: 'disconnected', enabled: false, operations: [] })), 'Off')
    assert.strictEqual(ServerModel.summary([status('a'), status('b', { state: 'failed', operations: [] })]), '1 of 2 connected · 2 tools')
    assert.deepStrictEqual(ServerModel.toolNames(status('fs')), ['read', 'write'])
  })

  it('filters by name or target, case-insensitively', () => {
    const rows = [status('github', { target: 'https://api.githubcopilot.com/mcp' }), status('fs', { target: 'npx files' })]
    assert.deepStrictEqual(
      ServerModel.matching(rows, 'GIT').map(row => row.name),
      ['github'],
    )
    assert.deepStrictEqual(
      ServerModel.matching(rows, 'files').map(row => row.name),
      ['fs'],
    )
    assert.lengthOf(ServerModel.matching(rows, '  '), 2)
  })
})

describe('the command line', () => {
  it('splits words and quotes without a shell, and refuses what it cannot split', () => {
    assert.deepStrictEqual(ServerModel.parseCommandLine(`npx -y "@scope/server files" '/a b'`), {
      _tag: 'Parsed',
      argv: ['npx', '-y', '@scope/server files', '/a b'],
    })
    assert.deepStrictEqual(ServerModel.parseCommandLine('npx "open'), { _tag: 'Refused', message: 'The command has an unfinished quote.' })
    assert.deepStrictEqual(ServerModel.parseCommandLine('   '), { _tag: 'Refused', message: 'Enter a command.' })
    assert.strictEqual(ServerModel.formatCommandLine(['npx', '-y', '@scope/server files']), 'npx -y "@scope/server files"')
  })
})

describe('the server form', () => {
  it('turns a command form into a stdio ServerConfig whose environment holds references only', () => {
    const form = {
      ...ServerModel.blankForm(),
      name: 'files',
      transport: 'stdio' as const,
      commandLine: 'npx -y @modelcontextprotocol/server-filesystem /work',
      rows: [{ name: 'GITHUB_TOKEN', reference: 'secret:GITHUB' }],
    }
    assert.deepStrictEqual(ServerModel.configOf(form), {
      _tag: 'Valid',
      config: {
        name: 'files',
        transport: { _tag: 'Stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/work'], env: { GITHUB_TOKEN: 'secret:GITHUB' } },
      },
    })
  })

  it('turns a URL form into an http ServerConfig with header references', () => {
    const form = {
      ...ServerModel.blankForm(),
      name: 'linear',
      url: 'https://mcp.linear.app/mcp',
      rows: [{ name: 'Authorization', reference: 'secret:LINEAR' }],
    }
    assert.deepStrictEqual(ServerModel.configOf(form), {
      _tag: 'Valid',
      config: { name: 'linear', transport: { _tag: 'Http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'secret:LINEAR' } } },
    })
  })

  it('names every field a person must fix: the name, a raw credential, an inline token, a plain-http remote URL', () => {
    const issues = (form: ReturnType<typeof ServerModel.blankForm>) => {
      const result = ServerModel.configOf(form)
      return result._tag === 'Invalid' ? result.issues.map(issue => issue.field) : []
    }
    assert.deepStrictEqual(issues({ ...ServerModel.blankForm(), name: 'Bad Name', url: 'https://x.test/mcp' }), ['name'])
    assert.deepStrictEqual(
      issues({ ...ServerModel.blankForm(), name: 'x', url: 'https://x.test/mcp', rows: [{ name: 'Authorization', reference: 'Bearer abc' }] }),
      ['rows'],
    )
    assert.deepStrictEqual(
      issues({ ...ServerModel.blankForm(), name: 'x', transport: 'stdio', commandLine: 'npx server --api-key sk-abcdefghijklmnopqrstuvwxyz' }),
      ['commandLine'],
    )
    assert.deepStrictEqual(issues({ ...ServerModel.blankForm(), name: 'x', url: 'http://example.com/mcp' }), ['url'])
    assert.deepStrictEqual(issues({ ...ServerModel.blankForm(), name: 'x', url: 'http://127.0.0.1:3845/mcp' }), [])
  })

  it('edits a stored server without writing back a placeholder for a value it stored as plain text, and keeps what the form does not show', () => {
    const form = ServerModel.formOf({
      server: {
        name: 'gh',
        transport: { _tag: 'Http', url: 'https://api.githubcopilot.com/mcp', headers: { Authorization: 'secret:AUTHORIZATION', 'X-Org': 'secret:ORG' } },
        tools: ['create_issue'],
      },
      redacted: ['Authorization'],
    })
    assert.strictEqual(form.mode, 'edit')
    assert.deepStrictEqual(form.rows, [
      { name: 'Authorization', reference: '' },
      { name: 'X-Org', reference: 'secret:ORG' },
    ])
    assert.deepStrictEqual(form.plain, ['Authorization'])
    const refused = ServerModel.configOf(form)
    assert.strictEqual(refused._tag, 'Invalid')
    const fixed = ServerModel.configOf({ ...form, rows: [{ name: 'Authorization', reference: 'secret:GH' }, ...form.rows.slice(1)] })
    assert.deepStrictEqual(fixed, {
      _tag: 'Valid',
      config: {
        name: 'gh',
        transport: { _tag: 'Http', url: 'https://api.githubcopilot.com/mcp', headers: { Authorization: 'secret:GH', 'X-Org': 'secret:ORG' } },
        tools: ['create_issue'],
      },
    })
  })
})
