import * as NodeChildProcessSpawner from '@effect/platform-node/NodeChildProcessSpawner'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { runChild } from '@notrecode/kernel-test/child'
import type { StorageDriver } from '@notrecode/storage'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Schema, Stdio, Stream, Terminal, type Tracer } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { stdioOutput } from '../src/output.ts'
import {
  BudgetsSchema,
  type BudgetRow,
  budgetFile,
  budgetView,
  type DecodedBudgets,
  fixturePlugins,
  KnownSlowSchema,
  operationsOf,
  ownedByFixturePlugin,
  TargetsSchema,
  TolerantSchema,
} from './command-budget-support.ts'
import { builtinOperations } from '../src/exposed/builtin-operations.gen.ts'
import { exposedManifest } from '../src/exposed/manifest.ts'
import { ProfileStorageDrivers } from '../src/profile-storage-drivers.ts'
import { withCliRuntime } from '../src/runtime.ts'

/**
 * The command budget: what each read-only `notre` command reads, counted instead of timed.
 *
 * `notre workstream history` took 6.5 s on 2026-12-12 because one read walked 200 trunk commits and diffed every one of
 * them on every run. A wall-clock test would have missed it on a quiet machine and failed on a loaded one, so this guard
 * counts what the command's operations spend on a repository with real history: the `jj` and `git` processes they spawn,
 * the bytes those print. The numbers live in `command-budget.json`, next to the command
 * table they belong to. The test fails when a command reads more than its row, and `command-budget.test.ts` fails when a
 * read-only command has no row at all.
 *
 * Re-record the rows after a deliberate read change:
 *   NOTRE_COMMAND_BUDGET=write ./node_modules/.bin/vitest run apps/cli/test/command-budget.system.test.ts
 */

interface Counts {
  readonly spawns: number
  readonly bytes: number
}

const countOf = { spawns: 0, bytes: 0 }

/** The programs the current command started, so a red row names them instead of leaving a number to guess from. */
const programs: Array<string> = []

/**
 * Sizes a budget from what a run measured. Processes are what a read costs in `jj`/`git` calls and do not drift; bytes
 * carry the slack a jj version's output may move, so a read that walks a history (thousands of bytes per commit) shows in
 * the row while a formatting change does not. SQL is measured in the audit's table but not budgeted here: a plugin's
 * background pump runs queries in whichever window is open, and a row that cannot tell whose statement it was would fail
 * on its own noise (the driver exposes no per-statement owner).
 */
const budgetOf = (counts: Counts): BudgetRow => ({
  spawns: counts.spawns,
  bytes: counts.bytes === 0 ? 0 : Math.ceil(counts.bytes * 1.5) + 4_096,
})

const reset = () => {
  countOf.spawns = 0
  countOf.bytes = 0
  programs.length = 0
}

/**
 * The span of the Host plugin's own 30 s look for a heavy `tsc`: it runs on a timer, inside whichever command's window is
 * open, so its `ps` is no command's cost.
 */
const backgroundSpan = 'host heavy tsc pass'

const inBackground = Effect.map(Effect.option(Effect.currentSpan), found => {
  let span: Tracer.AnySpan | undefined = Option.getOrUndefined(found)
  while (span !== undefined && span._tag === 'Span') {
    if (span.name === backgroundSpan) return true
    span = Option.getOrUndefined(span.parent)
  }

  return false
})

/** Counts every child process a command spawns and every byte it prints on stdout: a read that walks a history shows here. */
const countedSpawner = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, real => ({
    ...real,
    spawn: command =>
      Effect.gen(function* () {
        const background = yield* inBackground
        const handle = yield* real.spawn(command)
        if (background) return handle
        countOf.spawns++
        programs.push(command._tag === 'StandardCommand' ? command.command : command._tag)

        return { ...handle, stdout: handle.stdout.pipe(Stream.tap(chunk => Effect.sync(() => (countOf.bytes += chunk.length)))) }
      }),
  })),
).pipe(Layer.provide(NodeChildProcessSpawner.layer))

/**
 * The database the sweep opens: the driver the profile would have opened anyway, named so `ProfileStorageDrivers` has a
 * seam to fill (a test can hand in a counting-client driver here when a budget needs one).
 */
const plainDriver: StorageDriver = {
  id: 'budget',
  open: options => SqliteClient.layer({ filename: options.filename, busyTimeout: '5 seconds' }),
}

