import { holdTranscript } from '../transcript-files.ts'
import { ExternalAgentFailure } from '@notrecode/agent-runtime-contracts/turn'
import { reportHealth } from '@notrecode/health/contracts'
import { Host, OwnEntry } from '@notrecode/host'
import { processState } from '@notrecode/kernel/process-state'
import { Cause, Clock, Deferred, Duration, Effect, Fiber, FileSystem, Option, Path, Queue, Ref, Schedule, type Scope, Semaphore, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { LogNotice } from './log-notice.ts'
import { processStartedAt } from './tool-groups.ts'
import type { OpenAsk } from './open-asks.ts'
import {
  decodeKeeperFrame,
  decodeKeeperRecord,
  decodeSpoolEntry,
  encodeSpoolEntry,
  encodeClientFrame,
  encodeKeeperSpec,
  type KeeperFrame,
  type KeeperRecord,
  keeperProtocol,
  type KeeperSpec,
  keeperStartExits,
  socketLines,
} from './wire.ts'

/**
 * The server's side of the keeper (`keeper-main.ts`): start one for a CLI turn, find the one a previous server left for a
 * run, and attach to it. A keeper is reached on loopback with the token its record holds; the record lives under the
 * installation home, readable by its owner only.
 */

const keeperFile = (options: { readonly path: Path.Path; readonly home: string; readonly runId: string }, suffix: string) =>
  options.path.join(options.home, 'agent-runtimes', 'keepers', `${options.runId.replace(/[^\w.-]/gu, '_')}${suffix}`)

const recordOf = (options: { readonly path: Path.Path; readonly home: string; readonly runId: string }) => keeperFile(options, '.json')

/** The keeper's spool for a run (`SpoolEntry` lines), beside its record; it outlives the keeper until the turn settles. */
const spoolOf = (options: { readonly path: Path.Path; readonly home: string; readonly runId: string }) => keeperFile(options, '.spool.jsonl')

/**
 * Where a CLI that reports in a file (Vibe's `--output-dir`) writes it under a keeper, beside its record: a fixed path,
 * so the server that re-attaches after a handover reads the report the CLI wrote for the server that launched it.
 */
const reportOf = (options: { readonly path: Path.Path; readonly home: string; readonly runId: string }) => keeperFile(options, '.report')

/** The keeper's end log: one `KeeperEnd` line each time it ends its CLI, beside its record and outliving it. */
const endLogOf = (options: { readonly path: Path.Path; readonly home: string; readonly runId: string }) => keeperFile(options, '.end.jsonl')

/** What a server may do on its keeper connection. */
interface KeeperControls {
  /** How many lines the CLI had printed when this server attached: a warm session's turn starts after them. */
  readonly printed: number
  /** What the CLI waited on when this server attached: a turn that starts after those lines asks for them itself. */
  readonly asks: ReadonlyArray<OpenAsk>
  readonly kill: Effect.Effect<void>
  readonly write: (text: string) => Effect.Effect<void>
  readonly endInput: Effect.Effect<void>
  /** Completes once the keeper's connection closed: its CLI can no longer read anything this server writes. */
  readonly ended: Effect.Effect<void>
}

/** One line a CLI printed, with its number among them (from 1). */
export interface SpooledLine {
  readonly seq: number
  readonly text: string
}

/** What a keeper's spool holds: its CLI's lines, the highest one a server acknowledged, and how the CLI ended if it did. */
export interface Spooled {
  /** The earliest line each run started reading after. A run that is not named here is unknown, never done. */
  readonly readers?: ReadonlyArray<{ readonly id: string; readonly after: number }>
  /** A reader went on before its start was on disk: `readers` misses one, so no line of the open session may be cut. */
  readonly unrecorded?: boolean
  /** The CLI session the lines belong to, as its newest `init` line names it. */
  readonly identity?: string
  /** The token of the keeper that printed the lines, also once its record is gone. Null from one that does not write it. */
  readonly token: string | null
  readonly lines: ReadonlyArray<SpooledLine>
  readonly acked: number
  readonly exit: { readonly exitCode: number | null; readonly signal: string | null; readonly stderr: string } | null
}

/**
 * How this build starts a keeper: the source entry beside this module in a checkout, else the running bundle or compiled
 * binary re-entered as `__keeper` (as the processes supervisor is), from its own build however many updates landed since
 * (`OwnEntry`): a keeper reads the spec its server writes, so both must be one build. Undefined when neither is possible:
 * the turn then runs its CLI itself, as before.
 */
const keeperCommand = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const source = yield* path.fromFileUrl(new URL('./keeper-main.ts', import.meta.url)).pipe(Effect.option)
  if (Option.isSome(source) && (yield* fs.exists(source.value).pipe(Effect.orElseSucceed(() => false)))) return [host.execPath, source.value]

  return OwnEntry.reenter({ execPath: host.execPath, script: yield* OwnEntry.of(host.script), args: ['__keeper'] })
})

const keeperFailure = (message: string) =>
  new ExternalAgentFailure({
    message,
    hint: 'Retry agent.run. If it keeps failing, check that the installation home is writable (`notre doctor`), or look for `notre keeper` processes left running.',
  })

/** What a keeper says when it refuses this server's protocol: a spec or frame from another build. `start` matches it. */
const otherBuild = 'it could not read what this server sent it, which happens when the two run different builds'

