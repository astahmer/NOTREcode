import { Host, OwnEntry } from '@notrecode/host'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Clock, Duration, Effect, Exit, FileSystem, Path, Record, Schema, Semaphore } from 'effect'
import { ProcessControlFailure, ProcessesError, SupervisorUnavailable } from '../contracts.ts'
import { supervisorControl } from '../control.ts'
import { readLogTail } from '../log.ts'
import { type ProcessPaths, processPaths, type Registration, ShutdownResult, supervisorProtocol, type WireRequest } from '../protocol.ts'
import { supervisorBuild } from './build.ts'
import { supervisorEntry } from './entry.ts'

/** Every failure an operation can report; the wire carries them as JSON, decoded with this schema. */
type ProcessesFailure = typeof ProcessesError.Type

export interface SupervisorClientOptions {
  readonly home: string
  /** How long one control request may take. Default 10 s. */
  readonly requestTimeoutMs?: number | undefined
  /** How long a freshly spawned supervisor may take to answer its first ping. Default 15 s. */
  readonly spawnTimeoutMs?: number | undefined
  /** Overrides the spawned program, e.g. a built bundle instead of the TypeScript entry. */
  readonly command?: { readonly command: string; readonly args: ReadonlyArray<string> } | undefined
  /** How long a spawned supervisor with nothing running and no request waits before it stops. Default 10 min. */
  readonly idleExitMs?: number | undefined
  /**
   * The niceness the supervisor starts a thread-owned process at (`LaunchPriority`); null leaves it at the supervisor's
   * own. It travels as `--priority` so the spawn, in the supervisor, resolves the platform once.
   */
  readonly priority?: number | null | undefined
}

export interface SupervisorClient {
  readonly paths: ProcessPaths
  /**
   * Whether this build can start the supervisor at all: a source checkout runs `daemon.ts`, and the Node bundle or a
   * compiled `notre` re-enters its own entry as `__supervisor`. A build that is neither can talk to a supervisor another
   * process started but never create one.
   */
  readonly spawnable: boolean
  /** Answers only when a supervisor already runs for this home: the boot-time reattach, which never spawns. */
  readonly attach: Effect.Effect<boolean>
  /** How many processes a live supervisor runs for this home, `0` when none answers: never spawns one to ask. */
  readonly running: Effect.Effect<number>
  /** Stops every process and the supervisor, and answers only once the supervisor itself is gone. */
  readonly shutdown: (timeoutMs?: number) => Effect.Effect<{ readonly stopped: ReadonlyArray<string> }, ProcessesFailure>
  /**
   * One request, starting a supervisor first when none runs. `spawns` marks a request that starts a process (`start`,
   * `restart`): an older build's supervisor on this protocol still serves every other request, but not one that would run
   * new work on its old code.
   */
  readonly call: <A>(options: {
    readonly op: WireRequest['op']
    readonly input: unknown
    readonly output: Schema.Codec<A, unknown, never, never>
    readonly timeoutMs?: number | undefined
    readonly spawns?: boolean | undefined
  }) => Effect.Effect<A, ProcessesFailure>
}

const unresponsive = (paths: ProcessPaths, message: string) =>
  new SupervisorUnavailable({
    home: paths.home,
    message,
    hint: 'Check `supervisor.log` under NOTRECODE_HOME/processes. A killed supervisor can leave `supervisor.lock` / `supervisor.json` behind; the next call takes the slot over when their pid is gone.',
  })

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * The plugin's side of the supervisor: find it, or start it once, then exchange control files. A supervisor outlives
 * the kernel that spawned it, so a reload or a restart finds it through its registration instead of starting another.
 */
