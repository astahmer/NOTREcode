import * as NodeServices from '@effect/platform-node/NodeServices'
import type { CliBoot, CliMainResult, CliResult, CliRunOptions, CliStream } from '@notrecode/cli-testing'
import { recordingClock } from '@notrecode/cli-testing/clock'
import { registerCliBoot } from '@notrecode/cli-testing/registry'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'
import { bootScope } from '@notrecode/runtime/boot-scope'
import { registerPluginApiModules } from '@notrecode/runtime/plugin-api-registry'
import { Cause, Clock, ConfigProvider, Effect, Exit, Fiber, Layer, Option, Queue, Ref, type Scope, Stdio, Stream, Terminal } from 'effect'
import { runCli, runMain } from '../src/cli.ts'
import { cliErrors } from '../src/errors.ts'
import { generatedTable, type Manifest, manifestFile } from '../src/exposed/manifest-file.ts'
import { pluginState } from '../src/exposed/plugin-state.ts'
import { bufferedOutput, Output, type OutputShape } from '../src/output.ts'
import { ProfileBuiltins } from '../src/runtime.ts'
import { ProcessOwnership } from '../src/serve-exit.ts'
import { uncounted } from './uncounted-boots.ts'

/**
 * What `start.ts` does before any command runs: a plugin file resolves its imports through the shims written beside it,
 * and those shims re-export this process's copies. The harness drives `runCli`/`runMain` directly, bypassing `start.ts`,
 * so it registers the same module list; without it an installed plugin loads only when notrecode's packages happen to
 * resolve from a `node_modules` above it — true in the monorepo, not on a CI runner's install.
 */
registerPluginApiModules(() => import('@notrecode/runtime/plugin-api-modules').then(modules => modules.pluginApiModules))

/**
 * The command table of a boot that left plugins out, with the commands of those that are on. Without them such a command
 * is "unknown" to the next `notre` of the same home; with them it boots, reaches the plugin the boot left out, and the
 * test fails naming it. The boot sets go: read from a partial boot, they would leave out a guard without a word.
 */
const withLeftOutCommands = Effect.fn('with left out commands')(function* (manifest: Manifest) {
  const listed = new Set(manifest.operations.map(each => each.operation))
  const { builtinOperations } = yield* Effect.promise(() => import('../src/exposed/builtin-operations.gen.ts'))
  const { builtinContributors } = yield* Effect.promise(() => import('../src/exposed/builtin-boot-sets.gen.ts'))
  const missing = builtinOperations.filter(each => !listed.has(each.operation))
  const plugins = [...new Set(missing.flatMap(each => (each.origin === undefined ? [] : [each.origin.plugin])))]
  const states = yield* Effect.forEach(plugins, plugin => Effect.map(pluginState(plugin), ({ state }) => [plugin, state] as const), { concurrency: 8 })
  const on = new Set(states.filter(([, state]) => state === 'absent' || state === 'enabled').map(([plugin]) => plugin))
  const leftOut = missing.filter(each => each.origin !== undefined && on.has(each.origin.plugin))
  if (leftOut.length === 0) return manifest
  if (yield* manifestFile.snapshotIsTheTable(true)) return { ...manifest, operations: builtinOperations, contributors: builtinContributors }

  return { ...manifest, operations: manifestFile.unnarrowed([...manifest.operations, ...leftOut]), contributors: {} }
})

/**
 * A unit test reads the generated command table, as the shipped CLI does: a source run boots every built-in to write a
 * table of its own in each new home. `node --run regen -- --check` proves the table current. The full run on main
 * (`NOTRECODE_TEST_BOOT=full`) leaves this off, so both paths are tested.
 */
if (bootScope.choose !== undefined) {
  generatedTable.trusted = true
  generatedTable.complete = manifest => withLeftOutCommands(manifest)
}

/**
 * In-process tests that run `notre serve` want a quiet server, not a development watcher on the checkout they share:
 * hot is the default from a source checkout now, so `--no-hot` is appended unless the test named `--hot`/`--no-hot`, asked
 * for help, or runs `serve install`. The hot reload tests spawn the real process (served-hot-reload-harness) or pass
 * `--hot` themselves.
 */