/**
 * Programs that refused this server's protocol. The server's build does not change while it runs, so asking again gives
 * the same answer: a new path is tried at once, a new build at the same path after a restart.
 */
const refusedPrograms = processState({ key: '@notrecode/agent-runtimes/keeper/client#refusedPrograms', make: () => new Set<string>() })

/** Why a keeper that ended before it listened failed its turn, in plain words: its exit code names the step. */
const neverListened = (options: { readonly exit: ChildProcessSpawner.ExitStatus; readonly directory: string }) => {
  const { exit } = options
  const failed = (why: string, hint: string) =>
    new ExternalAgentFailure({ message: `the keeper for this turn stopped as it started: ${why}; its CLI never ran`, hint })
  if (exit._tag === 'Signaled')
    return failed(`something ended it with ${exit.signal}`, 'Retry the run. If it happens again, check the memory left on this machine.')
  const code = Number(exit.code)
  if (code === keeperStartExits.spec)
    return failed(otherBuild, 'Restart the server with `notre serve --restart`, so both run the same build, then retry the run.')
  if (code === keeperStartExits.listen)
    return failed('it could not listen on 127.0.0.1', 'Check that this machine lets a program listen on 127.0.0.1, then retry the run.')
  if (code === keeperStartExits.record)
    return failed(`it could not write in ${options.directory}`, 'Check that the folder is writable and its disk has room (`notre doctor`), then retry the run.')
  return failed(`it exited with code ${String(code)}`, 'Retry the run. If it happens again, check the installation with `notre doctor`.')
}

