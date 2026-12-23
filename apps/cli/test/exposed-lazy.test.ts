import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Cause, ConfigProvider, Effect, Exit, FileSystem, Layer, Option, Ref, type Scope, Stdio, Stream, Terminal } from 'effect'
import { runCli } from '../src/cli.ts'
import { cliErrors } from '../src/errors.ts'
import { generatedFor, needsCurrent } from '../src/exposed/load.ts'
import { bufferedOutput, stdioOutput } from '../src/output.ts'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * The exposed-operation manifest costs a stat signature, a file read and every listed operation planned into commands
 * (`exposed/manifest.ts`, `exposed/plan.ts`): on a fresh installation the read misses and the 400 KB built-in snapshot is
 * parsed instead. A hand-written command reaches no generated command, so it must pay for none of it — its words are in
 * the command table, and its `--help` is the parser's own document.
 *
 * The loader runs by reading the manifest, one file per project (`<home>/cache/cli-commands/<hash>.json`, `locate` in
 * `exposed/plugin-state.ts`), so the reads are what the tests count — and the test layer sits outside the runtime's own
 * layers, which is the belt `exposed/load.ts` runs in: before anything boots.
 */

const manifestOf = (file: string) => file.includes('/cache/cli-commands/')

/** The environment `start.ts` provides, keyed to one scratch installation. */
const environment = (dirs: Scratch) =>
  Layer.mergeAll(
    NodeServices.layer,
    ConfigProvider.layer(
      ConfigProvider.fromEnv({ env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' } }),
    ),
  )

/** The CLI's sinks: the process is not a terminal, and a test reads what it printed from `bufferedOutput`. */
const sinks = Layer.mergeAll(
  Stdio.layerTest({ stdin: Stream.empty, stdinIsTerminal: Effect.succeed(false), stdoutIsTerminal: Effect.succeed(false) }),
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.die('not a terminal'),
      readInput: Effect.die('not a terminal'),
      readLine: Effect.die('not a terminal'),
      display: () => Effect.void,
    }),
  ),
)

/**
 * The sinks `generatedFor.args` names without ever reaching: its `fresh` mode boots the runtime, so the effect's type
 * asks for the CLI's sinks even when a test asserts that no loader ran (`sinks` alone leaves `Output` unmet).
 */
const seams = Layer.mergeAll(sinks, stdioOutput.pipe(Layer.provide(sinks)))

/**
 * A FileSystem that refuses the manifest instead of counting it: an invocation that loads it fails loudly, which is what
 * "the loader ran zero times" looks like without a number that a stray read could fake.
 */
const unreadableManifest = Effect.gen(function* () {
  const base = yield* FileSystem.FileSystem

  return {
    ...base,
    readFileString: (file: string) => (manifestOf(file) ? Effect.die(`the manifest was read: ${file}`) : base.readFileString(file)),
  } satisfies FileSystem.FileSystem
})

/** A FileSystem that counts the manifest reads (counted before the read, so a miss on a fresh home counts too). */
const countingManifest = Effect.gen(function* () {
  const base = yield* FileSystem.FileSystem
  const reads = yield* Ref.make(0)

  return {
    reads,
    fileSystem: {
      ...base,
      readFileString: (file: string) =>
        (manifestOf(file) ? Ref.update(reads, count => count + 1) : Effect.void).pipe(Effect.andThen(base.readFileString(file))),
    } satisfies FileSystem.FileSystem,
  }
})

/** What `generatedFor.args` answered for one argv, under a FileSystem that refuses (or counts) the manifest. */
const generatedAt = (dirs: Scratch, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const counted = yield* countingManifest
    const exit = yield* generatedFor
      .args(args)
      .pipe(Effect.provideService(FileSystem.FileSystem, counted.fileSystem), Effect.provide(Layer.mergeAll(environment(dirs), seams)), Effect.exit)

    return { exit, reads: yield* Ref.get(counted.reads) }
  })

interface Ran {
  readonly manifestReads: number
  readonly output: string
  /** The refusal this invocation rendered, message then hint (`runMain` prints it; `runCli` returns it). */
  readonly refusal: string
}

