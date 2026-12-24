// Enables Effect Schema's JIT compiler for this process (verification/bench/schema-compilers/README.md). It is the first import so it
// wins the race against every schema this process constructs; it must stay a static import of `start.ts` and must not
// move into a shared runtime, where it would land in the browser and workerd bundles, which forbid `new Function`.
import 'effect/schema/SchemaJITCompiler/enable'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import * as NodeStdio from '@effect/platform-node/NodeStdio'
import { Host, JjWidth, silenceWarnings } from '@notrecode/host'
import { BootTrace } from '@notrecode/kernel/boot-trace'
import { Cause, Config, Console, Context, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Scope, Stdio, Stream, Terminal } from 'effect'
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner'
import { BuildLease } from './build-lease.ts'
import { runMain } from './cli.ts'
import { errorCodes } from './errors.ts'
import { interruptLine } from './interrupt-line.ts'
import { stdioOutput } from './output.ts'

/**
 * The public API a plugin file may import (`@notrecode/kernel`, `effect`, …) is this process's own copies, written as
 * `node_modules` shims beside the plugin files before they load. The list loads on first use and never through a static
 * import: kept in the runtime instead, its `effect` namespace sits in the chunk graph of every client that boots a
 * runtime, and a thin terminal client must not carry the effect barrel (apps/cli/test/thin-import-graph.test.ts).
 */
const registerPluginApi = Effect.promise(async () => {
  const { registerPluginApiModules } = await import('@notrecode/runtime/plugin-api-registry')
  registerPluginApiModules(() => import('@notrecode/runtime/plugin-api-modules').then(modules => modules.pluginApiModules))
})

const variable = (name: string) =>
  Effect.gen(function* () {
    return Option.getOrElse(yield* Config.option(Config.String(name)), () => '')
  }).pipe(Effect.orElseSucceed(() => ''))

/**
 * Ctrl-C interrupts the command: an in-flight turn is interrupted through `agent.interrupt` and waited for (its
 * finalizer), then the process exits 130. The listener is gone after the first signal, so a second Ctrl-C gets Node's
 * default and leaves at once. The REPL reads keys in raw mode, so its Ctrl-C is a key press it handles itself. A command
 * whose turn went to this home's `notre serve` only detaches from it, and its first line says `detaching…` instead.
 *
 * `quiet` is a command a service manager stops (`notre serve`): no Ctrl-C prompt, since nobody typed it and stdin is not a
 * terminal under systemd.
 */
const interruptOnSignal = Effect.fn('interrupt on signal')(function* (command: Fiber.Fiber<number>, options: { readonly quiet: boolean }) {
  const host = yield* Host
  const interrupt = Effect.forkDetach(Fiber.interrupt(command))
  yield* Stream.merge(host.onSignal('SIGINT'), host.onSignal('SIGTERM')).pipe(
    Stream.take(1),
    Stream.runForEach(() => (options.quiet ? interrupt : Console.error(interruptLine.text()).pipe(Effect.andThen(interrupt)))),
  )
})

/**
 * Commands a service manager stops with SIGTERM/SIGINT: the stop is a successful shutdown, not an interrupt (130). Without
 * this, every `systemctl --user stop` and `restart` of `notre serve` exits 130 and systemd marks the unit failed (F4).
 */
const stopsOnSignal = (args: ReadonlyArray<string>): boolean => args[0] === 'serve' || (args[0] === 'server' && args[1] === 'run')

/** Everything before a command is dispatched. A failure here is a boot failure: the last-known-good fallback may run. */
const boot = Effect.gen(function* () {
  // Elapsed since this process started: everything before `start.ts` ran, which no effect of ours wraps.
  BootTrace.instant('pre-runtime')
  // node:sqlite emits an ExperimentalWarning on every call; a CLI must not print it.
  yield* silenceWarnings(warning => warning.name === 'ExperimentalWarning' && warning.message.includes('SQLite'))
  const stdio = yield* Stdio.Stdio
  const args = yield* stdio.args
  // A plugin file loaded later in this process imports notrecode's own packages: register them before any command runs.
  yield* registerPluginApi
  // Only the build `notre-lkg` started does any work here (it compares itself with the installation's data).
  if ((yield* variable('NOTRECODE_LKG_ID')) !== '')
    yield* Effect.flatMap(
      Effect.promise(() => import('./lkg/launcher.ts')),
      module => module.warnWhenDataIsNewer,
    )

  return {
    args,
    environment: {
      stdoutIsTerminal: yield* stdio.stdoutIsTerminal,
      noColor: (yield* variable('NO_COLOR')) !== '',
      dumbTerminal: (yield* variable('TERM')) === 'dumb',
    },
  }
})

