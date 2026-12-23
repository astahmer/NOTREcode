import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Cause, ConfigProvider, Effect, Exit, FileSystem, Layer, Option, Path, Ref, type Scope, Stdio, Stream, Terminal } from 'effect'
import { runCli } from '../src/cli.ts'
import { cliErrors } from '../src/errors.ts'
import { bufferedOutput } from '../src/output.ts'
import { readDefaultInterface } from '../src/shared-server/setting.ts'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * Bare `notre`, `notre repl` and `notre tui` open an interactive surface no plugin owns, so nothing the exposed manifest or the
 * plugin lock says changes what opens: they used to read both before dispatch anyway (the manifest planned 271 generated
 * operations, the off-plugin lookup loaded the built-in snapshot), 30-60 ms in front of every prompt and first frame.
 * Counted reads, not time: a refusal these argvs reach before any boot proves the pre-dispatch path ran to its end.
 */

const manifestOf = (file: string) => file.includes('/cache/cli-commands/')
const lockOf = (file: string) => file.endsWith('plugins.lock.json')

const environment = (dirs: Scratch) =>
  Layer.mergeAll(
    NodeServices.layer,
    ConfigProvider.layer(
      ConfigProvider.fromEnv({ env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' } }),
    ),
  )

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

/** One argv through the real `runCli` on a scratch installation, counting the manifest and plugin-lock reads before a boot. */
const run = (dirs: Scratch, args: ReadonlyArray<string>) =>
  Effect.flatMap(bufferedOutput, buffered =>
    Effect.gen(function* () {
      const base = yield* FileSystem.FileSystem
      const manifestReads = yield* Ref.make(0)
      const lockReads = yield* Ref.make(0)
      const counting: FileSystem.FileSystem = {
        ...base,
        readFileString: (file: string) =>
          Effect.gen(function* () {
            if (manifestOf(file)) yield* Ref.update(manifestReads, count => count + 1)
            if (lockOf(file)) yield* Ref.update(lockReads, count => count + 1)
            return yield* base.readFileString(file)
          }),
      }
      const exit = yield* runCli(args).pipe(
        Effect.provideService(FileSystem.FileSystem, counting),
        Effect.provide(Layer.mergeAll(buffered.layer, environment(dirs), sinks)),
        Effect.exit,
      )

      const refusal = Exit.isFailure(exit)
        ? Option.match(Option.map(Cause.findErrorOption(exit.cause), cliErrors.renderError), {
            onNone: () => '',
            onSome: failure => `${failure.message}\n${failure.hint}`,
          })
        : ''
      return { manifestReads: yield* Ref.get(manifestReads), lockReads: yield* Ref.get(lockReads), refusal }
    }).pipe(Effect.provide(buffered.layer)),
  )

const live = (name: string, test: (dirs: Scratch) => Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  it.live(name, () => Effect.flatMap(scratch, test).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), 60_000)

describe('interactive commands read neither the manifest nor the plugin lock before dispatch', () => {
  live('notre repl -c --resume x is refused without either read', dirs =>
    Effect.gen(function* () {
      const ran = yield* run(dirs, ['repl', '-c', '--resume', 'x'])
      assert.include(ran.refusal, '-c and --resume both pick a thread')
      assert.strictEqual(ran.manifestReads, 0, 'the repl read the exposed manifest before dispatch')
      assert.strictEqual(ran.lockReads, 0, 'the repl ran the off-plugin lookup before dispatch')
    }),
  )

  live('bare notre -c --resume is refused without reading the manifest', dirs =>
    Effect.gen(function* () {
      // Flags alone: a bare word could be a flag's value or a command word, and only the whole tree tells them apart.
      const ran = yield* run(dirs, ['-c', '--resume'])
      assert.include(ran.refusal, '-c and --resume both pick a thread')
      assert.strictEqual(ran.manifestReads, 0, 'bare notre read the exposed manifest before dispatch')
    }),
  )

  live('notre tui --color mauve is refused without either read', dirs =>
    Effect.gen(function* () {
      const ran = yield* run(dirs, ['tui', '--color', 'mauve'])
      assert.include(ran.refusal, 'mauve')
      assert.strictEqual(ran.manifestReads, 0, 'the tui read the exposed manifest before dispatch')
      assert.strictEqual(ran.lockReads, 0, 'the tui ran the off-plugin lookup before dispatch')
    }),
  )

  live('a flag before the command words keeps them commands, not a prompt', dirs =>
    Effect.gen(function* () {
      // Built from the root command alone, `threads` became the prompt and `list` an unexpected argument.
      const ran = yield* run(dirs, ['--verbose', 'threads', 'list'])
      assert.notInclude(ran.refusal, 'Unexpected positional argument')
    }),
  )

  live('cli.defaultInterface is read from config.json without the runtime', dirs =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const env = { HOME: dirs.home, NOTRECODE_HOME: dirs.home }
      assert.strictEqual(yield* readDefaultInterface({ env }), 'repl', 'no config.json means the REPL')
      yield* fs.writeFileString(path.join(dirs.home, 'config.json'), '{"cli":{"defaultInterface":"tui"}}')
      assert.strictEqual(yield* readDefaultInterface({ env }), 'tui')
      yield* fs.writeFileString(path.join(dirs.home, 'config.json'), '{')
      assert.strictEqual(yield* readDefaultInterface({ env }), 'repl', 'an undecodable config.json means the REPL')
    }),
  )
})
