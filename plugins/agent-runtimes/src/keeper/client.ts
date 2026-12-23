import { ExternalAgentFailure } from '@notrecode/agent-runtime-contracts/turn'
import { Host, OwnEntry } from '@notrecode/host'
import { Cause, Clock, Deferred, Duration, Effect, Fiber, FileSystem, Option, Path, Queue, Ref, Schedule, type Scope, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import {
  decodeKeeperFrame,
  decodeKeeperRecord,
  decodeSpoolEntry,
  encodeClientFrame,
  encodeKeeperSpec,
  type KeeperFrame,
  type KeeperRecord,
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

/** How long a keeper's end log stays beside the keepers' records before the sweep removes it. */
const endLogMaxAgeMs = 7 * 24 * 60 * 60 * 1000

/**
 * Removes keeper end logs older than a week: unlike the records and spools beside them they are diagnostic only (who
 * ended a lost CLI), so the boot sweep that tidies the keepers folder bounds them.
 */
const pruneEndLogs = Effect.fn('keeper end logs prune')(function* (options: { readonly home: string; readonly now?: number; readonly maxAgeMs?: number }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.dirname(recordOf({ path, home: options.home, runId: 'any' }))
  const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const now = options.now ?? (yield* Clock.currentTimeMillis)
  const cutoff = now - (options.maxAgeMs ?? endLogMaxAgeMs)
  yield* Effect.forEach(
    names.filter(name => name.endsWith('.end.jsonl')),
    name => {
      const file = path.join(directory, name)
      return fs.stat(file).pipe(
        Effect.flatMap(info => {
          const mtime = Option.match(info.mtime, { onNone: () => 0, onSome: date => date.getTime() })

          return mtime < cutoff ? fs.remove(file) : Effect.void
        }),
        Effect.ignore,
      )
    },
    { discard: true },
  )
})

/** What a server may do on its keeper connection. */
interface KeeperControls {
  /** How many lines the CLI had printed when this server attached: a warm session's turn starts after them. */
  readonly printed: number
  readonly kill: Effect.Effect<void>
  readonly write: (text: string) => Effect.Effect<void>
  readonly endInput: Effect.Effect<void>
  /** Completes once the keeper's connection closed: its CLI can no longer read anything this server writes. */
  readonly ended: Effect.Effect<void>
}

/** What a keeper's spool holds: its CLI's lines, the highest one a server acknowledged, and how the CLI ended if it did. */
export interface Spooled {
  readonly lines: ReadonlyArray<{ readonly seq: number; readonly text: string }>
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

/** Why a keeper that ended before it listened failed its turn, in plain words: its exit code names the step. */
const neverListened = (options: { readonly exit: ChildProcessSpawner.ExitStatus; readonly directory: string }) => {
  const { exit } = options
  const failed = (why: string, hint: string) =>
    new ExternalAgentFailure({ message: `the keeper for this turn stopped as it started: ${why}; its CLI never ran`, hint })
  if (exit._tag === 'Signaled')
    return failed(`something ended it with ${exit.signal}`, 'Retry the run. If it happens again, check the memory left on this machine.')
  const code = Number(exit.code)
  if (code === keeperStartExits.spec)
    return failed(
      'it could not read what this server sent it, which happens when the two run different builds',
      'Restart the server with `notre serve --restart`, so both run the same build, then retry the run.',
    )
  if (code === keeperStartExits.listen)
    return failed('it could not listen on 127.0.0.1', 'Check that this machine lets a program listen on 127.0.0.1, then retry the run.')
  if (code === keeperStartExits.record)
    return failed(`it could not write in ${options.directory}`, 'Check that the folder is writable and its disk has room (`notre doctor`), then retry the run.')
  return failed(`it exited with code ${String(code)}`, 'Retry the run. If it happens again, check the installation with `notre doctor`.')
}

/** A keeper the record names, when its process still runs: the one a previous server left for this run. */
const find = Effect.fn('keeper find')(function* (options: { readonly home: string; readonly runId: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const text = yield* fs.readFileString(recordOf({ path, home: options.home, runId: options.runId })).pipe(Effect.option)

  const record = Option.flatMap(text, decodeKeeperRecord)
  if (Option.isNone(record)) return Option.none<KeeperRecord>()
  return (yield* host.isAlive(record.value.pid)) ? record : Option.none<KeeperRecord>()
})

/**
 * Starts a keeper for one CLI turn and returns its record once it listens, waiting at most `listenTimeoutMs` (a loaded
 * host starts a node process slowly), and stops the keeper when it gave up: its CLI only starts once a server attached,
 * so nothing ran. A keeper that ends before it listens fails the turn at once, with its reason. It is detached and
 * unreferenced, so this process's scope never stops it: its own rules do (see `keeper-main.ts`). The spec, credentials included, goes on its stdin.
 */
const start = Effect.fn('keeper start')(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  spec: Omit<KeeperSpec, 'record' | 'spool'> & { readonly home: string; readonly listenTimeoutMs: number },
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const command = yield* keeperCommand
  if (command === undefined) return yield* keeperFailure('this build cannot start a keeper process')
  const [program = '', ...args] = command
  // A thread workspace deleted outside NOTREcode stays the thread's root (no silent fallback into the project checkout),
  // so the spawn would fail with a bare NotFound and a Retry that can never succeed: name the folder and the recovery.
  if (!(yield* fs.exists(spec.cwd).pipe(Effect.orElseSucceed(() => false))))
    return yield* new ExternalAgentFailure({
      message: `the folder this turn runs in is gone: ${spec.cwd}`,
      hint: "If it was this thread's workspace, drop its record with workspaces.remove (force: true) so the next turn runs in the thread's project, or pick another folder for the thread (notre threads set-project).",
    })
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
      yield* Stream.run(Stream.make(new TextEncoder().encode(`${encodeKeeperSpec({ ...rest, record, spool })}\n`)), child.stdin).pipe(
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
    yield* host.signal({ pid: keeper.pid, signal: 'SIGTERM' }).pipe(Effect.ignore)
    return yield* new ExternalAgentFailure({
      message: `the keeper for this turn did not start listening within ${Duration.format(Duration.millis(spec.listenTimeoutMs))}; its CLI never ran`,
      hint: 'Retry the run. On a loaded host, give keepers longer with `notre config set agent-runtimes.keeperAttachTimeoutMs <ms>`.',
    })
  }

  return listening.value
})

/**
 * Attaches to a keeper and reads its CLI's lines in order. A keeper whose CLI has not started yet starts it on this
 * server's `Launch`, sent only after `authorize` committed that it may (so a turn whose record holds no launch never ran
 * one); `onAttached` then gets the CLI's pid. `onLine` gets each line with `replay: true` when an earlier server already
 * acknowledged it (rebuild state, repeat nothing) and `false` when it is new; each is acknowledged once handled, and
 * handling is uninterruptible, so a server that is handing over stops between two lines. `kill` asks the keeper to stop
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
  /** The last line this server has: 0 reads every line, null only the ones printed from now on (a warm session's turn). */
  readonly after?: number | null | undefined
  /** A warm session's turn ends at the line that answers it, not at its CLI's end: the CLI keeps running for the next. */
  readonly until?: ((text: string) => Effect.Effect<boolean>) | undefined
  /** False for a reader that never writes to the CLI's stdin (a wake turn, a background watcher), so it takes no control. */
  readonly control?: boolean | undefined
  /** The longest a closed connection's keeper goes unlooked at, so how soon its death ends this attach. Default 5 s. */
  readonly lostMs?: number | undefined
}) {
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
  let child: number | null = null
  let cursor: number | null = options.after === undefined ? 0 : options.after
  const orphaned = Effect.suspend(() => (child === null ? Effect.void : Effect.ignore(host.signalGroup({ pid: child, signal: 'SIGKILL' }))))
  while (true) {
    const outcome = yield* Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* dialKeeper(options.record.port)
        // A killed keeper refuses the reconnect a moment before its pid is gone: that is a closed connection too, so the
        // look at its pid below decides, and stops the CLI it left.
        const opened = yield* socketLines(socket).pipe(started ? Effect.option : Effect.map(Option.some))
        if (Option.isNone(opened)) return { _tag: 'closed' as const }
        const conn = opened.value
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
            ...(options.control === false ? { control: false } : {}),
            pid: process.pid,
          }),
        )
        const welcome = yield* next
        if (Option.isNone(welcome) && started) return { _tag: 'closed' as const }
        if (Option.isNone(welcome) || welcome.value._tag !== 'Welcome') return yield* keeperFailure('the keeper of this turn did not answer as a keeper')
        const w = welcome.value
        if (cursor === null) cursor = w.printed
        // Kill on a fresh connection: an interrupted drive's own connection may close before its finalizer sends this.
        const kill = Effect.suspend(() =>
          Effect.scoped(
            Effect.gen(function* () {
              const socket = yield* dialKeeper(options.record.port)
              const killing = yield* socketLines(socket)
              const ended = yield* killing.lines.pipe(
                Stream.map(line => decodeKeeperFrame(line)),
                Stream.takeUntil(frame => Option.exists(frame, each => each._tag === 'Exit')),
                Stream.runDrain,
                Effect.forkScoped,
              )
              yield* killing.write(encodeClientFrame({ _tag: 'Hello', token: options.record.token, after: 0, pid: process.pid }))
              yield* killing.write(encodeClientFrame({ _tag: 'Kill' }))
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
              kill: currentKill,
              write: text => Ref.get(writers).pipe(Effect.flatMap(current => current.write(text))),
              endInput: Ref.get(writers).pipe(Effect.flatMap(current => current.endInput)),
              ended: Deferred.await(done),
            })
          if (w.childPid !== null) {
            child = w.childPid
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
                  conn.write(encodeClientFrame({ _tag: 'Ack', seq: frame.seq })),
                ),
              ),
            )
            if (options.until !== undefined && (yield* options.until(frame.text)))
              return { _tag: 'done' as const, result: { exitCode: 0, signal: null, stderr: '', endedItself: false } }
            continue
          }
          if (frame._tag === 'Exit') {
            yield* Deferred.succeed(done, undefined)
            return {
              _tag: 'done' as const,
              result: { exitCode: frame.exitCode, signal: frame.signal, stderr: frame.stderr.join('\n'), endedItself: frame.asked === false },
            }
          }
        }
      }),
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
 * SIGKILL, so this is bounded by its grace.
 */
