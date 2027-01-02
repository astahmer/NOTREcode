import { contribute, type Contribution, type EachContribution } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { invoke } from '@notrecode/kernel/kernel-service'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Cause, Clock, Duration, Effect, FileSystem, Option, Path, Queue, Schema, Stream } from 'effect'
import {
  Process,
  processesCount,
  processesFollow,
  processesInput,
  processesList,
  processesPrepare,
  processesGuardAcquire,
  processesGuardRelease,
  processesLimits,
  processesLogs,
  processesResize,
  processesRestart,
  processesRunning,
  processesReplaceIdle,
  processesStart,
  processesStop,
  processesWatch,
  type ProcessLogEvent,
  type ProcessesError as ProcessesFailure,
  type processStatuses,
  ProcessLimitReached,
  ProcessStartFailed,
  type RestartPolicy,
  type TerminalSize,
} from './contracts.ts'
import { scanOsc } from '@notrecode/inbox/osc'
import { leftoversDisown, leftoversOwn, ownerOf } from '@notrecode/leftovers'
import type { Attention } from './attention.ts'
import type { SpawnGuard } from './guard.ts'
import type { GuardAcquireResult } from './limits.ts'
import { readLogFrom, readLogTail } from './log.ts'
import { heldTable } from './held-table.ts'
import { countRunning } from './running.ts'
import { threadFactsContribution } from './thread-facts.ts'
import { movableScratchContributions } from './movable-scratch.ts'
import { processPaths } from './protocol.ts'
import { portEnvironment, type SupervisorClient } from './supervisor/client.ts'
import { tableReads } from './table-mark.ts'

type ProcessStatus = (typeof processStatuses)[number]

const defaultTail = 200
const defaultStopGraceMs = 5_000
/** A start waits for the child to report its pid, longer than a plain control request. */
const startTimeoutMs = 30_000

const terminal = (status: ProcessStatus): boolean =>
  status === 'exited' || status === 'failed' || status === 'stopped' || status === 'orphaned' || status === 'lost'

const startFailed = (request: { readonly name: string; readonly command: string }, message: string) =>
  new ProcessStartFailed({
    name: request.name,
    command: request.command,
    message,
    hint: "Pass `cwd` as an existing folder, or omit it to use the thread's workspace root. `notre processes list` shows what already runs.",
  })

export interface ProcessDependencies {
  readonly client: SupervisorClient
  /** Installation home a process starts in when its thread has no workspace root (a home with no project). */
  readonly home: string
  /** How often `processes.follow` asks the supervisor and the log for changes. Default 100 ms. */
  readonly followPollMs: number
  /** Records who started a process, so its terminal notifications reach them. Absent: notifications are only stripped. */
  readonly attention?: Attention | undefined
  /** Where a moved process's declarations live: `<home>/processes/scratch`. */
  readonly scratchDirectory: string
  /** The per-command spawn guard shared by supervised starts and the shell/LSP callers. */
  readonly guard: SpawnGuard
}

/** How often `processes.watch` looks whether the supervisor changed its table without a call from this kernel. */
const watchEvery = Duration.seconds(2)

const byteLength = (text: string) => new TextEncoder().encode(text).length

/** Displayed output never carries notification escapes (OSC 9/99/777); the attention scan turns them into inbox rows. */
const withoutEscapes = (text: string) => scanOsc(text)

/**
 * The `processes.*` implementations: each one resolves what the supervisor needs (cwd, port environment), then talks to
 * the supervisor. Logs are read straight from the file the supervisor appends to, so a follow costs one small read.
 */
