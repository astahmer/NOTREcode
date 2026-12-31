import { pendingCalls, type ReplCalls } from '@notrecode/agent-loop/cli/turn'
import { type ReplOptions, replLoop, superviseTriggers } from '@notrecode/cli-repl/loop'
import { type Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { titleProcess } from '@notrecode/host'
import type { Runtime, Secrets } from '@notrecode/runtime'
import { Config, Deferred, Effect, Exit, Option, Path, Stream } from 'effect'
import { commandTable } from '../command-table.ts'
import { cliErrors, type CliFailure } from '../errors.ts'
import type { GeneratedCall } from '../exposed/call.ts'
import { longLived } from '../long-lived.ts'
import { Output } from '../output.ts'
import { projectPath } from '../project.ts'
import { replShellCommands } from '../repl-shell.ts'
import type { CliRequirements } from '../runtime.ts'
import type { SharedRuntimeShape } from '../shared-runtime.ts'
import { installationHomeOf } from '@notrecode/runtime-contracts/cli-settings'

/** This process's kernel as the loop's calls: a failure reads as the CLI prints it, so the loop shows its hint. */
const replCallsOf = (kernel: KernelShape): ReplCalls => ({
  invoke: (operation, input) => kernel.invoke(operation, input).pipe(Effect.mapError(cliErrors.renderError)),
  stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.mapError(cliErrors.renderError)),
  invokeEncoded: (operationId, input) => kernel.invokeEncoded(operationId, input).pipe(Effect.mapError(cliErrors.renderError)),
  streamEncoded: (operationId, input) => kernel.streamEncoded(operationId, input).pipe(Stream.mapError(cliErrors.renderError)),
})

/**
 * `notre repl` in this process: this installation's kernel, runtime and project, with the loop of `@notrecode/cli-repl`. The thin
 * wiring (a connection to the shared server) is `shared-server/thin-repl.ts`; `cli.ts` picks between them.
 *
 * The loop starts *before* the boot and runs on `pendingCalls`: a prompt drawn first is a terminal that answers at once,
 * and the boot finishes behind it (the runtime lives as long as the loop, which is what `leaving` says). Nothing here
 * loads the runtime eagerly — both imports below are dynamic, so the process parses a prompt-sized graph and the runtime
 * chunk (the barrel, its plugins, the snapshot) is read only once a prompt is on screen or a call needs it. A boot that
 * fails is this command's failure, so the reason is printed instead of a prompt no keystroke can use.
 */
export const runRepl = (options: ReplOptions) =>
  Effect.scoped(
    Effect.gen(function* () {
      const repl = yield* inProcessRepl
      const loop = replLoop({
        calls: repl.calls,
        home: repl.home,
        project: repl.project,
        options,
        shell: { ...replShellCommands, slashFallback: repl.slashFallback, runGenerated: repl.runGenerated },
        onPromptShown: repl.start,
      }).pipe(Effect.ensuring(repl.leave))
      yield* Effect.raceFirst(loop, repl.failed)
    }),
  )

/**
 * This installation's runtime for a REPL loop, in the caller's scope: the calls and the `/command` fallback a loop runs on,
 * `start` (the boot, once, whoever asks first), `failed` (the boot's own failure) and `leave` (the loop is done, so the
 * runtime may close). `runRepl` runs its own loop on it; the thin REPL falls back to it, its prompt already drawn, when no
 * shared server attaches.
 */