/** One argv through the real `runCli`, on a scratch installation, counting the manifest reads it makes. */
const run = (dirs: Scratch, args: ReadonlyArray<string>): Effect.Effect<Ran, never, FileSystem.FileSystem> =>
  Effect.flatMap(bufferedOutput, buffered =>
    Effect.gen(function* () {
      const counted = yield* countingManifest
      const exit = yield* runCli(args).pipe(
        Effect.provideService(FileSystem.FileSystem, counted.fileSystem),
        Effect.provide(Layer.mergeAll(buffered.layer, environment(dirs), sinks)),
        Effect.exit,
      )

      // A boot replaces the platform layers it runs in, so this counts the reads before one: where `load.ts` runs.
      const refusal = Exit.isFailure(exit)
        ? Option.match(Option.map(Cause.findErrorOption(exit.cause), cliErrors.renderError), {
            onNone: () => '',
            onSome: failure => `${failure.message}\n${failure.hint}`,
          })
        : ''
      return { manifestReads: yield* Ref.get(counted.reads), output: yield* buffered.text, refusal }
    }).pipe(Effect.provide(buffered.layer)),
  )

const live = (name: string, test: (dirs: Scratch) => Effect.Effect<void, unknown, FileSystem.FileSystem | Scope.Scope>) =>
  it.live(name, () => Effect.flatMap(scratch, test).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), 60_000)

describe('a hand-written command never loads the exposed-operation manifest', () => {
  live('its words and its --help ask the generated table for nothing', dirs =>
    Effect.gen(function* () {
      const unreadable = yield* unreadableManifest
      for (const args of [['status'], ['status', '--help'], ['status', '-h'], ['plugins', 'list', '--help'], ['--json', 'status', '--help']] as const) {
        assert.isFalse(needsCurrent(args), `notre ${args.join(' ')} needs no current table`)
        const exit = yield* generatedFor
          .args(args)
          .pipe(Effect.provideService(FileSystem.FileSystem, unreadable), Effect.provide(Layer.mergeAll(environment(dirs), seams)), Effect.exit)
        if (Exit.isFailure(exit)) assert.fail(`notre ${args.join(' ')} loaded the manifest\n${Cause.pretty(exit.cause)}`)
        assert.deepStrictEqual(exit.value.commands, [], `notre ${args.join(' ')} plans no generated command`)
      }
    }),
  )

  live('every help that documents the table still reads the manifest once', dirs =>
    Effect.gen(function* () {
      // The root's help names the groups a generated command opens, `--all` lists every path below them, a hand-written
      // *group* documents the generated verbs under it (`notre threads --help`), and a word the table does not know may be a
      // generated command: each reads the cached manifest, stale or not, and boots nothing.
      for (const args of [['--help'], ['--help', '--all'], ['threads', '--help'], ['threads', 'list', '--help'], ['seerve']] as const) {
        const ran = yield* generatedAt(dirs, args)
        assert.strictEqual(ran.reads, 1, `notre ${args.join(' ')} reads the manifest once`)
      }
    }),
  )

  live('notre status and its --help print their own document', dirs =>
    Effect.gen(function* () {
      const status = yield* run(dirs, ['status'])
      assert.strictEqual(status.manifestReads, 0, 'notre status reaches no generated command')
      assert.strictEqual(status.refusal, '')
      assert.include(status.output, 'Installation')
      const help = yield* run(dirs, ['status', '--help'])
      assert.strictEqual(help.refusal, '')
      assert.include(help.output, 'status')
      assert.include(help.output, '--json')
      // A hand-written group still lists the generated verbs under it, through the same runCli.
      const group = yield* run(dirs, ['threads', '--help'])
      assert.strictEqual(group.refusal, '')
      assert.include(group.output, 'list')
    }),
  )

  live('an unknown command is still refused with its suggestion', dirs =>
    Effect.gen(function* () {
      const ran = yield* run(dirs, ['seerve'])
      assert.include(ran.refusal, 'unknown command "seerve"')
      assert.include(ran.refusal, 'Did you mean notre serve?')
    }),
  )
})