const environment = (dirs: { readonly home: string; readonly project: string }) => {
  const terminal = Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Effect.die('not a terminal'),
    readInput: Effect.die('not a terminal'),
    readLine: Effect.die('not a terminal'),
    display: () => Effect.void,
  })
  return Layer.mergeAll(
    NodeServices.layer,
    ConfigProvider.layer(
      ConfigProvider.fromEnv({ env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' } }),
    ),
    stdioOutput.pipe(Layer.provideMerge(Stdio.layerTest({ stdin: Stream.empty }))),
    Layer.succeed(Terminal.Terminal, terminal),
    Layer.succeed(ProfileStorageDrivers, [plainDriver]),
    // Last, so the counted spawner is the one every plugin resolves: a later layer of the same service wins the merge.
    countedSpawner,
  )
}

/** The jj identity a fixture is committed with, so no test depends on the machine's own. */
const jjConfig = 'user.name = "Notrecode Budget"\nuser.email = "budget@example.invalid"\n'

/**
 * A repository with real history and a work board: 160 trunk commits each touching `plans/work/board.md`, the shape the
 * history read walked on 2026-12-12. A read that scales with the history shows it here as processes and bytes, and the
 * fixture is built the same way on every run, so two measurements of it are two numbers for one shape.
 */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-command-budget-' })
  const project = path.join(root, 'repo')
  const home = path.join(root, 'home')
  const config = path.join(root, 'jj.toml')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.writeFileString(config, jjConfig)
  // The fleet landing queue's two files, pointed at from the config below: the `landing` reads then run against a
  // configured queue instead of refusing, so their rows measure a read rather than a refusal.
  const queueFile = path.join(root, 'land-queue.txt')
  const ledgerFile = path.join(root, 'ledger.tsv')
  yield* fs.writeFileString(queueFile, '0123456789ab l-budget-line\n')
  yield* fs.writeFileString(ledgerFile, '1\t2026-12-22 00:00:00\tl-budget-line\tqueued\tfixture\n')
  // The driver this test hands in opens the database, so the seam is exercised by every row the sweep records.
  // The shipped-off built-ins whose reads keep a budget are turned on here, as a person would.
  const builtin = {
    ...Object.fromEntries(fixturePlugins.map(id => [id, { enabled: true }])),
    'integration-queue': { config: { fleet: { queue: queueFile, ledger: ledgerFile } } },
  }
  // The fork reads answer about the checkout the plugin runs from: pointed at nothing, they read the tree this test is
  // checked out in, so a row would measure the developer's remotes, upstream refs and vcs instead of the command.
  const forkSync = { enabled: true, config: { checkout: project } }
  yield* fs.writeFileString(
    path.join(home, 'config.json'),
    JSON.stringify({ storage: { driver: 'budget' }, plugins: { builtin: { ...builtin, 'fork-sync': forkSync } } }),
  )
  const jj = (...args: ReadonlyArray<string>) =>
    Effect.flatMap(runChild({ command: 'jj', args: [...args], cwd: project, env: { JJ_CONFIG: config } }), run =>
      run.exitCode === 0 ? Effect.succeed(run.stdout) : Effect.die(new Error(`jj ${args.join(' ')}: ${run.stderr}`)),
    )
  const board = path.join(project, 'plans', 'work', 'board.md')
  const line = (index: number) => `- [x] w${index % 5}-board item number ${index} reads the board`
  yield* fs.makeDirectory(path.dirname(board), { recursive: true })
  yield* fs.writeFileString(board, ['---', 'work: workstream', 'id: 00000001', '---', '# The board', line(0), ''].join('\n'))
  yield* jj('git', 'init')
  yield* jj('commit', '-m', 'docs(board): seed the board')
  yield* Effect.forEach(
    Array.from({ length: 160 }, (_, index) => index + 1),
    index =>
      Effect.gen(function* () {
        const current = yield* fs.readFileString(board)
        yield* fs.writeFileString(board, `${current}${line(index)}\n`)
        yield* jj('commit', '-m', `feat(board): item ${index}\n\nWork-w${index % 5}-board\nChangelog: board item ${index}`)
      }),
    { discard: true },
  )
  yield* jj('bookmark', 'set', 'main', '-r', '@-')
  // The plugin's own reads resolve `trunk()` from the repository: `main` is the trunk of this fixture, as on a fork.
  yield* jj('config', 'set', '--repo', 'revset-aliases."trunk()"', 'main')

  return { root, home, project }
})

/** Fixture values for the required input keys a command's operations do not default, by the key's own name. */
const valueOf = {
  thread: 'thread',
  threadId: 'thread',
  run: 'run',
  runId: 'run',
  root: 'root',
  revision: 'main',
  revset: 'main',
  item: 'w1-board',
  actor: 'budget',
  operation: 'threads.list',
  query: 'board',
  text: 'board',
  name: 'budget',
  path: 'root',
} satisfies Record<string, string>

const RequiredKeys = Schema.Struct({ required: Schema.optionalKey(Schema.Array(Schema.String)) })
const createdThread = Schema.Struct({ id: Schema.String })