export const inProcessRepl = Effect.gen(function* () {
  const scope = yield* Effect.scope
  const path = yield* Path.Path
  // Both are read without a boot: the loop draws its banner and its prompt before the runtime exists.
  const project = yield* projectPath
  const flags = {
    NOTRECODE_HOME: Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_HOME'))),
    HOME: Option.getOrUndefined(yield* Config.option(Config.String('HOME'))),
  }
  const home =
    installationHomeOf({ env: flags, path }) ??
    (yield* Effect.fail(
      cliErrors.failure('neither NOTRECODE_HOME nor HOME is set', 'Set NOTRECODE_HOME to the folder notrecode should keep its data in.', 'invalid_value'),
    ))
  // Only what a table command needs: the kernel, runtime and secrets arrive with the boot, not from here.
  const environment = yield* Effect.context<CliRequirements>()
  const booted = yield* Deferred.make<ReplCalls, CliFailure>()
  const shared = yield* Deferred.make<SharedRuntimeShape, CliFailure>()
  const leaving = yield* Deferred.make<void>()
  /** The boot's own failure, so the loop can end on it instead of waiting for a runtime that is not coming. */
  const failed = yield* Deferred.make<void, CliFailure>()

  /** `/runs list`, `/ops describe x`…: the table command, run in this REPL's runtime (no second boot, no recovery race). */
  const slashFallback = (words: ReadonlyArray<string>): Effect.Effect<void, never, CliRequirements> =>
    Effect.gen(function* () {
      const out = yield* Output
      const bootedRuntime = yield* Deferred.await(shared)
      const [first] = words
      const [{ generatedFor }, { exposedPlan }] = yield* Effect.all(
        [Effect.promise(() => import('../exposed/load.ts')), Effect.promise(() => import('../exposed/plan.ts'))] as const,
        { concurrency: 'unbounded' },
      )
      const generated = yield* generatedFor.current
      const entries = [...commandTable, ...exposedPlan.entries(generated.commands)].filter(candidate => candidate.hidden !== true)
      // The longest path the words start with (`/runs list` is not `/runs watch`), else any command of the group.
      const matched = entries
        .filter(candidate => candidate.path.split(' ').every((word, index) => words[index] === word))
        .toSorted((left, right) => right.path.length - left.path.length)[0]
      const entry = matched ?? entries.find(candidate => candidate.path.split(' ')[0] === first)
      if (entry === undefined) return yield* out.status(`unknown command /${words.join(' ')}; /help lists what you can run.`)
      if (entry.repl === false) return yield* out.status(`/${entry.path} cannot run inside the REPL; run \`notre ${entry.path}\` in another shell.`)
      const [{ runMain }, { SharedRuntime }] = yield* Effect.all(
        [Effect.promise(() => import('../cli.ts')), Effect.promise(() => import('../shared-runtime.ts'))] as const,
        { concurrency: 'unbounded' },
      )
      yield* runMain(words).pipe(Effect.asVoid, Effect.provideService(SharedRuntime, bootedRuntime))
    }).pipe(
      Effect.provide(environment),
      // The loop reports a failing command and goes on: the table command's exit code is not the REPL's.
      Effect.orElseSucceed(() => undefined),
    )

  /** A plugin's `/` command, as its generated command: in this REPL's runtime, answering the operation's output. */
  const runGenerated = (call: GeneratedCall): Effect.Effect<unknown, CliFailure, CliRequirements> =>
    Effect.gen(function* () {
      const bootedRuntime = yield* Deferred.await(shared)
      const [{ callGenerated }, { SharedRuntime }] = yield* Effect.all(
        [Effect.promise(() => import('../exposed/call.ts')), Effect.promise(() => import('../shared-runtime.ts'))] as const,
        { concurrency: 'unbounded' },
      )
      return yield* callGenerated(call).pipe(Effect.provideService(SharedRuntime, bootedRuntime))
    }).pipe(Effect.provide(environment))

  const boot = Effect.flatMap(
    Effect.promise(() => import('../runtime.ts')),
    runtime =>
      runtime.withCliRuntime(
        ({ kernel, runtime: bootedRuntime, project: bootedProject }) =>
          Effect.scoped(
            Effect.gen(function* () {
              // `notre` with nothing to run opens this loop: name it, so a process list shows a REPL and not a bare `notre`.
              titleProcess('notre repl')
              const context = yield* Effect.context<Kernel | Runtime | Secrets>()
              // A plugin reloaded while the REPL is open changes the generated commands; `/help` and `notre --help` see it.
              const { exposedManifest } = yield* Effect.promise(() => import('../exposed/manifest.ts'))
              yield* Effect.forkScoped(exposedManifest.follow(kernel))
              // Triggers fire while the REPL is open (`triggers.supervise`); one supervisor per process.
              yield* Effect.forkScoped(superviseTriggers(kernel))
              const services = { kernel, runtime: bootedRuntime, project: bootedProject }
              yield* Deferred.succeed(booted, replCallsOf(kernel))
              yield* Deferred.succeed(shared, { services, context, drivesRuns: true })
              // The runtime outlives the prompt and lives exactly as long as the loop that reads it.
              yield* Deferred.await(leaving)
            }),
          ),
        longLived,
      ),
  )

  /** Boots this installation's runtime and leaves it open for the loop; its failure is the REPL's to report. */
  const bootRecordingFailure = Effect.gen(function* () {
    const exit = yield* Effect.exit(boot)
    if (Exit.isFailure(exit)) yield* Deferred.failCause(failed, exit.cause)
  }).pipe(Effect.provideContext(environment))
  /** Starts the boot once, whoever asks first: the first prompt, or a call that comes before it (`-c`, `--resume <id>`). */
  const start = yield* Effect.cached(Effect.asVoid(Effect.forkIn(bootRecordingFailure, scope)))

  return {
    home,
    project,
    calls: pendingCalls(booted, start),
    slashFallback,
    runGenerated,
    start,
    failed: Deferred.await(failed),
    leave: Effect.asVoid(Deferred.succeed(leaving, undefined)),
  }
})