/** The record of a run's keeper, alive or not: one that died leaves its own beside its spool, which names whose lines those are. */
const recorded = Effect.fn('keeper record read')(function* (options: { readonly home: string; readonly runId: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return Option.flatMap(yield* fs.readFileString(recordOf({ path, home: options.home, runId: options.runId })).pipe(Effect.option), decodeKeeperRecord)
})

/** A keeper the record names, when its process still runs: the one a previous server left for this run. */
const find = Effect.fn('keeper find')(function* (options: { readonly home: string; readonly runId: string }) {
  const host = yield* Host
  const record = yield* recorded(options)
  if (Option.isNone(record)) return Option.none<KeeperRecord>()
  const alive = yield* host.isAlive(record.value.pid)

  return alive ? record : Option.none<KeeperRecord>()
})

/** `ps -o lstart=` has whole seconds: a CLI that started in the same second the record was written still matches. */
const recordStartSlackMs = 1_000

/** When the keeper last wrote its record: a pid whose process started after this is not the CLI the record named. */
const recordWrittenAt = Effect.fn('keeper record written at')(function* (options: { readonly home: string; readonly runId: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const stat = yield* fs.stat(recordOf({ path, home: options.home, runId: options.runId })).pipe(Effect.option)

  return Option.isSome(stat) ? Option.flatMap(stat.value.mtime, date => Option.some(date.getTime())) : Option.none<number>()
})

/** Whether the pid is still the process the record named, or another program that got the number after it. */
const recordedCli = Effect.fn('keeper recorded cli')(function* (options: { readonly pid: number; readonly writtenAt?: number | undefined }) {
  if (options.writtenAt === undefined) {
    yield* Effect.logWarning('the write time of a dead keeper record could not be read; nothing was stopped', { pid: options.pid })
    return false
  }
  const started = yield* processStartedAt(options.pid)
  if (started._tag === 'Absent') return false
  if (started._tag === 'Unreadable') {
    yield* Effect.logWarning('the start time of the pid a dead keeper record named could not be read; nothing was stopped', {
      pid: options.pid,
      recordWrittenAt: options.writtenAt,
    })
    return false
  }
  if (started.at <= options.writtenAt + recordStartSlackMs) return true
  yield* Effect.logWarning('the pid a dead keeper record named is not the CLI it started; nothing was stopped', {
    pid: options.pid,
    startedAt: started.at,
    recordWrittenAt: options.writtenAt,
  })

  return false
})

/**
 * Stops the CLI a dead keeper left behind: its record names a CLI, the keeper process no longer runs and no connection can
 * report its end. False when the keeper still runs, its record names another keeper or no CLI, or that pid now runs a
 * program that started after the record was written.
 */
const stopOrphaned = Effect.fn('keeper stop orphaned')(function* (options: {
  readonly home: string
  readonly runId: string
  /** The keeper the record must name, when the caller only knows that keeper's place. */
  readonly keeperPid?: number | undefined
}) {
  const left = yield* recorded(options)
  if (Option.isNone(left)) return false
  if (options.keeperPid !== undefined && left.value.pid !== options.keeperPid) return false
  if (left.value.childPid === null) return false
  const host = yield* Host
  if (yield* host.isAlive(left.value.pid)) return false
  const writtenAt = yield* recordWrittenAt(options)
  if (!(yield* recordedCli({ pid: left.value.childPid, writtenAt: Option.getOrUndefined(writtenAt) }))) return false
  yield* host.signalGroup({ pid: left.value.childPid, signal: 'SIGKILL' }).pipe(Effect.ignore)

  return true
})

/** How long a native keeper gets to listen before the built-in one takes its place: it needs some 20 ms on a busy host. */
const nativeListenMs = 5_000

/** What the health list says while sessions that should run under the native keeper do not. */
const nativeFallback = {
  source: 'agent-runtimes.keeper',
  problem: 'the native keeper did not start, so new sessions run under the built-in one',
  hint: 'Nothing is lost: sessions work as before and use more memory. After an update of NOTREcode, build the native keeper again from the same version. Otherwise check the path in `agent-runtimes.keeperProgram`, or go back for good with `notre config unset agent-runtimes.keeperProgram`.',
}

/**
 * Starts a keeper for one CLI turn and returns its record once it listens. With `program` that is the native one, and
 * the built-in one when it does not start: a keeper runs its CLI only once a server attached, so the first ran nothing.
 * A program that refused this server's protocol is not started again while this server runs (`refusedPrograms`).
 */
const start = Effect.fn('keeper start')(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  spec: Omit<KeeperSpec, 'record' | 'spool' | 'protocol'> & {
    readonly home: string
    readonly listenTimeoutMs: number
    readonly program?: string | undefined
  },
) {
  const fs = yield* FileSystem.FileSystem
  // A thread workspace deleted outside NOTREcode stays the thread's root (no silent fallback into the project checkout),
  // so the spawn would fail with a bare NotFound and a Retry that can never succeed: name the folder and the recovery.
  if (!(yield* fs.exists(spec.cwd).pipe(Effect.orElseSucceed(() => false))))
    return yield* new ExternalAgentFailure({
      message: `the folder this turn runs in is gone: ${spec.cwd}`,
      hint: "If it was this thread's workspace, drop its record with workspaces.remove (force: true) so the next turn runs in the thread's project, or pick another folder for the thread (notre threads set-project).",
    })
  // The reader marker bridges both keeper implementations until their durable record is visible.
  yield* holdTranscript(spec.home, spec.env.CLAUDE_CONFIG_DIR, spec.args).pipe(
    Effect.mapError(
      () =>
        new ExternalAgentFailure({
          message: 'The managed Claude transcript is busy or could not be restored.',
          hint: 'Check the managed profile and available space, then retry the turn.',
        }),
    ),
  )
  const { program, ...rest } = spec
  // The native keeper neither starts a CLI's own server beside it, nor watches for a command left running, nor records
  // that a session only reads or the preset tool list it is held to: without that record the thread's next turn would
  // stop the session as one that can write or runs another list.
  const builtInOnly =
    spec.steerServer !== undefined || spec.leftover !== undefined || spec.session?.onlyReads === true || spec.session?.presetSignature !== undefined
  if (program !== undefined && !builtInOnly && !refusedPrograms.has(program)) {
    // The arguments are only read by a person: they name the process as the built-in keeper's title does.
    const native = yield* startOne(spawner, {
      spec: { ...rest, listenTimeoutMs: Math.min(spec.listenTimeoutMs, nativeListenMs) },
      command: [program, spec.runId, 'for', spec.home],
      // Not SIGTERM: a keeper that leaves in order removes the turn's folders, and the built-in one still needs them.
      giveUp: 'SIGKILL',
    }).pipe(
      Effect.tap(reportHealth({ ...nativeFallback, status: 'recovered' })),
      Effect.asSome,
      Effect.catch(error =>
        Effect.suspend(() => {
          // Checked and added in one synchronous step, so two sessions that start together warn and report only once.
          if (error.message.includes(otherBuild)) {
            if (refusedPrograms.has(program)) return Effect.succeed(Option.none<KeeperRecord>())
            refusedPrograms.add(program)

            return Effect.logWarning(
              `The native keeper ${program} does not speak the version this server does: sessions run under the built-in one until the server restarts. Build it again from this version (plugins/agent-runtimes/native/README.md) and name the new file with \`notre config set agent-runtimes.keeperProgram <path>\`, or stop using it with \`notre config unset agent-runtimes.keeperProgram\`.`,
            ).pipe(
              Effect.andThen(reportHealth({ ...nativeFallback, error: `${program}: ${error.message}`, notifyEveryMillis: Duration.toMillis('1 day') })),
              Effect.as(Option.none<KeeperRecord>()),
            )
          }

          return Effect.logWarning(
            `The native keeper ${program} did not start (${error.message}): this session runs under the built-in one. Check the path, or stop using it with \`notre config unset agent-runtimes.keeperProgram\`.`,
          ).pipe(
            Effect.andThen(reportHealth({ ...nativeFallback, error: `${program}: ${error.message}`, notifyEveryMillis: Duration.toMillis('1 day') })),
            Effect.as(Option.none<KeeperRecord>()),
          )
        }),
      ),
    )
    if (Option.isSome(native)) return native.value
  }
  const command = yield* keeperCommand
  if (command === undefined) return yield* keeperFailure('this build cannot start a keeper process')

  return yield* startOne(spawner, { spec: rest, command, giveUp: 'SIGTERM' })
}, Effect.scoped)

/**
 * Starts this keeper and waits at most `listenTimeoutMs` until it listens (a loaded host starts a node process slowly),
 * and stops it when it gave up. A keeper that ends before it listens fails at once, with its reason. It is detached and
 * unreferenced, so this process's scope never stops it: its own rules do (see `keeper-main.ts`). The spec, credentials
 * included, goes on its stdin.
 */
const startOne = Effect.fn('keeper start one')(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  options: {
    readonly spec: Omit<KeeperSpec, 'record' | 'spool' | 'protocol'> & { readonly home: string; readonly listenTimeoutMs: number }
    readonly command: ReadonlyArray<string>
    /** What stops a keeper that did not listen in time. */
    readonly giveUp: 'SIGTERM' | 'SIGKILL'
  },
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const { spec } = options
  const [program = '', ...args] = options.command
  const record = recordOf({ path, home: spec.home, runId: spec.runId })
  const spool = spoolOf({ path, home: spec.home, runId: spec.runId })
  yield* fs.remove(record).pipe(Effect.ignore)
  yield* fs.remove(spool).pipe(Effect.ignore)
  const { home: _home, listenTimeoutMs: _listenTimeoutMs, ...rest } = spec
  const keeper = yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(program, args, { cwd: spec.cwd, detached: true, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore', extendEnv: true }),
      )
      yield* Stream.run(Stream.make(new TextEncoder().encode(`${encodeKeeperSpec({ ...rest, protocol: keeperProtocol, record, spool })}\n`)), child.stdin).pipe(
        // A keeper that ended before it read all of it: its exit below says why, the broken pipe does not.
        Effect.ignore,
      )
      yield* child.unref

      return child
    }),
  ).pipe(Effect.mapError(error => keeperFailure(`the keeper for this turn could not be started: ${error.message}`)))
  const recorded = fs
    .readFileString(record)
    .pipe(Effect.option, Effect.map(Option.flatMap(decodeKeeperRecord)), Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: Option.isSome }))
  const stopped = keeper.exitStatus.pipe(
    // An exit nobody can observe any more says nothing: the wait below still bounds it.
    Effect.catch(() => Effect.never),
    Effect.flatMap(exit => Effect.fail(neverListened({ exit, directory: path.dirname(record) }))),
  )
  const ready = yield* Effect.raceFirst(recorded, stopped).pipe(Effect.timeoutOption(Duration.millis(spec.listenTimeoutMs)))
  const listening = Option.flatten(ready)
  if (Option.isNone(listening)) {
    yield* host.signal({ pid: keeper.pid, signal: options.giveUp }).pipe(Effect.ignore)
    return yield* new ExternalAgentFailure({
      message: `the keeper for this turn did not start listening within ${Duration.format(Duration.millis(spec.listenTimeoutMs))}; its CLI never ran`,
      hint: 'Retry the run. On a loaded machine, give keepers longer with `notre config set agent-runtimes.keeperAttachTimeoutMs <ms>`.',
    })
  }

  return listening.value
})

