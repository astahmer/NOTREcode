import * as NodeServices from '@effect/platform-node/NodeServices'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { assert, describe, it } from '@effect/vitest'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'
import { PageToolsLayout } from '@notrecode/webmcp/cli/page'
import { Effect, Path, type Scope } from 'effect'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const parse = <A>(text: string): A => JSON.parse(text)

describe('exposed tools and MCP servers on the CLI', () => {
  live(
    '`notre tools` lists the exposed tools, `notre tool` calls one with key=value pairs, and an unexposed operation is refused',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        // `notre tools` is a page of ids since `l-cmd-tools-fast`: the catalog with its schemas and resources is
        // `notre tools describe <id…>` and the MCP surface's own `tools.list`.
        // One page holds 40 ids (the default), so this read takes the whole catalog to name the tools it asserts.
        const listed = yield* run(['tools', '--json', '--limit', '5000'])
        assert.isTrue(listed.success, listed.output)
        const catalog = parse<{ tools: ReadonlyArray<{ id: string }>; total: number }>(listed.stdout)
        const operations = catalog.tools.map(tool => tool.id)
        assert.isAbove(catalog.total, 100, 'the listing counts every exposed tool')
        assert.includeMembers(operations, ['runs.list', 'threads.create', 'messages.send'])
        assert.notInclude(operations, 'runs.recover')

        const created = yield* run(['tool', 'threads.create', 'title=from the tool command', '--json'])
        assert.isTrue(created.success, created.output)
        assert.strictEqual(parse<{ title: string }>(created.stdout).title, 'from the tool command')
        const page = yield* run(['tool', 'threads.list', '{}'])
        assert.include(page.stdout, 'from the tool command')

        const typed = yield* run(['tool', 'threads.list', 'includeArchived:=true'])
        assert.isTrue(typed.success, typed.output)
        const refused = yield* run(['tool', 'runs.recover'])
        assert.strictEqual(refused.failure?.code, 'not_found')
        assert.include(refused.failure?.hint ?? '', 'notre tools')
        const malformed = yield* run(['tool', 'threads.list', 'includeArchived:=yes'])
        assert.strictEqual(malformed.failure?.code, 'invalid_value')
      }),
    // Each command boots a full runtime in-process (about 300 ms here), and this one reads the whole catalog in one page
    // (`--limit 5000`) to name tools on later pages: 10 s left no room for that on a loaded worker.
    20_000,
  )

  live(
    '`notre tools` discovers, describes and calls an exposed operation with the documented arguments',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args: [...args, '--json'] })
        const listed = yield* run(['tools', '--include', 'threads.list'])
        assert.isTrue(listed.success, listed.output)
        const search = yield* run(['tools', 'search', 'select:threads.list'])
        assert.isTrue(search.success, search.output)
        assert.deepStrictEqual(
          parse<{ tools: ReadonlyArray<{ operation: string }> }>(search.stdout).tools.map(tool => tool.operation),
          ['threads.list'],
        )
        const described = yield* run(['tools', 'describe', 'threads.list'])
        assert.isTrue(described.success, described.output)
        assert.isObject(parse<{ tools: ReadonlyArray<{ inputSchema: unknown }> }>(described.stdout).tools[0]?.inputSchema)
        const created = yield* run(['tool', 'threads.create', 'title=found through tools call'])
        assert.isTrue(created.success, created.output)
        const thread = parse<{ id: string }>(created.stdout).id
        const called = yield* run(['tools', 'call', 'threads.get', '--input', JSON.stringify({ thread })])
        assert.isTrue(called.success, called.output)
        assert.strictEqual(parse<{ title: string }>(called.stdout).title, 'found through tools call')
      }),
    10_000,
  )

  live(
    '`notre tools list` is the natural verb for `notre tools`, and `notre tools search` keeps its own subcommand',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const bare = yield* run(['tools', '--json'])
        assert.isTrue(bare.success, bare.output)
        // The word people reach for is `list`: one operation, two spellings, the same bytes out.
        const listed = yield* run(['tools', 'list', '--json'])
        assert.isTrue(listed.success, listed.output)
        assert.strictEqual(listed.stdout, bare.stdout)
        assert.isTrue((yield* run(['tools', 'list'])).success, 'the human mode lists them too')
        // `list` is a verb beside `search`/`describe`/`call`, not a replacement for them.
        const search = yield* run(['tools', 'search', 'select:threads.list', '--json'])
        assert.isTrue(search.success, search.output)
        assert.deepStrictEqual(
          parse<{ tools: ReadonlyArray<{ operation: string }> }>(search.stdout).tools.map(tool => tool.operation),
          ['threads.list'],
        )
        const help = yield* run(['tools', 'search', '--help'])
        assert.isTrue(help.success, help.output)
        assert.include(help.stdout, 'tools search')
      }),
    20_000,
  )

  live(
    '`notre mcp add` keeps its status inside the terminal width and stacks the whole target under it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        // A local server whose command is wider than the terminal: the block stacks the target instead of one tab-joined
        // row that spills across 80 columns with no header and a guess about which field is which.
        const command = '/opt/notre-fixtures/an-mcp-server-binary-that-is-not-installed'
        const flags = ['--transport', 'stdio', '--log-level', 'debug']
        const added = yield* run(['mcp', 'add', 'long', '--', command, ...flags])
        assert.isTrue(added.success, added.output)
        const lines = added.stdout.split('\n').filter(line => line.length > 0)
        assert.isTrue(
          lines.every(line => line.length <= 80),
          `every line fits 80 columns:\n${added.stdout}`,
        )
        // The value is kept whole: the field's first line and its continuations join back to the command that was
        // added, nothing truncated or elided.
        const field = (label: string) => {
          const rows: Array<string> = []
          let inside = false
          for (const line of added.stdout.split('\n')) {
            if (line.startsWith(`  ${label}`)) inside = true
            else if (!(inside && line.startsWith(' '.repeat(10)))) inside = false
            if (inside) rows.push(line.slice(10).trim())
          }
          return rows.join(' ').replace(/\s+/gu, ' ')
        }
        assert.strictEqual(field('target'), [command, ...flags].join(' '))
        assert.notInclude(added.stdout, '\t')
        assert.match(added.stdout, /^long  \S+  \d+ tools$/m)
      }),
    20_000,
  )

  live(
    '`notre mcp list` names the setup step when empty, answers `[]` in JSON, and an add keeps the JSON target verbatim',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const empty = yield* run(['mcp', 'list'])
        assert.isTrue(empty.success, empty.output)
        assert.include(empty.stdout, 'notre mcp add')
        const emptyJson = yield* run(['mcp', 'list', '--json'])
        assert.isTrue(emptyJson.success, emptyJson.output)
        assert.deepStrictEqual(parse<ReadonlyArray<unknown>>(emptyJson.stdout), [])
        const target = 'http://127.0.0.1:9/mcp'
        const added = yield* run(['mcp', 'add', 'offline', '--url', target, '--json'])
        assert.isTrue(added.success, added.output)
        // Machine output is the stored status: the target exactly as given, never the wrapped human block.
        assert.strictEqual(parse<{ target: string }>(added.stdout).target, target)
      }),
    20_000,
  )

  live(
    '`notre mcp add/list/refresh/remove` manage a server; one that cannot connect is listed as failed with a hint',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const missing = yield* run(['mcp', 'add', 'nothing'])
        assert.strictEqual(missing.failure?.code, 'missing_required')
        // Port 9 (discard) refuses connections on loopback, so the connection fails at once.
        const added = yield* run(['mcp', 'add', 'offline', '--url', 'http://127.0.0.1:9/mcp', '--header', 'authorization=secret:OFFLINE', '--json'])
        assert.isTrue(added.success, added.output)
        const status = parse<{ name: string; state: string; error: string; target: string }>(added.stdout)
        assert.strictEqual(status.state, 'failed')
        assert.include(status.error, 'mcp.servers.refresh')
        assert.strictEqual(status.target, 'http://127.0.0.1:9/mcp')
        const listed = yield* run(['mcp', 'list'])
        assert.match(listed.stdout, /^offline\s+http\s+failed\s+secret:OFFLINE is not set/mu)
        const duplicate = yield* run(['mcp', 'add', 'offline', '--url', 'http://127.0.0.1:9/mcp'])
        assert.include(duplicate.failure?.message ?? '', 'replace')
        const refreshed = yield* run(['mcp', 'refresh', 'offline'])
        assert.isTrue(refreshed.success, refreshed.output)
        const unconfirmed = yield* run(['mcp', 'remove', 'offline'])
        assert.include(unconfirmed.failure?.hint ?? '', '--yes')
        const removed = yield* run(['mcp', 'remove', 'offline', '--yes'])
        assert.include(removed.stdout, 'removed offline')
        assert.include((yield* run(['mcp', 'list'])).stdout, 'no MCP servers')
      }),
    10_000,
  )

  live(
    '`notre mcp login` names the next step when a server has no provider to sign in to, and `notre mcp logout` says nothing was stored',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        assert.isTrue((yield* run(['mcp', 'add', 'offline', '--url', 'http://127.0.0.1:9/mcp'])).success)
        assert.isTrue((yield* run(['mcp', 'add', 'local', '--', 'node', '-e', ''])).success)
        const unreachable = yield* run(['mcp', 'login', 'offline'])
        assert.include(unreachable.failure?.message ?? '', 'names no OAuth authorization server')
        assert.include(unreachable.failure?.hint ?? '', 'notre mcp login offline --client-id')
        const local = yield* run(['mcp', 'login', 'local'])
        assert.include(local.failure?.message ?? '', 'runs a local command, which has no sign-in')
        assert.include(local.failure?.hint ?? '', '--env NAME=secret:ALIAS')
        const unconfirmed = yield* run(['mcp', 'logout', 'offline'])
        assert.include(unconfirmed.failure?.hint ?? '', '--yes')
        const out = yield* run(['mcp', 'logout', 'offline', '--yes'])
        assert.strictEqual(out.stdout, 'no sign-in stored for offline; sign in: notre mcp login offline\n')
        const printed = (result: typeof local) => `error: ${result.failure?.message ?? ''}\nhint: ${result.failure?.hint ?? ''}`
        const text = [
          '$ notre mcp login offline',
          printed(unreachable),
          '$ notre mcp login local',
          printed(local),
          '$ notre mcp logout offline --yes',
          out.output.trimEnd(),
        ].join('\n')
        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
          name: 'mcp-login',
          command: 'notre mcp add offline --url http://127.0.0.1:9/mcp',
          text,
          replace: [],
        })
      }),
    20_000,
  )

  live(
    '`notre mcp refresh` says what it refreshed, and names the add command when nothing is configured',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        // A refresh with nothing to refresh said nothing at all: a successful command printed no line, so a person
        // could not tell it ran.
        const empty = yield* run(['mcp', 'refresh'])
        assert.isTrue(empty.success, empty.output)
        assert.strictEqual(empty.stdout, 'no MCP servers; next: notre mcp add <name> -- <command>\n')
        const added = yield* run(['mcp', 'add', 'offline', '--url', 'http://127.0.0.1:9/mcp'])
        assert.isTrue(added.success, added.output)
        const refreshed = yield* run(['mcp', 'refresh'])
        assert.isTrue(refreshed.success, refreshed.output)
        const lines = refreshed.stdout.split('\n').filter(line => line.length > 0)
        assert.strictEqual(lines[0], '✓ refreshed 1 server')
        assert.deepStrictEqual(lines.slice(1, 2), ['offline: failed'])
        assert.isTrue(
          lines.every(line => presentation.cellWidth(line) <= 80),
          `every line fits 80 columns:\n${refreshed.stdout}`,
        )
        // The machine output is the statuses the operation answered, unchanged by any of the human framing.
        const json = yield* run(['mcp', 'refresh', '--json'])
        assert.isTrue(json.success, json.output)
        assert.deepStrictEqual(
          parse<ReadonlyArray<{ name: string; state: string }>>(json.stdout).map(status => [status.name, status.state]),
          [['offline', 'failed']],
        )
      }),
    20_000,
  )

  live(
    '`notre mcp servers config` prints a fitted table, and `--json` is byte for byte the stored report',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const target = 'http://127.0.0.1:9/mcp'
        assert.isTrue((yield* run(['mcp', 'add', 'offline', '--url', target])).success)
        // It printed the report as pretty JSON on a terminal, so finding one field meant reading a document.
        const config = yield* run(['mcp', 'servers', 'config'])
        assert.isTrue(config.success, config.output)
        const lines = config.stdout.split('\n').filter(line => line.length > 0)
        assert.match(lines[0] ?? '', /^SERVER\s+TRANSPORT\s+TARGET\s+STATE$/)
        assert.match(lines[1] ?? '', new RegExp(`^offline\\s+http\\s+${target}\\s+configured$`, 'u'))
        assert.isTrue(
          lines.every(line => presentation.cellWidth(line) <= 80),
          `every line fits 80 columns:\n${config.stdout}`,
        )
        // The report itself is what scripts read: the same bytes as before the table replaced it.
        const json = yield* run(['mcp', 'servers', 'config', '--json'])
        assert.isTrue(json.success, json.output)
        assert.strictEqual(
          json.stdout,
          `${JSON.stringify([{ server: { name: 'offline', transport: { _tag: 'Http', url: target } }, redacted: [] }], null, 2)}\n`,
        )
      }),
    20_000,
  )

  live(
    '`notre mcp list` prints a table with the failure reason, and `--json` keeps the whole reason',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const target = 'http://127.0.0.1:9/mcp'
        assert.isTrue((yield* run(['mcp', 'add', 'offline', '--url', target])).success)
        // One tab-joined row with no header: the reason, which is the longest cell, ran off the terminal.
        const listed = yield* run(['mcp', 'list'])
        assert.isTrue(listed.success, listed.output)
        assert.notInclude(listed.stdout, '\t')
        const lines = listed.stdout.split('\n').filter(line => line.length > 0)
        assert.match(lines[0] ?? '', /^SERVER\s+TRANSPORT\s+STATE\s+ERROR$/)
        assert.match(lines[1] ?? '', /^offline\s+http\s+failed\s+MCP HTTP request failed/u)
        assert.isTrue(
          lines.every(line => presentation.cellWidth(line) <= 80),
          `every line fits 80 columns:\n${listed.stdout}`,
        )
        // Prose gives way in the table alone: the machine output still carries every character of the reason.
        const json = yield* run(['mcp', 'list', '--json'])
        const [status] = parse<ReadonlyArray<{ target: string; error: string }>>(json.stdout)
        assert.strictEqual(status?.target, target)
        assert.include(status?.error ?? '', 'check the command, URL and secrets')
      }),
    20_000,
  )
})