const main = Effect.fn('cli main')(function* (onBootFailure: (error: unknown) => void) {
  const host = yield* Host
  const booted = yield* Effect.exit(BootTrace.phase('cli boot', boot))
  if (Exit.isFailure(booted)) return onBootFailure(Cause.squash(booted.cause))
  const command = yield* runMain(booted.value.args, { environment: booted.value.environment }).pipe(Effect.forkChild)
  // A process still running after a rebuild keeps importing its own build's chunks; the lease keeps them on disk.
  yield* BuildLease.hold({ build: globalThis.NOTRE_BUILD_ID, moduleUrl: import.meta.url, after: '10 seconds' }).pipe(Effect.forkScoped)
  // A service stop reaches the command as an interrupt either way; `stopsOnSignal` then reports it as success.
  const stops = stopsOnSignal(booted.value.args)
  yield* interruptOnSignal(command, { quiet: stops }).pipe(Effect.forkChild({ startImmediately: true }))
  /** The command itself, including the runtime boot it runs inside; the table above splits that boot up. */
  const exit = yield* BootTrace.phase('command dispatch', Fiber.await(command))
  const finish = (code: number) => Effect.andThen(BootTrace.enabled() ? Console.error(BootTrace.report()) : Effect.void, host.setExitCode(code))
  if (Exit.isSuccess(exit)) return yield* finish(exit.value)
  if (Cause.hasInterruptsOnly(exit.cause)) return yield* finish(stops ? 0 : errorCodes.cancelled)
  yield* Console.error(`error: ${Cause.pretty(exit.cause)}`)
  yield* finish(1)
}, Effect.scoped)

// Compose against the same platform interfaces without evaluating process or terminal code for a non-interactive read.
const childProcesses = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    const scope = yield* Effect.scope
    const spawner = yield* Effect.cached(
      Effect.flatMap(
        Effect.promise(() => import('@effect/platform-node/NodeChildProcessSpawner')),
        module => Layer.buildWithScope(module.layer, scope),
      ).pipe(Effect.provideContext(platform)),
    )

    // Every program the CLI and `notre serve` start passes here, so a jj from any plugin gets its width in one place.
    return ChildProcessSpawner.make(command =>
      Effect.flatMap(spawner, context => Context.get(context, ChildProcessSpawner.ChildProcessSpawner).spawn(JjWidth.set(command))),
    )
  }),
)

const terminal = Layer.effect(
  Terminal.Terminal,
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const service = yield* Effect.cached(
      Effect.flatMap(
        Effect.promise(() => import('@effect/platform-node/NodeTerminal')),
        module => module.make(),
      ).pipe(Scope.provide(scope)),
    )

    return Terminal.make({
      columns: Effect.flatMap(service, value => value.columns),
      rows: Effect.flatMap(service, value => value.rows),
      size: Effect.flatMap(service, value => value.size),
      readInput: Effect.flatMap(service, value => value.readInput),
      readLine: Effect.flatMap(service, value => value.readLine),
      display: text => Effect.flatMap(service, value => value.display(text)),
    })
  }),
)

/** Runs the CLI on the process's own stdio. `main.ts` loads this module lazily, so a load failure is a boot failure too. */
export const start = (options: { readonly onBootFailure: (error: unknown) => void; readonly bootTrace: boolean }) => {
  // Before the runtime exists: `pre-runtime` and the first rows are recorded by the work that follows.
  if (options.bootTrace) BootTrace.enable()
  const platform = Layer.mergeAll(childProcesses, terminal, stdioOutput).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, NodeStdio.layer)),
  )
  Effect.runFork(main(options.onBootFailure).pipe(Effect.provide(platform)))
}