const withoutHotDefault = (args: ReadonlyArray<string>): ReadonlyArray<string> => {
  const serveAt = args.indexOf('serve')
  if (serveAt === -1 || serveAt > 2) return args
  const prefix = args.slice(0, serveAt)
  if (!prefix.every((arg, index) => arg === '--safe' || arg.startsWith('--profile') || prefix[index - 1] === '--profile')) return args
  const rest = args.slice(serveAt + 1)
  if (rest[0] === 'install' || rest.some(arg => ['--hot', '--no-hot', '--help', '-h', '--version'].includes(arg))) return args
  return [...args, '--no-hot']
}

/**
 * A line-mode terminal fed from a list: `readLine` returns each line, then fails like a closed stdin. `live` turns it
 * into a queue the test writes to, for a command that asks while it runs (a help session's y / a / n and its stop key).
 */
const scriptedTerminal = (lines: ReadonlyArray<string>, keepOpen = false, live?: Queue.Queue<string, Terminal.QuitError>, columns = 80) =>
  Layer.effect(
    Terminal.Terminal,
    Effect.gen(function* () {
      const queue = live ?? (yield* Queue.unbounded<string, Terminal.QuitError>())
      if (live === undefined) {
        for (const line of lines) yield* Queue.offer(queue, line)
        if (!keepOpen) yield* Queue.fail(queue, new Terminal.QuitError({}))
      }

      return Terminal.make({
        columns: Effect.succeed(columns),
        rows: Effect.succeed(24),
        size: Effect.die('not a terminal'),
        readInput: Effect.die('not a terminal'),
        readLine: Queue.take(queue),
        display: () => Effect.void,
      })
    }),
  )

/** What `start.ts` provides, and nothing more (no HTTP client), so a test sees what the binary sees. */
const environment = (options: CliRunOptions) =>
  Layer.mergeAll(
    NodeServices.layer,
    // The test runner hosts these commands in its own process: a `notre serve` that stopped cleanly must never force-exit it.
    Layer.succeed(ProcessOwnership, { owned: false }),
    ConfigProvider.layer(
      ConfigProvider.fromEnv({
        env: {
          HOME: options.home,
          NOTRECODE_HOME: options.home,
          NOTRECODE_PROJECT: options.project,
          // These tests drive one command in this process, so they pin the in-process path: a REPL would otherwise attach
          // to a shared daemon and boot a second runtime. The thin path is a spawned-process system test
          // (`thin-repl.system.test.ts`), and a test that wants it passes `NOTRECODE_SHARED_SERVER: 'auto'` itself.
          NOTRECODE_SHARED_SERVER: 'off',
          ...options.env,
        },
      }),
    ),
    Stdio.layerTest({
      stdin: Stream.make(new TextEncoder().encode(options.stdin ?? '')),
      stdinIsTerminal: Effect.succeed(options.terminal ?? false),
      stdoutIsTerminal: Effect.succeed(options.terminal ?? false),
    }),
    scriptedTerminal(options.lines ?? [], options.keepOpen ?? false, options.input, options.columns),
    options.builtins === undefined ? Layer.empty : Layer.succeed(ProfileBuiltins, options.builtins),
    // A recording is compared line for line: its wall clock is the recording's, not how long the machine took.
    (options.env?.NOTRECODE_SCREENSHOTS ?? process?.env.NOTRECODE_SCREENSHOTS) === '1' ? Layer.succeed(Clock.Clock, recordingClock()) : Layer.empty,
  )