/**
 * Attaches to a keeper and reads its CLI's lines in order. A keeper whose CLI has not started yet starts it on this
 * server's `Launch`, sent only after `authorize` committed that it may (so a turn whose record holds no launch never ran
 * one); `onAttached` then gets the CLI's pid. `onLine` gets each line with `replay: true` when an earlier server already
 * acknowledged it (rebuild state, repeat nothing) and `false` when it is new; each is acknowledged once handled (the mark
 * "stored up to here", moved only over an unbroken row of handled lines, and never by a `watch`), and handling is
 * uninterruptible, so a server that is handing over stops between two lines. `kill` asks the keeper to stop
 * the CLI; leaving the scope without it only detaches. The CLI's end returns without `Done`: the keeper keeps its spool
 * until the turn stored its receipt and calls `finish`.
 */
const attach = Effect.fn('keeper attach')(function* <E, F>(options: {
  readonly record: KeeperRecord
  readonly onLine: (line: { readonly seq: number; readonly text: string; readonly replay: boolean }) => Effect.Effect<void, E>
  readonly onAttached: (attached: { readonly childPid: number | null; readonly kill: Effect.Effect<void> }) => Effect.Effect<void>
  /**
   * The connection's controls, as soon as the keeper answered: stop the CLI (a server leaving before `Launched` still
   * stops what it launched), write a line to its stdin, and close that stdin.
   */
  readonly onConnected?: ((controls: KeeperControls) => Effect.Effect<void, F, Scope.Scope>) | undefined
  readonly authorize: Effect.Effect<void, F>
  /** The CLI's first stdin, sent with `Launch`, and whether it is all of it (`end`): a CLI that asks keeps it open. */
  readonly launch: { readonly input: string | null; readonly end: boolean }
  /** The run that reads a warm session: its keeper notes where it started. */
  readonly reader?: string | undefined
  /** The last line this server has: 0 reads every line, null only the ones printed from now on (a warm session's turn). */
  readonly after?: number | null | undefined
  /** The lines before `after` that no server stored come first: for a turn that does not know the keeper's mark. */
  readonly unstored?: boolean | undefined
  /** A warm session's turn ends at the line that answers it, not at its CLI's end: the CLI keeps running for the next. */
  readonly until?: ((text: string) => Effect.Effect<boolean>) | undefined
  /** False for a reader that never writes to the CLI's stdin (a wake turn, a background watcher), so it takes no control. */
  readonly control?: boolean | undefined
  /**
   * This reader stores nothing (a background watcher): it leaves the mark where it is, so what it saw is still there for
   * the turn that stores it. `quiet` also leaves the session free to end: the keeper does not count it as a user.
   */
  readonly watch?: 'working' | 'quiet' | undefined
  /** Whether a message of this reader's own waits for its answer (a steer that joined a wake turn), so it may stop the CLI. */
  readonly answersOwed?: (() => boolean) | undefined
  /** The longest a closed connection's keeper goes unlooked at, so how soon its death ends this attach. Default 5 s. */
  readonly lostMs?: number | undefined
  /**
   * The keeper is a warm session's that already ran: one that is closing, or gone since its record was read, returns
   * `left` before anything was recorded or written, and the turn goes to another keeper.
   */
  readonly mayLeave?: boolean | undefined
}) {
  const leftBefore = { _tag: 'done' as const, result: { exitCode: null, signal: 'the warm session is closing', stderr: '', endedItself: false, left: true } }
  const { dialKeeper } = yield* Effect.promise(() => import('./node.ts'))
  const host = yield* Host
  const closed = keeperFailure('the keeper of this turn closed the connection before the CLI ended')
  const done = yield* Deferred.make<void>()
  const writers = yield* Ref.make({
    kill: Effect.void,
    write: (_: string): Effect.Effect<void> => Effect.void,
    endInput: Effect.void,
  })
  const currentKill = Ref.get(writers).pipe(Effect.flatMap(current => current.kill))
  let started = false
  let attached = false
  // The record names the CLI a keeper already started: a keeper that dies before this connection hears its Welcome still
  // leaves that CLI running, and stopping it needs its pid.
  let child: number | null = options.record.childPid
  // A pid heard from a live keeper on this connection is its CLI; one read from the record needs its start time checked.
  let childHeard = false
  /** Until when a watcher whose first connection could not open dials again; set by the first such failure. */
  let retryUntil: number | null = null
  /** Whether this pass's socket opened: a keeper that took the connection and then refused it is not dialed again. */
  let opened = false
  let cursor: number | null = options.after === undefined ? 0 : options.after
  /** The last line of the unbroken row a server stored: one Ack covers every line before it, so a gap must not be passed. */
  let marked = 0
  const orphanIfDead = (pid: number) =>
    Effect.gen(function* () {
      if (!childHeard) {
        const writtenAt = yield* recordWrittenAt({ home: options.record.owner.home, runId: options.record.runId })
        if (!(yield* recordedCli({ pid, writtenAt: Option.getOrUndefined(writtenAt) }))) return
      }
      yield* host.signalGroup({ pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
    })
  const orphaned = Effect.suspend(() => (child === null ? Effect.void : orphanIfDead(child)))
  /** A connection that failed with the keeper gone leaves its CLI without an owner: stop it as a closed connection does. */
  const stopIfKeeperGone = Effect.gen(function* () {
    if (yield* host.isAlive(options.record.pid)) return
    yield* orphaned
  })
  while (true) {
    opened = false
    const outcome = yield* Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* dialKeeper(options.record.port)
        // A killed keeper refuses the reconnect a moment before its pid is gone: that is a closed connection too, so the
        // look at its pid below decides, and stops the CLI it left.
        const lines = yield* socketLines(socket).pipe(started || options.mayLeave === true ? Effect.option : Effect.map(Option.some))
        if (Option.isNone(lines)) return started ? { _tag: 'closed' as const } : leftBefore
        opened = true
        const conn = lines.value
        const frames = yield* Queue.unbounded<string, Cause.Done>()
        const closed = yield* Deferred.make<void>()
        yield* conn.lines.pipe(
          Stream.runForEach(line => Queue.offer(frames, line)),
          // End, not shut down: a frame that arrived just before the peer closed (a Kill) is still read.
          Effect.ensuring(Effect.andThen(Queue.end(frames), Deferred.succeed(closed, undefined))),
          Effect.forkScoped,
        )
        // A connection that closed with its keeper dead: the CLI can read nothing more, so an ask waiting on the
        // person settles as delivery uncertain and the orphaned CLI's group is stopped here.
        yield* Effect.forkScoped(
          Effect.gen(function* () {
            yield* Deferred.await(closed)
            // Looked at until it is gone, however long it takes to die: this turn may be waiting on a person, and then
            // nothing else here notices. A reconnect ends this scope, and the look with it.
            yield* host.isAlive(options.record.pid).pipe(
              Effect.repeat({
                schedule: Schedule.min([Schedule.exponential('50 millis'), Schedule.spaced(Duration.millis(options.lostMs ?? 5_000))]),
                while: alive => alive,
              }),
            )
            // Stopped first: whoever hears that the CLI is gone finds it gone.
            yield* orphaned
            yield* Deferred.succeed(done, undefined)
          }).pipe(Effect.ignore),
        )
        const next: Effect.Effect<Option.Option<KeeperFrame>> = Effect.gen(function* () {
          const line = yield* Queue.take(frames).pipe(Effect.option)

          return Option.flatMap(line, decodeKeeperFrame)
        })
        yield* conn.write(
          encodeClientFrame({
            _tag: 'Hello',
            token: options.record.token,
            after: cursor,
            ...(options.reader === undefined ? {} : { reader: options.reader }),
            ...(options.unstored === true && !started ? { unstored: true } : {}),
            ...(options.control === false ? { control: false } : {}),
            ...(options.watch === 'quiet' ? { reap: true } : {}),
            pid: process.pid,
          }),
        )
        const welcome = yield* next
        if (Option.isNone(welcome) && started) return { _tag: 'closed' as const }
        if (Option.isNone(welcome) && options.mayLeave === true) return leftBefore
        if (Option.isNone(welcome) || welcome.value._tag !== 'Welcome') return yield* keeperFailure('the keeper of this turn did not answer as a keeper')
        const w = welcome.value
        if (w.leaving === true && !started && options.mayLeave === true) return leftBefore
        if (cursor === null) cursor = w.printed
        // A connection that breaks before the first line asks for them again.
        if (options.unstored === true && !started) cursor = Math.min(cursor, w.acked)
        marked = Math.max(marked, w.acked)
        // Kill on a fresh connection: an interrupted drive's own connection may close before its finalizer sends this.
        const kill = Effect.suspend(() =>
          Effect.scoped(
            Effect.gen(function* () {
              const socket = yield* dialKeeper(options.record.port)
              const killing = yield* socketLines(socket)
              const ended = yield* killing.lines.pipe(
                Stream.map(line => decodeKeeperFrame(line)),
                Stream.takeUntil(frame => Option.exists(frame, each => each._tag === 'Exit' || each._tag === 'Kept')),
                Stream.runDrain,
                Effect.forkScoped,
              )
              const reader = options.control === false && options.answersOwed?.() !== true
              yield* killing.write(encodeClientFrame({ _tag: 'Hello', token: options.record.token, after: null, control: false, pid: process.pid }))
              yield* killing.write(encodeClientFrame({ _tag: 'Kill', ...(reader ? { reader } : {}) }))
              yield* Fiber.join(ended)
            }),
          ).pipe(Effect.timeout('10 seconds'), Effect.ignore),
        )
        const write = (text: string) => conn.write(encodeClientFrame({ _tag: 'Write', text }))
        const endInput = conn.write(encodeClientFrame({ _tag: 'EndInput' }))
        yield* Ref.set(writers, { kill, write, endInput })
        if (!started) {
          started = true
          if (w.childPid === null) {
            yield* options.authorize
            yield* conn.write(encodeClientFrame({ _tag: 'Launch', input: options.launch.input, end: options.launch.end }))
          }
          // After the Launch, so a line written now follows the CLI's first input; still before `Launched`, so a server
          // that leaves from here on stops what it launched.
          if (options.onConnected !== undefined)
            yield* options.onConnected({
              printed: w.printed,
              asks: w.asks ?? [],
              kill: currentKill,
              write: text => Ref.get(writers).pipe(Effect.flatMap(current => current.write(text))),
              endInput: Ref.get(writers).pipe(Effect.flatMap(current => current.endInput)),
              ended: Deferred.await(done),
            })
          if (w.childPid !== null) {
            child = w.childPid
            childHeard = true
            attached = true
            yield* options.onAttached({ childPid: w.childPid, kill: currentKill })
          }
        }
        while (true) {
          const maybe = yield* next
          if (Option.isNone(maybe)) return { _tag: 'closed' as const }
          const frame = maybe.value
          if (frame._tag === 'Launched' && !attached) {
            attached = true
            child = frame.childPid
            childHeard = true
            yield* options.onAttached({ childPid: frame.childPid, kill: currentKill })
            continue
          }
          if (frame._tag === 'Line') {
            yield* Effect.uninterruptible(
              Effect.andThen(
                options.onLine({ seq: frame.seq, text: frame.text, replay: frame.seq <= w.acked }),
                Effect.andThen(
                  Effect.sync(() => {
                    cursor = Math.max(cursor ?? 0, frame.seq)
                  }),
                  Effect.suspend(() => {
                    if (options.watch !== undefined || frame.seq !== marked + 1) return Effect.void
                    marked = frame.seq

                    return conn.write(encodeClientFrame({ _tag: 'Ack', seq: frame.seq }))
                  }),
                ),
              ),
            )
            if (options.until !== undefined && (yield* options.until(frame.text)))
              return { _tag: 'done' as const, result: { exitCode: 0, signal: null, stderr: '', endedItself: false, left: false } }
            continue
          }
          if (frame._tag === 'Exit') {
            yield* Deferred.succeed(done, undefined)
            return {
              _tag: 'done' as const,
              result: { exitCode: frame.exitCode, signal: frame.signal, stderr: frame.stderr.join('\n'), endedItself: frame.asked === false, left: false },
            }
          }
        }
      }),
    ).pipe(
      // The listener can disappear before the OS reaps the keeper. A watcher that has yet to hear
      // Welcome must keep its record and retry like a disconnected reader until it can tell which happened.
      // Only a connection that could not open is retried, and only for `lostMs`: a keeper that took it and then
      // refused (another token, another protocol) fails at once, and a reused pid behind a refusing port fails as before.
      Effect.catch(error =>
        Effect.gen(function* () {
          if (options.watch === undefined || started || opened || child === null) return yield* Effect.fail(error)
          const now = yield* Clock.currentTimeMillis
          retryUntil ??= now + (options.lostMs ?? 5_000)
          if (now > retryUntil) return yield* Effect.fail(error)

          return { _tag: 'closed' as const }
        }),
      ),
      Effect.onError(() => stopIfKeeperGone),
    )
    if (outcome._tag === 'done') return outcome.result
    // A closed connection while the keeper lives is a hiccup, not the turn's failure: reconnect from the last line
    // handled. Only a dead keeper ends this attach, and its CLI has no owner left: stop it here by its process group.
    if (!(yield* host.isAlive(options.record.pid))) {
      yield* orphaned
      yield* Deferred.succeed(done, undefined)
      return yield* closed
    }
    yield* Effect.sleep(Duration.millis(50))
  }
})

