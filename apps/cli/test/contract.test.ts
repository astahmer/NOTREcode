import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { pluginsForget, pluginsHistory, pluginsRevert } from '@notrecode/plugin-host'
import { definePlugin } from '@notrecode/kernel/plugin'
import { CommandSpec } from 'effect/cli'
import { Effect, FileSystem, Option, Path, Schema, type Scope } from 'effect'
import { cliTree } from '../src/cli.ts'
import { commandGroups, commandTable, visibleCommands } from '../src/command-table.ts'
import { replacedOperations } from '../src/replaced-operations.ts'
import { contractsPlugin } from '../src/contracts.ts'
import { runCliIn, runMainIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The registry the CLI lists, plus the plugin-host contracts (`plugins.*`), which `notre ops` deliberately does not import. */
const registeredIds = Effect.scoped(
  Effect.gen(function* () {
    const pluginHost = definePlugin({
      id: 'plugin-host-contracts',
      version: '0',
      operations: [pluginsHistory, pluginsRevert, pluginsForget],
      setup: Effect.succeed([]),
    })
    const kernel = yield* makeKernel([yield* contractsPlugin, pluginHost])

    return new Set((yield* kernel.operations).map(operation => operation.id))
  }),
)

/** Every command path in the parsed tree (`threads list`, …), groups included, root excluded. */
const treePaths = (): ReadonlyArray<{ readonly path: string; readonly leaf: boolean }> => {
  const tree = cliTree.handWritten()
  const walk = (path: ReadonlyArray<string>): ReadonlyArray<{ readonly path: string; readonly leaf: boolean }> => {
    const spec = Option.getOrUndefined(CommandSpec.resolve(tree, ['notre', ...path]))
    if (spec === undefined) return []
    const here = path.length === 0 ? [] : [{ path: path.join(' '), leaf: spec.subcommands.length === 0 }]
    return [...here, ...spec.subcommands.flatMap(sub => walk([...path, sub.name]))]
  }
  return walk([])
}

const Envelope = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  ok: Schema.Literal(false),
  error: Schema.Struct({ code: Schema.String, message: Schema.String, hint: Schema.String }),
})

const decodeEnvelope = (text: string) => {
  const lines = text.trim().split('\n')
  assert.strictEqual(lines.length, 1, `exactly one envelope line on stderr: ${text}`)
  return Schema.decodeUnknownSync(Schema.fromJsonString(Envelope))(lines[0] ?? '')
}

describe('command table', () => {
  it.effect('every command in the table maps to registered operations or a documented local action', () =>
    Effect.gen(function* () {
      const registered = yield* registeredIds
      for (const entry of commandTable) {
        if (entry.target.kind === 'local') assert.isAbove(entry.target.action.length, 0, `${entry.path} documents its local action`)
        if (entry.target.kind === 'operations') {
          assert.isAbove(entry.target.operations.length, 0, entry.path)
          for (const id of entry.target.operations) assert.isTrue(registered.has(id), `${entry.path || 'notre'} calls ${id}, which no contract registers`)
        }
      }
    }),
  )

  it('the hint’s replaced-operation map is the table’s own rows', () => {
    const fromTable = new Map<string, string>()
    for (const entry of commandTable) {
      for (const operation of entry.replaces ?? []) if (!fromTable.has(operation)) fromTable.set(operation, entry.path)
    }
    assert.deepStrictEqual(
      Object.fromEntries(replacedOperations),
      Object.fromEntries(fromTable),
      'an invalid input’s hint names the command the table says replaced the operation',
    )
  })

  it('the parsed command tree and the table agree in both directions', () => {
    const inTree = treePaths()
    const tablePaths = new Set(commandTable.map(entry => entry.path))
    for (const node of inTree)
      assert.isTrue(tablePaths.has(node.path) || (!node.leaf && commandGroups[node.path] !== undefined), `${node.path} is parsed but not in the command table`)
    const treeSet = new Set(inTree.map(node => node.path))
    for (const entry of commandTable)
      if (entry.path !== '' && entry.hidden !== true) assert.isTrue(treeSet.has(entry.path), `${entry.path} is in the table but not parsed`)
  })

  live(
    'every --scope value a command summary promises is one the parser accepts',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // A summary is what many people read instead of `--help`, so a vocabulary it invents (`reads` for `read`) is a
        // refusal waiting to happen. Only the table's own words are checked here, against the real parser.
        const promised = commandTable.flatMap(entry => {
          const listed = /--scope ([a-z]+(?:\|[a-z]+)+)/u.exec(entry.summary)
          return listed === null ? [] : [{ path: entry.path, values: (listed[1] ?? '').split('|') }]
        })
        assert.isAbove(promised.length, 0, 'the table prints its --scope vocabulary somewhere')
        for (const { path, values } of promised)
          for (const value of values) {
            // `--minutes 0` stops the command right after parsing (its bounds check), before any consent or relay work.
            const run = yield* runCliIn({ home: dirs.home, project: dirs.project, args: [...path.split(' '), '--scope', value, '--minutes', '0'] })
            assert.include(run.failure?.message ?? '', '--minutes must be between', `notre ${path} --scope ${value} reaches its own checks`)
          }
      }),
    // Six in-process CLI boots, each importing the command tree and booting the runtime once: the first one pays for the
    // module graph, the others reuse it.
    20_000,
  )

  live(
    "every visible command's --help ends with its --json shape, from the table",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        for (const entry of visibleCommands) {
          // The root's flags are under the full tree: `notre --help` is the tiered screen, which has no flags of its own.
          const args = entry.path === '' ? ['--help', '--all'] : [...entry.path.split(' '), '--help']
          const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args })
          assert.isTrue(result.success, `${entry.path} --help`)
          assert.include(result.stdout, `--json: ${entry.json}`, `notre ${entry.path} --help shows its JSON shape`)
        }
      }),
    // ~113 in-process `--help` calls: the first imports and boots the runtime to build the exposed manifest (1.4-2.2 s
    // under Node, more under Vite), each other one rebuilds the whole command tree (~22 ms median). 4.6-5.3 s alone at
    // load 18 on an M4, the same at edc99a4d; 10 s timed out under full-suite load.
    30_000,
  )
})

