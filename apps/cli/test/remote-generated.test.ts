import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Started = Schema.fromJsonString(Schema.Struct({ runId: Schema.String }))
const Shown = Schema.fromJsonString(Schema.Struct({ state: Schema.String }))

describe('a generated mutation with `wait`: who keeps the run alive decides the default', () => {
  it.live(
    'in-process it waits for the run; with --remote it returns at once with the run id and `notre runs watch <id>`',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(script, JSON.stringify([{ text: ['Done.'] }, { text: ['Done.'] }]))
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({
            plugins: { builtin: { backlog: { enabled: true } } },
            server: {
              tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }],
              // A real config that serves `backlog.start` also grants what that run kind starts: the runs-start gate
              // refuses a caller granted the start operation but not the operation the kind spends (`agent.run` here).
              expose: ['@default', 'backlog.start', 'agent.run'],
            },
          }),
        )
        const env = { NOTRECODE_SECRET_ME: 'me-token', NOTRECODE_SCRIPTED_MODEL: script }
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const create = (title: string) =>
          Effect.map(notre('backlog', 'create', '--title', title, '--json'), created => Schema.decodeUnknownSync(Created)(created.stdout).id)

        // In-process: the call waits, so the run it answers is already settled and no watch hint is printed.
        const local = yield* create('Started here')
        const here = yield* notre('backlog', 'start', local, '--model', 'scripted/default', '--json')
        assert.isTrue(here.success, here.output)
        const hereRun = Schema.decodeUnknownSync(Started)(here.stdout).runId
        assert.notInclude(here.stderr, 'notre runs watch')
        const settled = Schema.decodeUnknownSync(Shown)((yield* notre('runs', 'show', hereRun, '--json')).stdout)
        assert.notInclude(['pending', 'running'], settled.state)

        // --remote: `notre serve` owns the run; the command returns without waiting and says how to follow it.
        const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
        const url = yield* server.nextLine
        assert.match(url, /^http:\/\//u)
        const remote = yield* create('Started on the server')
        const there = yield* notre('backlog', 'start', remote, '--model', 'scripted/default', '--remote-url', url)
        assert.isTrue(there.success, there.output)
        const runId = /run (\S+) on thread/u.exec(there.stdout)?.[1] ?? ''
        assert.notStrictEqual(runId, '')
        assert.include(there.stderr, `the server keeps run ${runId} going: follow it with \`notre runs watch ${runId}\``)
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'remote-backlog-start',
          command: 'notre backlog start <item> --model scripted/default --remote-url <url>',
          text: there.output,
          replace: [
            [url, '<url>'],
            [remote, '<item>'],
            [runId, '<run>'],
            [/on thread (\S+)/u.exec(there.stdout)?.[1] ?? '<thread>', '<thread>'],
          ],
        })
        // `--no-wait` is not needed: an explicit `--wait` still waits on the server.
        const waited = yield* notre('backlog', 'start', yield* create('Waited on the server'), '--model', 'scripted/default', '--remote-url', url, '--wait')
        assert.isTrue(waited.success, waited.output)
        assert.notInclude(waited.stderr, 'notre runs watch')
        yield* server.stop
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // `notre serve` and several full CLI profiles boot in this process (SQLite, every capability, the backlog).
    60_000,
  )
})

/** A plugin whose table has a long, non-ASCII cell and a footer: the server answers the data, the client lays it out. */
const ledgerTitle = '家計簿: ' + 'とても長い題名、'.repeat(6) + 'and the last line of the ledger'

const ledgerFiles = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'ledger',
    name: 'Ledger',
    description: 'Keeps a ledger.',
    version: '1.0.0',
    entry: 'src/ledger.ts',
    capabilities: { operations: ['ledger.*'] },
  }),
  'src/ledger.ts': `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'

const Entry = Schema.Struct({ id: Schema.String, title: Schema.String })
const title = ${JSON.stringify(ledgerTitle)}
const entries = [{ id: 'ledger-1', title }]

const list = defineOperation({ id: 'ledger.list', kind: 'query', description: 'Every entry.', input: Schema.Struct({}), output: Schema.Struct({ entries: Schema.Array(Entry) }) })

const render = {
  _tag: 'Table' as const,
  rows: 'entries',
  columns: [
    { label: 'id', value: '{id}' },
    { label: 'title', value: '{title}' },
  ],
  after: ['{@count} in this ledger'],
}

export default definePlugin({
  id: 'ledger',
  version: '1.0.0',
  operations: [list],
  setup: Effect.succeed([
    contribute(list).impl({ name: 'ledger', run: () => Effect.succeed({ entries }) }),
    exposeTools({ name: 'ledger', entries: [{ _tag: 'Tool', operation: 'ledger.list', render }] }),
  ]),
})
`,
} as const

/** Terminal columns a line takes: the fixture's CJK characters are two columns each, everything else one. */
const columnsOf = (line: string) => [...line].reduce((sum, char) => sum + ((char.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1), 0)

describe('a generated table from a server is laid out here, where the terminal is', () => {
  it.live(
    'the remote table fits 80 columns with its footer, and --json is the operation the server answered',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const source = path.join(dirs.root, 'ledger-source')
        for (const [name, text] of Object.entries(ledgerFiles)) {
          yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true })
          yield* fs.writeFileString(path.join(source, name), text)
        }
        const env = { NOTRECODE_SECRET_ME: 'me-token' }
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const installed = yield* notre('plugins', 'install', source, '--grant', 'trusted')
        assert.isTrue(installed.success, installed.output)
        // The install wrote the plugin's enablement into the installation config; the server config joins it there.
        const configFile = path.join(dirs.home, 'config.json')
        const existing = (yield* fs.exists(configFile)) ? JSON.parse(yield* fs.readFileString(configFile)) : {}
        yield* fs.writeFileString(
          configFile,
          JSON.stringify({
            ...existing,
            server: {
              tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }],
              expose: ['@default', 'ledger.list'],
            },
          }),
        )

        const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
        const url = yield* server.nextLine
        assert.match(url, /^http:\/\//u)

        const remote = yield* notre('ledger', 'list', '--remote-url', url)
        assert.isTrue(remote.success, remote.output)
        const lines = remote.stdout.trimEnd().split('\n')
        for (const line of lines) assert.isAtMost(columnsOf(line), 80, `too wide: ${line}`)
        assert.include(remote.stdout, '…', 'the long title is cut where the terminal ends')
        assert.include(lines.at(-1) ?? '', '1 in this ledger')
        assert.strictEqual(remote.stderr, '')

        // The same call for a script: the server's encoded output, unchanged by the layout.
        const json = yield* notre('ledger', 'list', '--remote-url', url, '--json')
        assert.deepStrictEqual(JSON.parse(json.stdout), { entries: [{ id: 'ledger-1', title: ledgerTitle }] })
        yield* server.stop
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // `notre serve` plus three full CLI profiles in this process (SQLite, every capability, the plugin host).
    60_000,
  )
})