const stop = Effect.fn('keeper stop')(function* (record: KeeperRecord) {
  const { dialKeeper } = yield* Effect.promise(() => import('./node.ts'))
  yield* Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* dialKeeper(record.port)
      const conn = yield* socketLines(socket)
      // Reading opens the connection: it starts before the first write, as in `attach`.
      const ended = yield* conn.lines.pipe(
        Stream.map(line => decodeKeeperFrame(line)),
        Stream.takeUntil(frame => Option.exists(frame, each => each._tag === 'Exit')),
        Stream.runDrain,
        Effect.forkScoped,
      )
      yield* conn.write(encodeClientFrame({ _tag: 'Hello', token: record.token, after: 0, pid: process.pid }))
      yield* conn.write(encodeClientFrame({ _tag: 'Kill' }))
      yield* Fiber.join(ended)
    }),
  )
})

/**
 * The spool a keeper left for a run whose keeper is gone (its server died, then it was abandoned): the lines in order, the
 * highest acknowledged one, and the CLI's end if it was recorded. None when there is no spool.
 */
const readSpool = Effect.fn('keeper spool read')(function* (options: { readonly home: string; readonly runId: string }) {
  const path = yield* Path.Path
  return yield* readSpoolFile(spoolOf({ path, home: options.home, runId: options.runId }))
})