describe.concurrent('json contract and exit codes', () => {
  live('an unknown flag exits 2 with unknown_option; with --json the envelope is the only stderr line and stdout is empty', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const human = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', '--bogus'] })
      assert.strictEqual(human.exitCode, 2)
      assert.match(human.stderr, /^error: .*--bogus/m)
      assert.match(human.stderr, /^hint: /m)
      const json = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', '--bogus', '--json'] })
      assert.strictEqual(json.exitCode, 2)
      assert.strictEqual(json.stdout, '')
      assert.strictEqual(decodeEnvelope(json.stderr).error.code, 'unknown_option')
    }),
  )

  live(
    'an unknown command and a missing argument are usage errors (2)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const unknown = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['thraeds', '--json'] })
        assert.strictEqual(unknown.exitCode, 2)
        const envelope = decodeEnvelope(unknown.stderr)
        assert.strictEqual(envelope.error.code, 'unknown_command')
        assert.include(envelope.error.hint, 'threads')
        const missing = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', '--json'] })
        assert.strictEqual(missing.exitCode, 2)
        assert.strictEqual(decodeEnvelope(missing.stderr).error.code, 'missing_required')
      }),
    // Two `main` runs (~0.3 s idle); under the full suite's six workers they reached 2.1 s.
    10_000,
  )

  live(
    'a mistyped command is refused from the tables alone, without booting the runtime',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const unknown = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['thraeds', '--json'] })
        assert.strictEqual(unknown.exitCode, 2)
        const envelope = decodeEnvelope(unknown.stderr)
        assert.strictEqual(envelope.error.code, 'unknown_command')
        assert.include(envelope.error.hint, 'threads')
        // A boot builds the command manifest into the installation home; a refusal made of the tables alone writes nothing.
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const cached = yield* fs.readDirectory(path.join(dirs.home, 'cache', 'cli-commands')).pipe(Effect.orElseSucceed(() => []))
        assert.deepStrictEqual(cached, [], 'a typo boots no runtime, so it caches no command manifest')
      }),
    // One `main` run, and no boot at all once the refusal comes from the tables: a boot was the whole 2 s of this wait.
    10_000,
  )

  live(
    'a failing ops run prints one envelope and exits 1 (operation), 2 (invalid input) or 4 (unknown target)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const invalid = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'threads.create', '{"nope":1}', '--json'] })
        assert.strictEqual(invalid.exitCode, 2)
        assert.strictEqual(decodeEnvelope(invalid.stderr).error.code, 'invalid_value')
        const missingThread = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'threads.get', '{"thread":"nope"}', '--json'] })
        assert.strictEqual(missingThread.exitCode, 4)
        assert.strictEqual(missingThread.stdout, '')
        assert.strictEqual(decodeEnvelope(missingThread.stderr).error.code, 'not_found')
        const unknownOperation = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'nope.nothing', '--json'] })
        assert.strictEqual(unknownOperation.exitCode, 4)
        const human = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', 'nope'] })
        assert.strictEqual(human.exitCode, 4)
        assert.match(human.stderr, /^error: ThreadNotFound \(thread nope\)$/m)
      }),
    // Four `main` runs; measured alone on build-box 2026-12-09 at load 18 (12 cores): 7.1 s, and the 15 s budget timed out in
    // a full run at load 25.
    30_000,
  )

  live(
    'success with --json is the bare operation output, and --quiet drops human output only',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'json please', '--json'] })
        const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String, title: Schema.String })))(created.stdout)
        assert.strictEqual(thread.title, 'json please')
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list', '--json'] })
        const page = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })), next: Schema.NullOr(Schema.String) })),
        )(listed.stdout)
        assert.deepStrictEqual(
          page.threads.map(each => each.id),
          [thread.id],
        )
        const quiet = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list', '-q'] })
        assert.strictEqual(quiet.stdout, '')
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['status', '--json'] })
        const info = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ mode: Schema.Literals(['local', 'server', 'worker']), home: Schema.String })),
        )(status.stdout)
        assert.strictEqual(info.home, dirs.home)
      }),
    // Four in-process CLI boots: measured alone on build-box 2026-12-09 at load 18 (12 cores), 8.0 s, and the 15 s budget
    // timed out in a full run at load 25.
    30_000,
  )

  live('bare notre without a terminal prints the tiered help and exits 0', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: [] })
      assert.strictEqual(result.exitCode, 0)
      // The same screen `notre --help` prints: the everyday commands, the groups, and how to reach everything else.
      assert.include(result.stdout, 'EVERYDAY')
      assert.include(result.stdout, 'notre --help --all')
    }),
  )
})

