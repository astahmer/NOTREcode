import { Host, titleProcess } from '@notrecode/host'
import { type runsHostHeld, runsTakeHeld } from '@notrecode/runtime-contracts/held-runs'
import { Cause, Config, Effect, Exit, FileSystem, Option, Path, Record, Ref, Result, Scope } from 'effect'
import { ChildProcess, ChildProcessSpawner, CommandLine } from 'effect/process'
import { prepareDiagnostics } from './diagnostics-dir.ts'
import { longLived } from './long-lived.ts'
import { withCliRuntime } from './runtime.ts'
import { serveProgram } from './serve-successor.ts'

/** The hidden command a server starts in a run's own project (`command-table.ts`). */
const words = (runId: string) => ['server', 'drive-held', runId]

/**
 * Starts `notre server drive-held <runId>` in `project`, detached: a server that stops or restarts leaves the turn to
 * finish, and the process ends by itself. Answers its exit once it is started.
 */
const start = Effect.fn('held run start')(function* (options: { readonly home: string; readonly project: string; readonly runId: string }) {
  const host = yield* Host
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const log = path.join(options.home, 'logs', 'held-runs.log')
  yield* fs.makeDirectory(path.dirname(log), { recursive: true, mode: 0o700 })
  yield* prepareDiagnostics(options.home)
  const program = yield* serveProgram(options.home)
  const args = Result.getOrThrow(CommandLine.join(words(options.runId), { format: 'posix' }))
  const quotedLog = Result.getOrThrow(CommandLine.quote(log, { format: 'posix' }))
  const env = Record.filter(yield* host.env, (value): value is string => value !== undefined)
  // A server started from an agent's shell inherited that turn's project: this process acts on the run's.
  delete env['NOTRE_PROJECT']
  env['NOTRECODE_PROJECT'] = options.project
  env['NOTRECODE_HOME'] = options.home
  for (const key of ['NOTRECODE_PROFILE', 'NOTRECODE_SAFE']) {
    const value = yield* Config.option(Config.String(key)).pipe(Effect.orElseSucceed(() => Option.none<string>()))
    if (Option.isSome(value)) env[key] = value.value
  }
  const child = yield* spawner.spawn(
    ChildProcess.make(`exec ${program} ${args} >>${quotedLog} 2>&1`, {
      shell: '/bin/sh',
      cwd: options.project,
      env,
      extendEnv: false,
      detached: true,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      windowsHide: true,
    }),
  )
  yield* child.unref

  return child.exitCode
})

/**
 * What answers `runs.hostHeld` in `notre serve`: one process per held run, at most `limit` at once, none once this server
 * handed over. A process that ends without having taken its run is started again at the run's next check.
 */
const host = Effect.fn('held runs host')(function* (options: { readonly home: string; readonly draining: Ref.Ref<boolean> }) {
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>()
  const working = new Set<string>()

  return ({ runId, project, limit }: typeof runsHostHeld.input.Type): Effect.Effect<typeof runsHostHeld.output.Type> =>
    Effect.gen(function* () {
      if (working.has(runId)) return { outcome: 'started' as const }
      if (working.size >= limit || (yield* Ref.get(options.draining))) return { outcome: 'busy' as const }
      working.add(runId)
      const scope = yield* Scope.make()
      const over = Effect.andThen(
        Effect.sync(() => working.delete(runId)),
        Scope.close(scope, Exit.void),
      )
      const exit = yield* start({ home: options.home, project, runId }).pipe(Scope.provide(scope), Effect.exit)
      if (Exit.isFailure(exit)) {
        yield* over
        if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt
        yield* Effect.logWarning(`run ${runId} could not be started in its own project ${project}; it is tried again`, exit.cause)
        return { outcome: 'failed' as const }
      }
      yield* Effect.forkDetach(Effect.ensuring(Effect.ignore(exit.value), over))

      return { outcome: 'started' as const }
    }).pipe(Effect.uninterruptible, Effect.provide(services))
})

/** The process itself: drives that run with this project's settings, and what the run starts, then ends. */
const drive = (runId: string) =>
  withCliRuntime(
    ({ kernel }) =>
      Effect.gen(function* () {
        titleProcess(`notre held run ${runId}`)
        yield* kernel.invoke(runsTakeHeld, { runId })
      }),
    longLived,
  )

export const heldRuns = { host, drive }