const requiredKeys = (schema: Schema.Top): ReadonlyArray<string> =>
  Option.match(Schema.decodeUnknownOption(RequiredKeys)(Schema.toJsonSchemaDocument(schema).schema), {
    onNone: () => [],
    onSome: document => document.required ?? [],
  })

/**
 * Runs every read-only command's operations in one boot of the CLI's own runtime, on the fixture, and returns what each
 * spent. A command whose operations need an input the fixture cannot answer is reported with the keys it needs, so the
 * budget file says why it has no row instead of quietly leaving it out.
 */
const sweep = (dirs: { readonly home: string; readonly project: string }) =>
  Effect.gen(function* () {
    return yield* withCliRuntime(
      ({ kernel }) =>
        Effect.gen(function* () {
          // The snapshot, plus what the fixture plugins this boot turned on expose: their commands are no default's.
          const shipped = new Set(builtinOperations.map(operation => operation.operation))
          const booted = yield* exposedManifest.write(kernel)
          const added = booted.filter(operation => !shipped.has(operation.operation) && ownedByFixturePlugin(operation.operation))
          const { table: budgetTable, isReadOnlyCommand, unknownOperations } = budgetView({ operations: [...builtinOperations, ...added] })
          const readOnly = budgetTable.filter(isReadOnlyCommand)
          const undecided = budgetTable.filter(entry => !isReadOnlyCommand(entry) && unknownOperations(entry).length > 0)
          const created: Array<string> = []
          for (const title of ['budget one', 'budget two', 'budget three']) {
            const answer = Schema.decodeUnknownSync(createdThread)(yield* kernel.invokeEncoded('threads.create', { title }))
            created.push(answer.id)
          }
          const thread = created[0] ?? ''
          const values = new Map<string, string>(Object.entries(valueOf))
          for (const [key, value] of [
            ['thread', thread],
            ['threadId', thread],
            ['root', dirs.project],
            ['path', dirs.project],
          ] as const)
            values.set(key, value)
          const commands: Record<string, BudgetRow> = {}
          const started: Record<string, ReadonlyArray<string>> = {}
          const skipped: Record<string, string> = {}
          // A local action (help, the LKG store, a `completions` script) names no operation: this fixture counts operations,
          // so the file says which local commands are out of its reach, one line each, instead of leaving a silent gap.
          for (const entry of budgetTable)
            if (entry.target.kind === 'local' && entry.hidden !== true && entry.interactive !== true && entry.repl !== false)
              skipped[entry.path] = `local action (${entry.target.action}): it names no operation, so the fixture counts nothing`
          // A read that walks the home in the background: its subprocesses and statements land after its own window, so no
          // deterministic row can name them (the audit times the first open instead).
          skipped['disk'] = 'the first read of the disk snapshot starts a background walk of the home, which spends after the read answers'
          for (const entry of undecided)
            // A plugin the shipped snapshot does not expose: its operations record no read-only flag here, so this fixture
            // cannot prove what the command reads, and the file says that instead of granting it a budget it never earned.
            skipped[entry.path] = `cannot tell: ${unknownOperations(entry).join(', ')} is not in the shipped exposure snapshot`
          for (const entry of readOnly) {
            // A command the file already decided not to measure (its read spends after it answers) gets no row.
            if (skipped[entry.path] !== undefined) continue
            const operations = operationsOf(entry)
            const inputs: Array<Record<string, string>> = []
            let missing: Array<string> = []
            for (const operation of operations) {
              const contract = Option.getOrUndefined(yield* Effect.option(kernel.operation(operation)))
              if (contract === undefined) {
                missing = [...missing, `the ${operation} operation (not registered in this boot)`]
                continue
              }
              const input: Record<string, string> = {}
              for (const key of requiredKeys(contract.input)) {
                const value = values.get(key)
                if (value === undefined) missing = [...missing, key]
                else input[key] = value
              }
              inputs.push(input)
            }
            if (missing.length > 0) {
              skipped[entry.path] = `the fixture cannot answer ${missing.join(', ')}`
              continue
            }
            // One run, no warmup: every `notre` command is its own process, so the read a person pays for is the cold one.
            // A command that caches what it parsed pays for that cache once per installation, not once per run. The read's
            // own tail (a probe it forked) is waited for, so it counts against the command that caused it and not the next.
            reset()
            for (const [index, operation] of operations.entries()) yield* Effect.exit(kernel.invokeEncoded(operation, inputs[index] ?? {}))
            commands[entry.path] = budgetOf(countOf)
            started[entry.path] = [...programs]
          }

          return { commands, skipped, started }
        }),
      // A one-shot `notre` command records durably and forks no pump: the pump a long-lived boot starts would spend its
      // subprocesses and statements inside whichever command's window is open, and no budget could name that.
      { capabilities: [], submitOnly: true },
    ).pipe(Effect.provide(environment(dirs)))
  })