describe.concurrent('ops', () => {
  live('describe prints the JSON Schema of input, output and error', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'describe', 'threads.create', '--json'] })
      const Described = Schema.Struct({
        id: Schema.Literal('threads.create'),
        kind: Schema.Literal('mutation'),
        input: Schema.Struct({
          $schema: Schema.String,
          type: Schema.Literal('object'),
          properties: Schema.Struct({ title: Schema.Struct({ type: Schema.Literal('string') }) }),
        }),
        output: Schema.Struct({ properties: Schema.Struct({ id: Schema.Struct({ type: Schema.Literal('string') }) }) }),
        error: Schema.Struct({}),
      })
      Schema.decodeUnknownSync(Schema.fromJsonString(Described))(result.stdout)
      const list = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'describe', 'threads.list', '--json'] })
      const listed = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            output: Schema.Struct({ properties: Schema.Struct({ threads: Schema.Struct({ type: Schema.Literal('array'), items: Schema.Unknown }) }) }),
          }),
        ),
      )(list.stdout)
      assert.isDefined(listed.output.properties.threads.items)
      const streaming = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'describe', 'runs.watch', '--json'] })
      assert.include(streaming.stdout, '"streaming": true')
    }),
  )

  live(
    'list filters by kind; run reads its input from stdin with -',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const streams = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'list', '--kind', 'subscription', '--json'] })
        const ids = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.Literal('subscription') }))))(
          streams.stdout,
        )
        assert.include(
          ids.map(each => each.id),
          'agent.events',
        )
        const piped = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'threads.create', '-'], stdin: '{"title":"from stdin"}' })
        assert.isTrue(piped.success, piped.output)
        assert.include(piped.stdout, '"title": "from stdin"')
        const flag = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['ops', 'run', 'threads.create', '--input', '-'],
          stdin: '{"title":"flag stdin"}',
        })
        assert.include(flag.stdout, '"title": "flag stdin"')
      }),
    // Three in-process registry runs, measured alone at load 37: 6.8 s.
    25_000,
  )

  live(
    'explain names the winning implementation of an operation in the live profile',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'explain', 'threads.list', '--json'] })
        assert.isTrue(result.success, result.output)
        const plan = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ operationId: Schema.String, impl: Schema.Struct({ winner: Schema.String }) })),
        )(result.stdout)
        assert.strictEqual(plan.operationId, 'threads.list')
        assert.include(plan.impl.winner, 'threads')
        const human = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'explain', 'threads.list'] })
        assert.match(human.stdout, /^impl {4}threads/m)
      }),
    // Two boots of the live profile; measured alone at load 37: 9.4 s, already at the flat 10 s timeout.
    30_000,
  )
})