/** A spool read from any file: a keeper's own, or a copy kept after its keeper and home were gone. None when unreadable. */
const readSpoolFile = Effect.fn('keeper spool file read')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file).pipe(Effect.option)

  if (Option.isNone(text)) return Option.none<Spooled>()
  const lines: Array<{ readonly seq: number; readonly text: string }> = []
  let acked = 0
  let exit: Spooled['exit'] = null
  for (const raw of text.value.split('\n')) {
    // A torn last line (the keeper died mid-write) is not an entry: what precedes it still is.
    const entry = decodeSpoolEntry(raw)
    if (Option.isNone(entry)) continue
    const each = entry.value
    if (each._tag === 'Line' && each.seq === lines.length + 1) lines.push({ seq: each.seq, text: each.text })
    if (each._tag === 'Ack') acked = Math.max(acked, each.seq)
    if (each._tag === 'Exit') exit = { exitCode: each.exitCode, signal: each.signal, stderr: each.stderr.join('\n') }
  }
  return Option.some<Spooled>({ lines, acked, exit })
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
        yield* conn.write(encodeClientFrame({ _tag: 'Hello', token: live.value.token, after: 0, pid: process.pid }))
        yield* conn.write(encodeClientFrame({ _tag: 'Done' }))
        yield* Fiber.join(closed)
      }),
    ).pipe(Effect.timeout('10 seconds'), Effect.ignore)
  }
  yield* fs.remove(spoolOf({ path, home: options.home, runId: options.runId })).pipe(Effect.ignore)
  yield* fs.remove(reportOf({ path, home: options.home, runId: options.runId }), { recursive: true }).pipe(Effect.ignore)
  if (Option.isNone(yield* find(options))) yield* fs.remove(recordOf({ path, home: options.home, runId: options.runId })).pipe(Effect.ignore)
})

/**
 * Stops a warm session's idle CLI the way it expects: closes its stdin, then waits until the CLI ended and the keeper
 * left, bounded. The keeper leaves once its CLI ended and nobody is attached.
 */
const reap = Effect.fn('keeper reap')(function* (record: KeeperRecord) {
  const { dialKeeper } = yield* Effect.promise(() => import('./node.ts'))
  yield* Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* dialKeeper(record.port)
      const conn = yield* socketLines(socket)
      const ended = yield* conn.lines.pipe(
        Stream.map(line => decodeKeeperFrame(line)),
        Stream.takeUntil(frame => Option.exists(frame, each => each._tag === 'Exit')),
        Stream.runDrain,
        Effect.forkScoped,
      )
      yield* conn.write(encodeClientFrame({ _tag: 'Hello', token: record.token, after: null, pid: process.pid }))
      yield* conn.write(encodeClientFrame({ _tag: 'EndInput' }))
      yield* Fiber.join(ended)
    }),
  ).pipe(Effect.timeout('15 seconds'), Effect.ignore)
  // After the Exit frame the keeper still writes its spool and record until it removes the record and leaves: a caller
  // finishing the session or deleting the home must not race those writes.
  yield* find({ home: record.owner.home, runId: record.runId }).pipe(
    Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: Option.isNone }),
    Effect.timeout('5 seconds'),
    Effect.ignore,
  )
})

export const KeeperClient = { start, find, attach, stop, finish, reap, readSpool, readSpoolFile, recordOf, spoolOf, reportOf, endLogOf, pruneEndLogs } as const