/**
 * Asks a keeper to stop its CLI from a server that is not following its turn (a run cancelled while no drive is attached
 * here), and waits until the keeper says the CLI ended or closes the connection: the keeper's own kill escalates to
 * SIGKILL, so this is bounded by its grace. A warm session another server's turn uses stays open (`kept`).
 */
const stop = Effect.fn('keeper stop')(function* (record: KeeperRecord) {
  let kept = false
  const { dialKeeper } = yield* Effect.promise(() => import('./node.ts'))
  yield* Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* dialKeeper(record.port)
      const conn = yield* socketLines(socket)
      // Reading opens the connection: it starts before the first write, as in `attach`.
      const ended = yield* conn.lines.pipe(
        Stream.map(line => decodeKeeperFrame(line)),
        Stream.takeUntil(frame => Option.exists(frame, each => each._tag === 'Exit' || each._tag === 'Kept')),
        Stream.runForEach(frame =>
          Effect.sync(() => {
            if (Option.exists(frame, each => each._tag === 'Kept')) kept = true
          }),
        ),
        Effect.forkScoped,
      )
      yield* conn.write(encodeClientFrame({ _tag: 'Hello', token: record.token, after: null, control: false, pid: process.pid }))
      yield* conn.write(encodeClientFrame({ _tag: 'Kill' }))
      yield* Fiber.join(ended)
    }),
  )

  return kept ? ('kept' as const) : ('stopped' as const)
})