/** Drives the real CLI in-process: the same `runMain` the binary uses, with a temp home and a buffered output. */
const runCliIn = (options: CliRunOptions): Effect.Effect<CliResult> =>
  Effect.gen(function* () {
    const buffered = yield* bufferedOutput
    const layer = Layer.mergeAll(buffered.layer, environment(options))
    // A defect or an interruption is a failure too: the binary exits non-zero for both.
    const failure = yield* Effect.exit(runCli(withoutHotDefault(options.args))).pipe(
      Effect.map(exit =>
        Exit.isSuccess(exit)
          ? undefined
          : Option.getOrElse(Option.map(Cause.findErrorOption(exit.cause), cliErrors.renderError), () =>
              cliErrors.failure(
                Cause.pretty(exit.cause),
                'unexpected: a defect or an interruption',
                Cause.hasInterruptsOnly(exit.cause) ? 'cancelled' : 'operation_failed',
              ),
            ),
      ),
      Effect.provide(layer),
    )

    const exitCode = failure === undefined ? 0 : cliErrors.exitCodeOf(failure)
    return {
      output: yield* buffered.text,
      stdout: yield* buffered.stdout,
      stderr: yield* buffered.stderr,
      failure,
      success: failure === undefined,
      exitCode,
    }
  })

/**
 * Starts a long-running command (a tail, a watch) in the background of the caller's scope. The test reads its stdout
 * line by line, acts in between (posts a message), and stops it: signals, never timers.
 */
const startCli = (options: CliRunOptions): Effect.Effect<CliStream, never, Scope.Scope> =>
  Effect.gen(function* () {
    const lines = yield* Queue.unbounded<string>()
    const input = yield* Queue.unbounded<string, Terminal.QuitError>()
    const stderr = yield* Ref.make('')
    const partial = yield* Ref.make('')
    const write = (text: string) =>
      Effect.gen(function* () {
        const [complete, rest] = splitLines((yield* Ref.get(partial)) + text)
        yield* Ref.set(partial, rest)
        yield* Queue.offerAll(lines, complete)
      })
    const output: OutputShape = {
      write,
      line: text => write(`${text ?? ''}\n`),
      status: text => Ref.update(stderr, current => `${current}${text ?? ''}\n`),
      diagnostic: text => Ref.update(stderr, current => current + text),
    }
    const fiber = yield* Effect.forkScoped(
      Effect.exit(runCli(withoutHotDefault(options.args))).pipe(
        Effect.provide(Layer.mergeAll(Layer.succeed(Output, output), environment({ ...options, input }))),
      ),
    )

    return {
      nextLine: Queue.take(lines),
      send: line => Queue.offer(input, line),
      closeInput: Effect.asVoid(Queue.fail(input, new Terminal.QuitError({}))),
      stderr: Ref.get(stderr),
      done: Fiber.join(fiber).pipe(Effect.asVoid),
      stop: Fiber.interrupt(fiber).pipe(
        Effect.andThen(Ref.get(stderr)),
        Effect.map(text => ({ stderr: text })),
      ),
    }
  })

const splitLines = (text: string): readonly [ReadonlyArray<string>, string] => {
  const parts = text.split('\n')
  return [parts.slice(0, -1), parts.at(-1) ?? '']
}

/** Like `runCliIn`, but through `runMain`: the rendered error (envelope or `error:`/`hint:`) and the exit code. */
const runMainIn = (options: CliRunOptions): Effect.Effect<CliMainResult> =>
  Effect.gen(function* () {
    const buffered = yield* bufferedOutput
    const exitCode = yield* runMain(withoutHotDefault(options.args)).pipe(Effect.provide(Layer.mergeAll(buffered.layer, environment(options))))

    return { exitCode, stdout: yield* buffered.stdout, stderr: yield* buffered.stderr, output: yield* buffered.text }
  })

/**
 * One scripted turn, because it reaches the most modules. It checks nothing: a start that fails here fails again, with
 * its own message, in the cases. It runs once per worker, so what it calls is not counted as used by the file that
 * happened to come first.
 */
const firstStart = Effect.gen(function* () {
  const dirs = yield* scratch
  const env = yield* withScript(dirs, [{ text: ['Loaded.'] }])
  yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat', 'new', 'load the runtime', '--yes', '--json'], env })
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie, uncounted)

/**
 * The boot this checkout hands `@notrecode/cli-testing`: a plugin's `test/` imports the contract, and the first
 * boot loads this module by path. It is not imported statically by anything, which is the point (knip.jsonc lists it as
 * an entry): the app keeps its own assembly, and no package depends on it.
 */
registerCliBoot({ runCliIn, runMainIn, startCli, firstStart } satisfies CliBoot)