export const makeSupervisorClient = Effect.fn('supervisor client make')(function* (options: SupervisorClientOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const host = yield* Host
  const paths = processPaths(path, options.home)
  const control = supervisorControl(fs, paths)
  const gate = yield* Semaphore.make(1)
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000
  const spawnTimeoutMs = options.spawnTimeoutMs ?? 15_000
  const idleExit = options.idleExitMs === undefined ? [] : ['--idle-exit-ms', String(options.idleExitMs)]
  const priority = options.priority === null || options.priority === undefined ? [] : ['--priority', String(options.priority)]

  const daemonFile = yield* path
    .fromFileUrl(new URL('./daemon.ts', import.meta.url))
    .pipe(Effect.mapError(error => unresponsive(paths, `could not locate the supervisor entry: ${error.message}`)))
  // Dogfooding F17: a bundled `notre` has no `daemon.ts` next to its chunks, so it re-enters its own entry
  // (`node dist/notre.mjs __supervisor`), the same way a compiled binary (its script lives in `$bunfs`) runs its own.
  // An installation that passes `command` runs that instead. Anything else cannot start a supervisor: a read answers
  // the empty state and a start refuses (see `spawnDaemon`).
  const entry =
    options.command ??
    supervisorEntry({
      daemonExists: yield* fs.exists(daemonFile).pipe(Effect.orElseSucceed(() => false)),
      daemonFile,
      execPath: host.execPath,
      script: yield* OwnEntry.of(host.script),
    })
  const spawnable = entry !== undefined
  const build = yield* Effect.cached(supervisorBuild.pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path)))
  /** Runs this build's code: the protocol and the build both match. */
  const current = (registration: Registration) => Effect.map(build, own => registration.protocol === supervisorProtocol && registration.build === own)
  /** The older build's supervisor this client keeps using for requests that start nothing, so a keystroke skips the ping. */
  const kept = { pid: 0 }

  const answered = (timeoutMs: number) => Effect.map(control.ping(timeoutMs), ping => ping !== undefined)

  const waitForAnswer = (deadline: number): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (yield* answered(500)) return true
      if ((yield* Clock.currentTimeMillis) >= deadline) return false
      yield* Effect.sleep(Duration.millis(50))
      return yield* waitForAnswer(deadline)
    })

  const spawnDaemon: Effect.Effect<void, SupervisorUnavailable> = Effect.gen(function* () {
    yield* Effect.forEach([paths.root, paths.control, paths.logs], directory => fs.makeDirectory(directory, { recursive: true }), { discard: true }).pipe(
      Effect.mapError(error => unresponsive(paths, `could not create ${paths.root}: ${error.message}`)),
    )
    // Dogfooding F17: an entry this build cannot run made `notre ps` wait 15 s for a process that could never start, then
    // pointed at a `supervisor.log` nobody wrote. Refuse at once, and say what does work.
    if (entry === undefined)
      return yield* new SupervisorUnavailable({
        home: paths.home,
        message: `this build has no supervisor entry (${daemonFile} does not exist, and this process runs no .mjs script to re-enter)`,
        hint: 'Run `notre processes start` from a source checkout (`node apps/cli/src/main.ts processes start …`), from the Node bundle (`node dist/notre.mjs processes start …`), or pass `processesPlugin({ command })` pointing at a built supervisor entry. `processes list` answers the empty table here.',
      })
    const started = yield* Effect.exit(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(entry.command, [...entry.args, '--home', paths.home, ...idleExit, ...priority], {
              cwd: paths.root,
              extendEnv: true,
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'ignore',
              detached: true,
              windowsHide: true,
            }),
          )
          const deadline = (yield* Clock.currentTimeMillis) + spawnTimeoutMs
          const race = yield* Effect.raceFirst(
            waitForAnswer(deadline).pipe(Effect.map(ready => ({ _tag: 'Answer' as const, ready }))),
            handle.exitCode.pipe(
              Effect.map(code => ({ _tag: 'Exited' as const, code: Number(code) })),
              Effect.orElseSucceed(() => ({ _tag: 'Exited' as const, code: null })),
            ),
          )
          const alive = race._tag === 'Answer' ? race.ready : yield* answered(500)
          if (!alive) return false
          // The supervisor must outlive this scope and this kernel: `unref` is what keeps the spawner's release from
          // terminating its process group when the scope closes.
          yield* handle.unref

          return true
        }),
      ),
    )
    if (Exit.isFailure(started)) return yield* unresponsive(paths, `could not start the supervisor: ${messageOf(started.cause)}`)
    if (!started.value) {
      const logged = yield* fs.exists(paths.daemonLog).pipe(Effect.orElseSucceed(() => false))
      const tail = logged
        ? yield* readLogTail(fs, paths.daemonLog, 20).pipe(
            Effect.map(window => window.text),
            Effect.orElseSucceed(() => ''),
          )
        : ''
      const message = `the supervisor did not answer within ${spawnTimeoutMs} ms${tail === '' ? '' : ` (last lines: ${tail.trim().split('\n').slice(-3).join(' | ')})`}`
      if (logged) return yield* unresponsive(paths, message)
      return yield* new SupervisorUnavailable({
        home: paths.home,
        message: `${message}, and it wrote no ${paths.daemonLog}: it exited before logging`,
        hint: `Run the entry by hand to see why: \`${entry.command} ${[...entry.args, '--home', paths.home, ...idleExit].join(' ')}\`.`,
      })
    }
    return yield* Effect.void
  })

  /**
   * A live supervisor another build started holds the lock, so a spawned one cannot take over (dogfood 2026-12-05
   * d-web #1). It is this home's own supervisor, so it is replaced, not reported: one that runs nothing is stopped
   * through the `ping` and `shutdown` requests every protocol shares, and the caller starts a current one. One that
   * still runs processes is not stopped behind a person's back — their dev servers and shells would end mid-work. On
   * the same protocol its answers still decode, so it keeps serving what it runs (`kept`), and only a request that would
   * start new work on its old code is refused; on another protocol every request is. A refusal names how many it runs
   * and the one action that replaces it, which the process rows and the terminal offer as a button (`outdated`).
   * Answers `true` when the caller should go on with the supervisor that runs.
   */
  const replaceOtherBuild = (registration: Registration | undefined, spawns: boolean): Effect.Effect<boolean, ProcessesFailure> =>
    Effect.gen(function* () {
      if (registration === undefined || !(yield* host.isAlive(registration.pid))) return false
      const running = (yield* control.ping(750))?.running
      if (running === 0) {
        yield* exchange({ op: 'shutdown', input: {}, output: ShutdownResult, timeoutMs: requestTimeoutMs })
        const deadline = (yield* Clock.currentTimeMillis) + requestTimeoutMs
        if (yield* awaitSupervisorGone(registration.pid, deadline)) return false
      }
      const sameProtocol = registration.protocol === supervisorProtocol
      if (sameProtocol && running !== undefined && !spawns) {
        kept.pid = registration.pid
        return true
      }
      const what = running === undefined ? 'does not answer' : `runs ${running} process${running === 1 ? '' : 'es'}`
      const which = sameProtocol
        ? `build ${registration.build ?? 'unrecorded'}; this build is ${yield* build}, so a new process would run older code`
        : `protocol ${registration.protocol}; this build speaks protocol ${supervisorProtocol}`
      return yield* new SupervisorUnavailable({
        home: paths.home,
        message: `a supervisor from an older notrecode build ${what} for this home (pid ${registration.pid}, ${which})`,
        hint: 'Restart the supervisor: `notre processes shutdown --yes` stops it and what it runs, and the next terminal, preview or process call starts a current one.',
        outdated: { pid: registration.pid, protocol: registration.protocol, build: registration.build ?? null, running: running ?? null },
      })
    })

  const ensure = (spawns: boolean): Effect.Effect<void, ProcessesFailure> =>
    Effect.gen(function* () {
      const registration = yield* control.registration
      if (registration !== undefined && !spawns && registration.pid === kept.pid && (yield* host.isAlive(kept.pid))) return
      if (registration !== undefined && (yield* current(registration)) && (yield* answered(750))) return
      yield* gate.withPermit(
        Effect.gen(function* () {
          const latest = yield* control.registration
          const latestCurrent = latest !== undefined && (yield* current(latest))
          if (latestCurrent && (yield* answered(750))) return
          if (!latestCurrent && (yield* replaceOtherBuild(latest, spawns))) return
          yield* spawnDaemon
        }),
      )
    })

  const decodeFailure = (operation: string, encoded: string | undefined): Effect.Effect<never, ProcessesFailure> => {
    if (encoded === undefined)
      return Effect.fail(
        new ProcessControlFailure({
          operation,
          message: 'the supervisor reported a failure without details',
          hint: 'Retry; `supervisor.log` under NOTRECODE_HOME/processes has the details.',
        }),
      )
    return Schema.decodeUnknownEffect(Schema.fromJsonString(ProcessesError))(encoded).pipe(
      Effect.mapError(
        error =>
          new ProcessControlFailure({
            operation,
            message: `could not decode the supervisor failure: ${error.message}`,
            hint: 'The plugin and the running supervisor are different versions. Run `notre processes shutdown`, then retry.',
          }),
      ),
      Effect.flatMap(error => Effect.fail(error)),
    )
  }

  /** One request to whichever supervisor is registered, never starting one. */
  const exchange: SupervisorClient['call'] = request =>
    Effect.gen(function* () {
      const response = yield* control.exchange({ op: request.op, input: request.input }, { timeoutMs: request.timeoutMs ?? requestTimeoutMs })
      if (!response.ok) return yield* decodeFailure(request.op, response.error)
      if (response.value === undefined)
        return yield* new ProcessControlFailure({
          operation: request.op,
          message: 'the supervisor answered without a value',
          hint: 'Retry; `supervisor.log` under NOTRECODE_HOME/processes has the details.',
        })
      return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(request.output))(response.value).pipe(
        Effect.mapError(
          error =>
            new ProcessControlFailure({
              operation: request.op,
              message: `could not decode the supervisor answer: ${error.message}`,
              hint: 'The plugin and the running supervisor are different versions. Run `notre processes shutdown`, then retry.',
            }),
        ),
      )
    })

  const call: SupervisorClient['call'] = request => Effect.andThen(ensure(request.spawns === true), exchange(request))

  /** `true` once the supervisor that owned `supervisorPid` released its registration and lock and its process is gone. */
  const supervisorGone = (supervisorPid: number): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const registration = yield* control.registration
      const locked = yield* control.lockedPid

      return (
        (registration === undefined || registration.pid !== supervisorPid) &&
        (locked === undefined || locked !== supervisorPid) &&
        !(yield* host.isAlive(supervisorPid))
      )
    })

  const awaitSupervisorGone = (supervisorPid: number, deadline: number): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (yield* supervisorGone(supervisorPid)) return true
      if ((yield* Clock.currentTimeMillis) >= deadline) return false
      yield* Effect.sleep(Duration.millis(10))
      return yield* awaitSupervisorGone(supervisorPid, deadline)
    })

  /**
   * Stops every process and the supervisor. The shutdown answer says the processes are gone, but the supervisor
   * removes its registration and releases its lock in the finalizers that run after writing that answer: a caller
   * that returns there can still find a live supervisor, and a start that follows races the supervisor it just shut
   * down. Wait for the process itself, so `processes.shutdown` means what it says.
   */
  const shutdown: SupervisorClient['shutdown'] = (timeoutMs = requestTimeoutMs) =>
    Effect.gen(function* () {
      const registered = yield* control.registration
      // Nothing to stop when no supervisor is registered, or the one that is has already exited: never start one to stop it.
      if (registered === undefined || !(yield* host.isAlive(registered.pid))) return { stopped: [] }
      // A supervisor another build started is stopped as it is, not through `ensure`, which refuses to talk to it.
      const request = { op: 'shutdown' as const, input: {}, output: ShutdownResult, timeoutMs }
      const result = yield* (yield* current(registered)) ? call(request) : exchange(request)
      const deadline = (yield* Clock.currentTimeMillis) + requestTimeoutMs
      if (yield* awaitSupervisorGone(registered.pid, deadline)) return result
      return yield* new ProcessControlFailure({
        operation: 'shutdown',
        message: `the supervisor answered shutdown but was still running after ${requestTimeoutMs} ms`,
        hint: 'Check `supervisor.log` under NOTRECODE_HOME/processes for a finalizer that does not finish; `notre processes list` reattaches to it, or starts a fresh supervisor.',
      })
    })

  return {
    paths,
    spawnable,
    // An older build's supervisor on this protocol still answers what it runs, so it counts for both.
    attach: Effect.gen(function* () {
      const registration = yield* control.registration
      if (registration === undefined || registration.protocol !== supervisorProtocol) return false
      return yield* answered(750)
    }).pipe(Effect.orElseSucceed(() => false)),
    running: Effect.gen(function* () {
      const registration = yield* control.registration

      if (registration === undefined || registration.protocol !== supervisorProtocol) return 0
      return (yield* control.ping(750))?.running ?? 0
    }).pipe(Effect.orElseSucceed(() => 0)),
    shutdown,
    call,
  } satisfies SupervisorClient
})

/** Named ports become `NOTRECODE_PORT_<NAME>` in the child's environment, so a workspace recipe's allocation reaches it. */
export const portEnvironment = (ports: Record.ReadonlyRecord<string, number>): Record.ReadonlyRecord<string, string> =>
  Record.mapEntries(ports, (port, name) => [`NOTRECODE_PORT_${name.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}`, String(port)])