/**
 * The spool a keeper left for a run whose keeper is gone (its server died, then it was abandoned): the lines in order, the
 * highest acknowledged one, and the CLI's end if it was recorded. None when there is no spool.
 */
const readSpool = Effect.fn('keeper spool read')(function* (options: { readonly home: string; readonly runId: string }) {
  const path = yield* Path.Path
  return yield* readSpoolFile(spoolOf({ path, home: options.home, runId: options.runId }))
})

/**
 * Writes the mark "stored up to here" into the spool of a keeper that is gone, which can no longer take it. The file is
 * opened now, while the caller still keeps others from starting a keeper under this name: a new one removes the file
 * and makes its own, so a mark written later never lands in that one. None when there is no spool.
 */
const openMark = Effect.fn('keeper spool mark open')(function* (options: { readonly home: string; readonly runId: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = spoolOf({ path, home: options.home, runId: options.runId })
  if (!(yield* fs.exists(file))) return Option.none()
  const opened = yield* fs.open(file, { flag: 'a' })

  // On a line of its own: the keeper may have died in the middle of one.
  return Option.some((seq: number) => opened.writeAll(new TextEncoder().encode(`\n${encodeSpoolEntry({ _tag: 'Ack', seq })}\n`)))
})

/** How much of a spool is decoded before the server's other work gets its turn: a few milliseconds of it. */
const spoolPieceBytes = 512 * 1024
/** One piece at a time in this process: the pieces of turns that start together would make one long stop again. */
const spoolPieces = processState({ key: '@notrecode/agent-runtimes/keeper/client#spoolPieces', make: () => Semaphore.makeUnsafe(1) })

/**
 * Reads a spool piece by piece up to its end, which moves while its keeper prints, and gives `onLine` each line in order,
 * once. Read and decoded whole, a long session's file stopped the server for a tenth of a second at every turn start.
 * None when unreadable.
 */
const scanSpoolFile = Effect.fn('keeper spool file read')(function* (file: string, onLine: (line: SpooledLine) => void) {
  const fs = yield* FileSystem.FileSystem
  let count = 0
  const readers = new Map<string, number>()
  let unrecorded = false
  let identity: string | undefined
  let acked = 0
  let token: Spooled['token'] = null
  let exit: Spooled['exit'] = null
  const take = (raw: string) => {
    // A torn last line (the keeper died mid-write) is not an entry: what precedes it still is.
    const entry = Option.getOrUndefined(decodeSpoolEntry(raw))
    if (entry?._tag === 'Line' && entry.seq > count) {
      // Somebody cut the file and the keeper went on from what it still had: said as the keeper itself says it.
      const gap = { _tag: 'Lost' as const, from: count + 1, to: entry.seq - 1 }
      for (let seq = gap.from; seq <= gap.to; seq += 1) onLine({ seq, text: seq === gap.from ? LogNotice.line(gap) : '' })
      count = entry.seq
      onLine({ seq: entry.seq, text: entry.text })
    }
    if (entry?._tag === 'Reader') readers.set(entry.id, Math.min(entry.after, readers.get(entry.id) ?? entry.after))
    if (entry?._tag === 'Unrecorded') unrecorded = true
    if (entry?._tag === 'Identity' && entry.seq === count) identity = entry.sessionId
    if (entry?._tag === 'Opened') token = entry.token
    if (entry?._tag === 'Ack') acked = Math.max(acked, entry.seq)
    if (entry?._tag === 'Exit') exit = { exitCode: entry.exitCode, signal: entry.signal, stderr: entry.stderr.join('\n') }
  }

  return yield* Effect.gen(function* () {
    const opened = yield* fs.open(file, { flag: 'r' })
    // One decoder for the whole file: a piece may end inside a character.
    const decoder = new TextDecoder()
    /** The start of a line whose end is in a later piece. */
    let begun = ''
    const takePiece = Effect.map(
      opened.readAlloc(spoolPieceBytes),
      Option.map(piece => {
        const [first = '', ...rest] = decoder.decode(piece, { stream: true }).split('\n')
        begun += first
        for (const next of rest) {
          take(begun)
          begun = next
        }
      }),
    )
    while (Option.isSome(yield* spoolPieces.withPermits(1)(takePiece))) continue
    take(begun + decoder.decode())

    return {
      token,
      acked,
      exit,
      ...(identity === undefined ? {} : { identity }),
      ...(unrecorded ? { unrecorded } : {}),
      ...(readers.size ? { readers: Array.from(readers, ([id, after]) => ({ id, after })) } : {}),
    }
  }).pipe(Effect.scoped, Effect.option)
})

/** A spool read from any file: a keeper's own, or a copy kept after its keeper and home were gone. None when unreadable. */
const readSpoolFile = (file: string) =>
  Effect.suspend(() => {
    const lines: Array<SpooledLine> = []

    return scanSpoolFile(file, line => void lines.push(line)).pipe(Effect.map(Option.map((end): Spooled => ({ lines, ...end }))))
  })

/** `readSpool` for a caller that keeps only what it needs of each line: a long session's file is tens of megabytes. */
const scanSpool = Effect.fnUntraced(function* (options: { readonly home: string; readonly runId: string }, onLine: (line: SpooledLine) => void) {
  const path = yield* Path.Path
  return yield* scanSpoolFile(spoolOf({ path, home: options.home, runId: options.runId }), onLine)
})

/**
 * Settles a run's keeper once its turn stored the receipt: tells a live keeper `Done` (it removes its spool and exits) and
 * removes the spool and record a dead one left. Idempotent: a replayed turn calls it again for nothing.
 */
const finish = Effect.fn('keeper finish')(function* (options: { readonly home: string; readonly runId: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const live = yield* find(options)
  if (Option.isSome(live)) {
    const { dialKeeper } = yield* Effect.promise(() => import('./node.ts'))
    yield* Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* dialKeeper(live.value.port)
        const conn = yield* socketLines(socket)
        // Reading opens the connection; it ends when the keeper, done, closes it.
        const closed = yield* Effect.forkScoped(Stream.runDrain(conn.lines))
        yield* conn.write(encodeClientFrame({ _tag: 'Hello', token: live.value.token, after: null, pid: process.pid }))
        yield* conn.write(encodeClientFrame({ _tag: 'Done' }))
        yield* Fiber.join(closed)
      }),
    ).pipe(Effect.timeout('10 seconds'), Effect.ignore)
  }
  yield* fs.remove(spoolOf({ path, home: options.home, runId: options.runId })).pipe(Effect.ignore)
  yield* fs.remove(reportOf({ path, home: options.home, runId: options.runId }), { recursive: true }).pipe(Effect.ignore)
  // A watcher that lost the keeper before Welcome still needs the record's write time to check the CLI pid.
  const left = yield* recorded(options)
  if (Option.isNone(left)) return
  const host = yield* Host
  if (yield* host.isAlive(left.value.pid)) return
  if (left.value.childPid !== null && (yield* host.isAlive(left.value.childPid))) return
  yield* fs.remove(recordOf({ path, home: options.home, runId: options.runId })).pipe(Effect.ignore)
})