export const processContributions = Effect.fn('process contributions')(function* ({
  client,
  home,
  followPollMs,
  attention,
  scratchDirectory,
  guard,
}: ProcessDependencies) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const get = (name: string) => client.call({ op: 'get', input: { name }, output: Process })

  // The supervisor is another process: its own exits and restarts reach this kernel only through its table. Its database
  // file is no signal (FSEvents drops later WAL writes), so the kernel looks at the mark the supervisor leaves, reads the
  // table when that moved, and a client hears only a change.
  const mark = fs.readFileString(processPaths(path, home).mark).pipe(Effect.orElseSucceed((): string | undefined => undefined))
  // A build that cannot start the supervisor (a compiled `notre` has no `daemon.ts` beside its bundle) owns no processes:
  // the read answers the empty table instead of failing. A supervisor another process started for this home (a source
  // checkout, `plugins/processes` README Open 1) is still read.
  const table = Effect.gen(function* () {
    if (!client.spawnable && !(yield* client.attach)) return []
    return yield* client.call({ op: 'list', input: {}, output: Schema.Array(Process) })
  })
  const cachedTable = heldTable({ mark, table })
  const counts = Effect.map(cachedTable, countRunning)
  const recorded = tableReads({ mark, every: watchEvery }).pipe(
    Stream.mapEffect(() => invoke(processesList, {})),
    Stream.map(all => all.map(each => `${each.name} ${each.status} ${each.pid} ${each.restarts}`).join('\n')),
    Stream.changes,
    Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, at => ({ at }))),
  )

  const resolveCwd = (request: { readonly name: string; readonly command: string; readonly cwd?: string | undefined; readonly thread?: string | undefined }) =>
    Effect.gen(function* () {
      if (request.cwd !== undefined) {
        const absolute = path.resolve(request.cwd)
        const info = yield* fs.stat(absolute).pipe(Effect.mapError(() => startFailed(request, `the working folder ${absolute} does not exist`)))
        if (info.type !== 'Directory') return yield* startFailed(request, `${absolute} is not a folder`)
        return absolute
      }

      // A thread with no workspace, in an installation with no project (a home), has no workspace root to name: the
      // installation home is the one directory a process still has; workspace.root says so by dying, not by failing.
      const invocation = yield* CurrentInvocation
      // A named thread's own folder, whatever project the caller has open: the process belongs to that thread.
      const scope = request.thread === undefined ? invocation.scope : { thread: request.thread }
      const root = yield* invoke(workspaceRoot, {}).pipe(
        withInvocation({ ...invocation, scope }),
        Effect.map(found => found.root),
        Effect.catchCause(() => Effect.succeed(home)),
      )

      return path.resolve(root)
    })

  /** Snapshot or resume, then poll the record and the log file until the process reaches a terminal status. */
  const follow = (input: {
    readonly name: string
    readonly tail?: number | undefined
    readonly from?: number | undefined
  }): Stream.Stream<ProcessLogEvent, ProcessesFailure> =>
    Stream.scoped(
      Stream.unwrap(
        Effect.gen(function* () {
          // The poller waits when the watcher lags; the cursor makes the wait lossless.
          const queue = yield* Queue.bounded<ProcessLogEvent, ProcessesFailure | Cause.Done>(64)
          const initial = yield* get(input.name)
          const state = { cursor: input.from ?? 0, last: initial }
          if (input.from === undefined) {
            const window = yield* readLogTail(fs, initial.log, input.tail ?? defaultTail)
            const scanned = withoutEscapes(window.text)
            // An escape still being written is read again with the rest of it.
            state.cursor = window.cursor - byteLength(scanned.pending)
            yield* Queue.offer(queue, { _tag: 'Snapshot', process: initial, text: scanned.text, cursor: state.cursor })
          } else {
            yield* Queue.offer(queue, { _tag: 'Status', process: initial })
          }
          const loop: Effect.Effect<void, ProcessesFailure> = Effect.gen(function* () {
            const current = yield* get(input.name)
            if (current.status !== state.last.status || current.pid !== state.last.pid) {
              state.last = current
              yield* Queue.offer(queue, { _tag: 'Status', process: current })
            }
            const chunk = yield* readLogFrom(fs, current.log, state.cursor)
            if (chunk !== undefined) {
              const scanned = withoutEscapes(chunk.text)
              const cursor = chunk.cursor - byteLength(scanned.pending)
              if (cursor > state.cursor) {
                state.cursor = cursor
                if (scanned.text !== '') yield* Queue.offer(queue, { _tag: 'Append', process: current, text: scanned.text, cursor })
                return yield* loop
              }
            }
            if (terminal(current.status)) return
            yield* Effect.sleep(Duration.millis(followPollMs))
            return yield* loop
          })
          const produce = loop.pipe(
            Effect.matchEffect({
              onFailure: error => Queue.fail(queue, error),
              onSuccess: () => Queue.end(queue),
            }),
          )
          yield* produce.pipe(Effect.forkScoped)

          return Stream.fromQueue(queue)
        }),
      ),
    )

  /**
   * One start under the supervisor: the one path `processes.start` and a scratch restore share, so a restored
   * service is owned, tracked and logged exactly like the one it replaces.
   */
  const limitReached = (decision: Extract<GuardAcquireResult, { readonly _tag: 'Refused' }>, request: { readonly name: string; readonly command: string }) =>
    new ProcessLimitReached({
      name: request.name,
      command: request.command,
      limit: decision.limit.command,
      max: decision.limit.max,
      running: decision.running,
      reason: decision.reason,
      message: decision.message,
      hint: decision.hint,
    })

  const startProcess = (request: {
    readonly name: string
    readonly command: string
    readonly cwd: string
    readonly thread: string | null
    readonly env: Readonly<Record<string, string>>
    readonly ports: Readonly<Record<string, number>>
    readonly restart?: RestartPolicy | undefined
    readonly terminal?: TerminalSize | undefined
  }) =>
    Effect.gen(function* () {
      const restart: RestartPolicy = request.restart ?? { policy: 'never', maxRestarts: 3 }
      const env = { ...request.env, ...portEnvironment(request.ports) }
      const decision = yield* guard.acquire({ command: request.command, processName: request.name })
      if (decision._tag === 'Refused') return yield* limitReached(decision, request)
      const releaseNew = decision._tag === 'Granted' && !decision.reused ? guard.release({ ticket: decision.ticket }).pipe(Effect.ignore) : Effect.void
      const started = yield* client
        .call({
          op: 'start',
          input: {
            name: request.name,
            command: request.command,
            cwd: request.cwd,
            thread: request.thread,
            env,
            ports: request.ports,
            restart,
            terminal: request.terminal ?? null,
          },
          output: Process,
          timeoutMs: startTimeoutMs,
          spawns: true,
        })
        .pipe(Effect.tapError(() => releaseNew))
      if (attention !== undefined) yield* attention.track({ name: started.name, log: started.log })
      // Who asked for it: the ledger is what lists this process once that owner is gone (leftovers kind `owned`).
      const invocation = yield* CurrentInvocation
      const at = yield* Clock.currentTimeMillis
      yield* invoke(leftoversOwn, {
        kind: 'process',
        key: started.name,
        title: started.name,
        detail: `${started.command} in ${started.cwd}`,
        owner: ownerOf({ invocation, test: false, at }),
        pid: started.pid,
        command: started.command,
      }).pipe(Effect.ignore)

      return started
    })

  /** One stop under the supervisor: the group goes and the record with its log stays; shared with a park. */
  const stopProcess = (name: string, timeoutMs?: number | undefined) =>
    Effect.gen(function* () {
      const stopped = yield* client.call({
        op: 'stop',
        input: { name, timeoutMs: timeoutMs ?? defaultStopGraceMs },
        output: Process,
        timeoutMs: startTimeoutMs,
      })
      // Nothing outlives its owner here any more: the record goes with the process it named.
      yield* invoke(leftoversDisown, { id: `owned:process/${name}` }).pipe(Effect.ignore)
      yield* guard.release({ processName: name })
      if (attention !== undefined) yield* attention.forget(name)

      return stopped
    })

  const contributions: ReadonlyArray<Contribution | EachContribution> = [
    contribute(processesStart).impl({
      name: 'supervisor',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          // The fleet plugin routes a placed start before it reaches here; one that arrives means nothing could place it.
          if (input.placement !== undefined)
            return yield* new ProcessStartFailed({
              name: input.name,
              command: input.command,
              message: 'a placed start needs the fleet plugin, and it is not loaded here',
              hint: 'Enable the fleet (fleet.enabled) and join a worker (notre worker join), or omit `placement` to run it on this machine.',
            })
          const cwd = yield* resolveCwd(input)
          const ports = input.ports ?? {}
          const restart: RestartPolicy = { policy: input.restart?.policy ?? 'never', maxRestarts: input.restart?.maxRestarts ?? 3 }
          // The supervisor records whose it is, so a thread's processes list under that thread later: the thread the caller
          // names (a person starting a thread's dev server), else the calling thread. A call from one thread never names
          // another: that would adopt the other thread's live process, which a name collision refuses on purpose.
          const invocation = yield* CurrentInvocation
          const calling = invocation.scope.thread
          if (input.thread !== undefined && calling !== undefined && input.thread !== calling)
            return yield* new ProcessStartFailed({
              name: input.name,
              command: input.command,
              message: 'a call made from a thread cannot start a process for another thread',
              hint: 'Omit `thread`: a process started from a thread belongs to that thread.',
            })
          return yield* startProcess({
            name: input.name,
            command: input.command,
            cwd,
            thread: input.thread ?? invocation.scope.thread ?? null,
            env: input.env ?? {},
            ports,
            restart,
            terminal: input.terminal,
          })
        }),
    }),

    contribute(processesPrepare).impl({
      name: 'supervisor',
      strength: 'default',
      run: () => Effect.as(client.prepare, {}),
    }),

    contribute(processesReplaceIdle).impl({
      name: 'supervisor',
      strength: 'default',
      run: () => Stream.fromEffect(Effect.map(client.replaceIdle, replaced => ({ replaced }))),
    }),

    // Keys are small and frequent: a short bound, so a stuck supervisor fails the keystroke instead of queueing typing.
    contribute(processesInput).impl({
      name: 'supervisor',
      strength: 'default',
      run: input => client.call({ op: 'input', input: { name: input.name, data: input.data }, output: Schema.Struct({}), timeoutMs: 5_000 }),
    }),

    contribute(processesResize).impl({
      name: 'supervisor',
      strength: 'default',
      run: input => client.call({ op: 'resize', input: { name: input.name, size: input.size }, output: Schema.Struct({}), timeoutMs: 5_000 }),
    }),

    threadFactsContribution,
    contribute(processesList).impl({
      name: 'supervisor',
      strength: 'default',
      run: input => Effect.map(cachedTable, all => (input.thread === undefined ? all : all.filter(each => each.thread === input.thread))),
    }),

    contribute(processesRunning).impl({ name: 'supervisor', strength: 'default', run: () => Effect.map(counts, threads => ({ threads })) }),

    contribute(processesCount).impl({
      name: 'list',
      strength: 'default',
      run: () =>
        invoke(processesList, {}).pipe(
          Effect.map(all => ({
            running: all.filter(each => each.status === 'running').length,
            failed: all.filter(each => each.status === 'failed').length,
          })),
        ),
    }),

    contribute(processesWatch).impl({ name: 'database', strength: 'default', run: () => recorded }),

    contribute(processesLogs).impl({
      name: 'files',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const all = yield* cachedTable
          const record = all.find(each => each.name === input.name) ?? (yield* get(input.name))
          const window = yield* readLogTail(fs, record.log, input.tail ?? defaultTail)

          const scanned = withoutEscapes(window.text)
          return { process: record, text: scanned.text, cursor: window.cursor - byteLength(scanned.pending), truncated: window.truncated }
        }),
    }),

    contribute(processesFollow).impl({ name: 'files', strength: 'default', run: input => follow(input) }),

    contribute(processesStop).impl({
      name: 'supervisor',
      strength: 'default',
      run: input => stopProcess(input.name, input.timeoutMs),
    }),

    contribute(processesRestart).impl({
      name: 'supervisor',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const record = yield* get(input.name)
          const decision = yield* guard.acquire({ command: record.command, processName: input.name })
          if (decision._tag === 'Refused') return yield* limitReached(decision, { name: input.name, command: record.command })
          const releaseNew = decision._tag === 'Granted' && !decision.reused ? guard.release({ ticket: decision.ticket }).pipe(Effect.ignore) : Effect.void
          return yield* client
            .call({
              op: 'restart',
              input: { name: input.name, timeoutMs: input.timeoutMs ?? defaultStopGraceMs },
              output: Process,
              timeoutMs: startTimeoutMs,
              spawns: true,
            })
            .pipe(Effect.tapError(() => releaseNew))
        }),
    }),

    contribute(processesLimits).impl({ name: 'limits', strength: 'default', run: () => Effect.succeed({ limits: guard.limits }) }),
    contribute(processesGuardAcquire).impl({ name: 'guard', strength: 'default', run: input => guard.acquire(input) }),
    contribute(processesGuardRelease).impl({ name: 'guard', strength: 'default', run: input => guard.release(input) }),
  ]

  // A process's own state, carried to another machine: declare it, park it, restore it (see movable-scratch.ts). It
  // starts and stops through the same two helpers, so a restored service is supervised like any other.
  const scratch = yield* movableScratchContributions({
    runtime: {
      record: get,
      stop: (name: string) => stopProcess(name),
      // A restore starts the process the record names, so it keeps the thread that started it; a record this
      // installation never held carries none.
      start: (request: {
        readonly name: string
        readonly command: string
        readonly cwd: string
        readonly env: Readonly<Record<string, string>>
        readonly ports: Readonly<Record<string, number>>
      }) =>
        Effect.flatMap(Effect.option(get(request.name)), record =>
          startProcess({
            ...request,
            thread: Option.isSome(record) ? record.value.thread : null,
            restart: { policy: 'never', maxRestarts: 0 },
          }),
        ),
      directory: scratchDirectory,
    },
    fs,
    path,
  })

  return [...contributions, ...scratch]
})