/**
 * `notre machine queue` reads the machine-wide heavy queue from the process's own environment, and one `ps` more for each
 * kind of record it finds there: an empty queue of the fixture's own keeps this machine's running work out of the row.
 */
const ownHeavyQueue = (home: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const before = process.env['NOTRECODE_HEAVY_QUEUE_DIR']
      process.env['NOTRECODE_HEAVY_QUEUE_DIR'] = `${home}/heavy-runs`
      return before
    }),
    before =>
      Effect.sync(() => {
        if (before === undefined) delete process.env['NOTRECODE_HEAVY_QUEUE_DIR']
        else process.env['NOTRECODE_HEAVY_QUEUE_DIR'] = before
      }),
  )

describe('the command budget', () => {
  it.live(
    'every read-only command spends no more than its recorded row',
    () =>
      Effect.gen(function* () {
        const dirs = yield* fixture
        yield* ownHeavyQueue(dirs.home)
        const measured = yield* sweep({ home: dirs.home, project: dirs.project })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const file = yield* path.fromFileUrl(budgetFile)
        if (process.env.NOTRE_COMMAND_BUDGET === 'write') {
          // A target a read must reach, a debt a fix owns and a dimension a probe cannot promise survive a re-record: they
          // are decisions about the budget, not measurements of today's code. Read them off the raw document, so a file
          // this run cannot decode still keeps its decisions instead of losing them to the rewrite.
          const Document = Schema.Struct({
            targets: Schema.optionalKey(Schema.Unknown),
            knownSlow: Schema.optionalKey(Schema.Unknown),
            tolerant: Schema.optionalKey(Schema.Unknown),
          })
          type DocumentShape = typeof Document.Type
          const emptyDocument: DocumentShape = {}
          const document: DocumentShape = Option.getOrElse(
            Schema.decodeUnknownOption(Document)(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(yield* fs.readFileString(file))),
            () => emptyDocument,
          )
          const targets = Option.getOrElse(Schema.decodeUnknownOption(TargetsSchema)(document.targets), () => ({}))
          const knownSlow = Option.getOrElse(Schema.decodeUnknownOption(KnownSlowSchema)(document.knownSlow), () => ({}))
          const tolerant = Option.getOrElse(Schema.decodeUnknownOption(TolerantSchema)(document.tolerant), () => ({}))
          const written: DecodedBudgets = {
            note: 'What one warm run of each read-only command reads on the command-budget fixture: the jj and git processes it spawns and the bytes they print. Recorded with NOTRE_COMMAND_BUDGET=write; a row is what the command spent, never a guess. `targets` holds a row a known slow read must reach rather than the one it measures today (a recorded regression would bless it) and `tolerant` names the dimensions a probe of the machine cannot promise.',
            commands: measured.commands,
            targets,
            knownSlow,
            skipped: measured.skipped,
            tolerant,
          }
          yield* fs.writeFileString(file, `${JSON.stringify(written, null, 2)}\n`)
          return
        }
        const recorded = Option.getOrUndefined(
          Schema.decodeUnknownOption(BudgetsSchema)(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(yield* fs.readFileString(file))),
        )
        assert.isDefined(recorded, 'no budget file: run the suite with NOTRE_COMMAND_BUDGET=write to record the rows')
        if (recorded === undefined) return
        const over: Array<string> = []
        for (const [command, row] of Object.entries(measured.commands)) {
          const allowed = recorded.targets[command] ?? recorded.commands[command]
          if (allowed === undefined) {
            over.push(`${command}: no budget row (measured ${JSON.stringify(row)}); record one and say why in the change`)
            continue
          }
          const tolerant = recorded.tolerant[command]
          // A machine probe may or may not need a process on a given host (the macOS keychain, a Linux secret service) and
          // print a small machine-specific answer: one spawn and 8 KB of slack keep another host from failing on that,
          // while a read that starts walking a repository (tens of KB and one process per file) still fails its row.
          for (const key of ['spawns', 'bytes'] as const) {
            if (tolerant?.dimensions.includes(key) === true) continue
            const slack = key === 'spawns' ? 1 : 8_192
            if (row[key] > allowed[key] + slack)
              over.push(`${command}: ${key} ${row[key]} > ${allowed[key]} (started: ${measured.started[command]?.join(', ') ?? 'nothing'})`)
          }
        }
        assert.deepStrictEqual(over, [], 'a read-only command reads more than its budget:\n  ' + over.join('\n  '))
      }).pipe(Effect.provide(NodeServices.layer)),
    240_000,
  )
})
