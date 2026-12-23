import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, FileSystem, Path, Ref, type Scope } from 'effect'
import { runMain } from '../src/cli.ts'
import { generatedTable } from '../src/exposed/manifest-file.ts'
import { bufferedOutput } from '../src/output.ts'
// Before the first case: loading it is what trusts the shipped table.
import './cli-boot.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/** The installation home as bytes: sorted `relative:hex`, so a help call either changed something or it did not. */
const snapshot = (directory: string): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const walk = (current: string): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem | Path.Path> =>
      Effect.gen(function* () {
        const entries = (yield* fs.readDirectory(current)).sort()
        const parts = yield* Effect.forEach(
          entries,
          name => {
            const file = path.join(current, name)
            return Effect.flatMap(fs.stat(file), info =>
              info.type === 'Directory'
                ? walk(file)
                : Effect.map(fs.readFile(file), bytes => [
                    `${path.relative(directory, file)}:${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`,
                  ]),
            )
          },
          { concurrency: 'unbounded' },
        )

        return parts.flat()
      })
    return yield* walk(directory)
  })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), 60_000)

const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

/** A run from sources, which keeps its command list in the home: the unit suite reads the shipped table otherwise. */
const withoutShippedTable = Effect.acquireRelease(
  Effect.sync(() => {
    const before = generatedTable.trusted
    generatedTable.trusted = false
    return before
  }),
  before => Effect.sync(() => (generatedTable.trusted = before)),
)

describe('notre --help boots nothing and writes nothing', () => {
  live('a hand-written command prints from the command table and leaves a fresh home byte-identical', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const before = yield* snapshot(dirs.home)
      const helped = yield* notre(dirs, ['serve', '--help'])
      assert.isTrue(helped.success, helped.output)
      assert.include(helped.stdout, 'USAGE')
      assert.include(helped.stdout, 'notre serve')
      assert.notInclude(helped.stderr, 'not loaded', 'help is not a boot: no plugin warning on stderr')
      assert.deepStrictEqual(yield* snapshot(dirs.home), before, 'the home is byte-identical: no cache, no config, no database')
    }),
  )

  live('a generated command prints from the cached manifest, with no write and no new database', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* withoutShippedTable
      // One generated command writes the manifest (and the database a runtime boot needs); help then reads it as is.
      const warmed = yield* notre(dirs, ['health', 'list', '--json'])
      assert.isTrue(warmed.success, warmed.output)
      const afterWarm = yield* snapshot(dirs.home)
      assert.isNotEmpty(afterWarm, 'the warm command wrote the manifest')

      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = path.join(dirs.home, 'cache', 'cli-commands')
      const reads = yield* Ref.make(0)
      const counted = FileSystem.FileSystem.of({
        ...fs,
        readFileString: (file, encoding) =>
          fs.readFileString(file, encoding).pipe(Effect.tap(() => (path.dirname(file) === directory ? Ref.update(reads, n => n + 1) : Effect.void))),
      })
      const output = yield* bufferedOutput
      const run = (args: ReadonlyArray<string>) =>
        runMain(args).pipe(
          Effect.provide(output.layer),
          Effect.provideService(FileSystem.FileSystem, counted),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project } }),
          ),
        )
      assert.strictEqual(yield* run(['threads', 'list', '--help']), 0)
      assert.include(yield* output.stdout, 'USAGE')
      assert.include(yield* output.stdout, 'threads list')
      assert.strictEqual(yield* Ref.get(reads), 1, 'help and its typo check share one cached manifest read')
      yield* Ref.set(reads, 0)
      assert.strictEqual(yield* run(['threads', 'list', '--not-a-real-flag']), 2)
      assert.include(yield* output.stderr, '--not-a-real-flag')
      assert.strictEqual(yield* Ref.get(reads), 1, 'generated dispatch and its typo check share one fresh manifest read')
      assert.deepStrictEqual(yield* snapshot(dirs.home), afterWarm, 'help wrote nothing at all')

      const groupHelp = yield* notre(dirs, ['health', '--help'])
      assert.isTrue(groupHelp.success, groupHelp.output)
      assert.include(groupHelp.stdout, 'list')
      assert.deepStrictEqual(yield* snapshot(dirs.home), afterWarm)
    }),
  )
})

describe('notre --help on a project with no manifest yet', () => {
  live('lists the generated commands from the shipped snapshot on both screens, and still writes nothing', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const before = yield* snapshot(dirs.home)
      const helped = yield* notre(dirs, ['--help'])
      assert.isTrue(helped.success, helped.output)
      // The bug this covers: with no manifest, help listed only the hand-written commands, so a first-run user never saw
      // doctor, profiles or approve and could not discover them. The tiered screen names the everyday generated ones;
      // `--help --all` names every one, and the leaf's own flags come from the snapshot too.
      assert.match(helped.stdout, /EVERYDAY[\s\S]*\bdoctor\b/u)
      assert.match(helped.stdout, /\bapprove\b/u)
      const all = yield* notre(dirs, ['--help', '--all'])
      assert.isTrue(all.success, all.output)
      assert.match(all.stdout, /GENERATED \(exposed operations\):[\s\S]*\bprofiles\b/u)
      assert.deepStrictEqual(yield* snapshot(dirs.home), before, 'the snapshot is a shipped module: help writes nothing')

      const leaf = yield* notre(dirs, ['threads', 'list', '--help'])
      assert.isTrue(leaf.success, leaf.output)
      assert.include(leaf.stdout, '--all', 'the flags come from the snapshot too')
      assert.include(leaf.stdout, 'Include archived threads')
      assert.deepStrictEqual(yield* snapshot(dirs.home), before)
    }),
  )

  live('a generated group answers both help spellings from that snapshot, not with an unknown command', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const before = yield* snapshot(dirs.home)
      // The bug this covers: `notre --help` named `goals` among the groups, and `notre goals --help` answered
      // `error: unknown command "goals"` with exit 2 in every directory no command had run in yet, so a first-run reader
      // could not read the help of any of the 29 generated groups. The snapshot the root screen reads already plans them.
      const group = yield* notre(dirs, ['goals', '--help'])
      assert.isTrue(group.success, group.output)
      assert.include(group.stdout, 'notre goals')
      assert.include(group.stdout, 'pause', 'the group screen lists its operations')
      const named = yield* notre(dirs, ['help', 'goals'])
      assert.isTrue(named.success, named.output)
      assert.include(named.stdout, 'notre goals')
      assert.deepStrictEqual(yield* snapshot(dirs.home), before, 'help writes nothing')
    }),
  )
})

describe('notre --help wording', () => {
  live('the --resume line says what happens with no id and no terminal', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const helped = yield* notre(dirs, ['--help', '--all'])
      assert.isTrue(helped.success, helped.output)
      // The bug this covers: "the most recent one off a terminal" left a first-time user unable to tell whether --resume
      // with no id continues the latest thread or asks them to pick one.
      assert.include(
        helped.stdout,
        'without an id, pick from this project’s recent threads, or continue the most recent one when there is no terminal to pick from.',
      )
      assert.notInclude(helped.stdout, 'off a terminal')
    }),
  )

  live('serve --help says how to stop the server and the process supervisor that outlives it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const helped = yield* notre(dirs, ['serve', '--help'])
      assert.isTrue(helped.success, helped.output)
      // The bug this covers (quality session 2026-12-13): with `serve stop` gone, nothing in the help said how to stop
      // the server, and the detached `notre supervisor` kept running after it.
      assert.include(helped.stdout, 'Ctrl-C')
      assert.include(helped.stdout, 'notre processes shutdown')
    }),
  )
})