/** Waits, at most `within`, until this very keeper left: its record is gone, or names another one. */
const awaitGone = (record: KeeperRecord, within: Duration.Input) =>
  find({ home: record.owner.home, runId: record.runId }).pipe(
    Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => !Option.exists(found, each => each.token === record.token) }),
    Effect.timeoutOption(within),
    Effect.map(Option.isSome),
  )

/** Waits for a closing warm session to leave, so the next keeper can take its name; one that does not in time is stopped. */
const waitLeft = Effect.fn('keeper left')(function* (record: KeeperRecord) {
  if (yield* awaitGone(record, '15 seconds')) return
  yield* stop(record).pipe(Effect.timeout('15 seconds'), Effect.ignore)
  yield* awaitGone(record, '5 seconds')
})

/**
 * Stops a warm session's idle CLI the way it expects: closes its stdin, then waits until the CLI ended and the keeper
 * left, bounded. The keeper leaves once its CLI ended and nobody is attached. It alone knows whether a turn attached
 * since its record was read, so it may answer that the session stays (`kept`).
 */
const reap = Effect.fn('keeper reap')(function* (record: KeeperRecord) {
  let kept = false
  const { dialKeeper } = yield* Effect.promise(() => import('./node.ts'))
  yield* Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* dialKeeper(record.port)
      const conn = yield* socketLines(socket)
      const ended = yield* conn.lines.pipe(
        Stream.map(line => decodeKeeperFrame(line)),
        Stream.takeUntil(frame => Option.exists(frame, each => each._tag === 'Exit' || each._tag === 'Kept')),
        Stream.runForEach(frame =>
          Effect.sync(() => {
            if (Option.exists(frame, each => each._tag === 'Kept')) kept = true
          }),
        ),
        Effect.forkScoped,
      )
      yield* conn.write(encodeClientFrame({ _tag: 'Hello', token: record.token, after: null, pid: process.pid, reap: true }))
      yield* conn.write(encodeClientFrame({ _tag: 'EndInput' }))
      yield* Fiber.join(ended)
    }),
  ).pipe(Effect.timeout('15 seconds'), Effect.ignore)
  // After the Exit frame the keeper still writes its spool and record until it removes the record and leaves: a caller
  // finishing the session or deleting the home must not race those writes.
  if (!kept) yield* awaitGone(record, '5 seconds')

  return kept ? ('kept' as const) : ('closed' as const)
})

export const KeeperClient = {
  start,
  recorded,
  find,
  stopOrphaned,
  attach,
  stop,
  finish,
  waitLeft,
  reap,
  readSpool,
  readSpoolFile,
  scanSpool,
  recordOf,
  spoolOf,
  openMark,
  reportOf,
  endLogOf,
} as const