describe.concurrent('guide and context', () => {
  live(
    'guide prints chapters and the command table; an unknown chapter exits 4',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const overview = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['guide'] })
        assert.include(overview.stdout, 'notre -p "<prompt>"')
        const table = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['guide', 'commands', '--json'] })
        const entries = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Array(Schema.Struct({ path: Schema.String, json: Schema.String, generated: Schema.optionalKey(Schema.Boolean) }))),
        )(table.stdout)
        assert.deepStrictEqual(
          entries.slice(0, visibleCommands.length).map(entry => entry.path),
          visibleCommands.map(entry => entry.path),
        )
        // Then one row per generated command (exposed operations no hand-written command overrides).
        assert.isTrue(entries.slice(visibleCommands.length).every(entry => entry.generated === true))
        assert.include(
          entries.map(entry => entry.path),
          'triggers create',
        )
        const runs = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['guide', 'commands', 'runs'] })
        assert.include(runs.stdout, 'notre runs reject')
        assert.include(runs.stdout, 'calls: runs.reject')
        // Where users and agents look for browser pairing: the human-confirmed flow, with the real flags.
        const page = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['guide', 'page'] })
        assert.include(page.stdout, 'click Pair WebMCP')
        assert.include(page.stdout, 'notre page tools --remote --pairing <id>')
        assert.notInclude(page.stdout, '--launch')
        const missing = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['guide', 'nope'] })
        assert.strictEqual(missing.exitCode, 4)
      }),
    // Three command-table runs, measured alone at load 37: 4.2 s.
    15_000,
  )

  live(
    'NOTRE_THREAD_ID is the default thread and status shows the context variables',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'from the env', '--json'] })
        const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(created.stdout)
        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show'], env: { NOTRE_THREAD_ID: thread.id } })
        assert.isTrue(shown.success, shown.output)
        assert.include(shown.stdout, 'from the env')
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['status'], env: { NOTRE_THREAD_ID: thread.id } })
        assert.include(status.stdout, `NOTRE_THREAD_ID ${thread.id}`)
      }),
    // Three CLI runs; measured alone on build-box 2026-12-09 at load 18 (12 cores): 4.2 s, and 15 s timed out in a full run.
    30_000,
  )

  // The r28 fleet report: `notre op run --remote fleet.run` from a turn's shell reached the Fleet panel as "Busy" with no
  // thread, because the raw call never read NOTRE_THREAD_ID the way every generated command does.
  live(
    'ops run fills a thread field the input leaves out from NOTRE_THREAD_ID, and a thread the input names wins',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const decodeThread = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String, title: Schema.String })))
        const first = decodeThread((yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'from the turn', '--json'] })).stdout)
        const second = decodeThread((yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'named one', '--json'] })).stdout)
        const filled = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['ops', 'run', 'threads.get', '{}'],
          env: { NOTRE_THREAD_ID: first.id },
        })
        assert.isTrue(filled.success, filled.output)
        assert.strictEqual(decodeThread(filled.stdout).id, first.id)
        const named = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['ops', 'run', 'threads.get', JSON.stringify({ thread: second.id })],
          env: { NOTRE_THREAD_ID: first.id },
        })
        assert.strictEqual(decodeThread(named.stdout).id, second.id)
      }),
    // Four CLI runs; measured alone on build-box 2026-12-09 at load 18 (12 cores): 4.3 s, and 15 s timed out in a full run.
    30_000,
  )

  // Only queries and label-only mutations take the turn's thread: a raw mutation that omits `thread` must never act on the
  // turn's own thread.
  live(
    'ops run leaves a mutation without a thread unfilled, so it cannot archive the turn thread',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const Thread = Schema.fromJsonString(Schema.Struct({ id: Schema.String, archivedAt: Schema.NullOr(Schema.Number) }))
        const turn = Schema.decodeUnknownSync(Thread)(
          (yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'the turn', '--json'] })).stdout,
        )
        const archive = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['ops', 'run', 'threads.archive', '{}'],
          env: { NOTRE_THREAD_ID: turn.id },
        })
        assert.isFalse(archive.success, archive.output)
        const after = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'threads.get', JSON.stringify({ thread: turn.id })] })
        assert.isTrue(after.success, after.output)
        assert.isNull(Schema.decodeUnknownSync(Thread)(after.stdout).archivedAt, 'the turn thread is not archived')
      }),
    // Three CLI runs.
    15_000,
  )
})

describe.concurrent('threads search, export, import, fork', () => {
  live(
    'an exported thread imports as a new thread, a fork records its source, and search finds both',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const Id = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
        const created = Schema.decodeUnknownSync(Id)(
          (yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'zebra migration', '--json'] })).stdout,
        )
        const exported = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'export', created.id] })
        assert.include(exported.stdout, '"format": "notrecode.threads.export"')
        const imported = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'import', '-', '--json'], stdin: exported.stdout })
        assert.isTrue(imported.success, imported.output)
        assert.notStrictEqual(Schema.decodeUnknownSync(Id)(imported.stdout).id, created.id)
        const forked = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'fork', created.id, '--json'] })
        assert.include(forked.stdout, `"threadId": "${created.id}"`)
        const found = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'search', 'zebra', '--json'] })
        const hits = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ hits: Schema.Array(Schema.Unknown) })))(found.stdout).hits
        assert.isAtLeast(hits.length, 3)
        const bad = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'import', '-'], stdin: '{"nope":1}' })
        assert.strictEqual(bad.exitCode, 2)
      }),
    // Six CLI boots; measured alone at load 37: 7.2 s.
    30_000,
  )
})