describe('page tools on the CLI', () => {
  it('wraps each tool inside the terminal width instead of one unbounded tab row', () => {
    const tool = (name: string, readOnly: boolean, description: string) => ({ name, readOnly, consequential: !readOnly, description })
    const result = {
      page: { id: 'p1', title: 'NOTREcode', url: 'http://127.0.0.1:7340/' },
      tools: [
        tool(
          'page.state',
          true,
          'The web UI as the user sees it now: connection, the panels of the layout (groups, tabs, the focused one), the thread the chrome acts on, and which overlays are open.',
        ),
        tool('page.layout.open', false, 'Opens a panel of a registered kind in the focused group.'),
      ],
    }
    const lines = PageToolsLayout.lines(result, 80)
    assert.strictEqual(lines[0], 'http://127.0.0.1:7340/')
    assert.strictEqual(lines[1], '2 tools: 1 read, 1 write')
    assert.isTrue(
      lines.every(line => presentation.cellWidth(line) <= 80),
      `every line fits 80 columns:\n${lines.join('\n')}`,
    )
    // The name is whole and its own line starts with the access, so a reader scans names first and prose second.
    assert.match(lines[2] ?? '', /^\s+page\.state\s+read — The web UI as the user sees it now: /u)
    assert.include(lines.join('\n'), 'page.layout.open')
  })
})
