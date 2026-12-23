import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { claimProcessName, Host, LaunchPriority, titleProcess } from '@notrecode/host'
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  PlatformError,
  Queue,
  Ref,
  Runtime,
  Schedule,
  Schema,
  Semaphore,
  Stdio,
  Stream,
  SubscriptionRef,
} from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { Socket } from 'effect/socket'
import {
  decodeClientFrame,
  encodeKeeperEnd,
  encodeKeeperFrame,
  encodeKeeperRecord,
  encodeSpoolEntry,
  type KeeperEnd,
  type KeeperFrame,
  KeeperSpec,
  keeperStartExits,
  type SpoolEntry,
  socketLines,
} from './wire.ts'
import { makeBackgroundTasks } from './background-tasks.ts'
import { makeOpenAsks } from './open-asks.ts'
import { makeToolGroups } from './tool-groups.ts'

/**
 * The keeper: one small process per external CLI turn (plans/03-harness.md, zero-downtime restart). It owns the CLI child
 * and keeps every stdout line it printed, numbered from 1, so the server that drives the turn can hand its port to a new
 * server and exit at once: the new one re-attaches here, replays the lines the old one acknowledged without repeating
 * their effects, and carries on live. Several servers may read the session's lines at once (a live turn beside a wake
 * turn or a background watcher); the newest that took stdin control is the only one that may write.
 *
 * The CLI starts only on a server's `Launch`, which a server sends once it durably recorded that this turn's CLI may
 * start: a server that gave up waiting for this keeper (a loaded host) never sends it, and a CLI started then would
 * answer nobody; and a turn whose record holds no launch is proof that no CLI ran. A keeper nobody launches within
 * `attachTimeoutMs` exits without running anything.
 *
 * Golden rule 13: it is titled `notre keeper <run> for <home>`, and it exits when its CLI ended and the attached server
 * said it is done, once a server's `Kill` stopped the CLI, or when no server attached for `attachTimeoutMs` (it then stops
 * the CLI first). Stopping is the CLI's whole process group: SIGTERM, then SIGKILL after a grace. It removes its record
 * and the directories the turn handed it on the way out.
 */

/** The keeper could not start serving: the turn's server reads why from its exit code and runs nothing. */
class KeeperStartFailed extends Schema.TaggedError<KeeperStartFailed>()('KeeperStartFailed', {
  step: Schema.Literals(['spec', 'listen', 'record']),
  message: Schema.String,
  hint: Schema.String,
}) {
  override readonly [Runtime.errorExitCode] = keeperStartExits[this.step]
}

/** The stdout lines that move a warm session's background-task count: Claude Code's `task_started` and `task_notification`. */
const decodeTaskLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String, subtype: Schema.optionalKey(Schema.String), state: Schema.optionalKey(Schema.String) })),
)

/** stderr kept for the run's reason line, like a CLI the server runs itself. */
const stderrLines = 20

/** How long a stopped CLI's process group has after SIGTERM before it gets SIGKILL: a CLI may trap or ignore SIGTERM. */
const killGrace = Duration.seconds(3)
/** How long the CLI's output may stay open after it exited, held by a process it left behind, before its end is reported. */
const outputDrain = Duration.seconds(2)

/** Stops the CLI's whole process group (it leads one): SIGTERM, then SIGKILL after `killGrace`, and waits for it. */
const stopCli = (child: ChildProcessSpawner.ChildProcessHandle) => Effect.ignore(child.kill({ forceKillAfter: killGrace }))

interface Ended {
  readonly exitCode: number | null
  readonly signal: string | null
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const stdio = yield* Stdio.Stdio
  const first = yield* stdio.stdin.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead)
  const spec = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(KeeperSpec))(Option.getOrElse(first, () => '')).pipe(
    // Never the decode error itself: it quotes the spec, and the spec holds the CLI's credentials.
    Effect.mapError(
      () =>
        new KeeperStartFailed({
          step: 'spec',
          message: 'the keeper could not read the spec the server sent it',
          hint: 'Run `notre serve --restart`, so the server and its keepers run the same build.',
        }),
    ),
  )
  titleProcess(`notre keeper ${spec.runId} for ${spec.owner.home}`)

  const lines: Array<string> = []
  const printed = yield* SubscriptionRef.make(0)
  const stderr: Array<string> = []
  const ended = yield* Deferred.make<Ended>()
  /** Fulfilled by the first `Launch` an attached server sends; the CLI starts then. */
  const launch = yield* Deferred.make<void>()
  /**
   * The CLI's stdin, in the order the servers wrote it: `Launch`'s first input, then each `Write`, ended by `EndInput`
   * (or by `Launch` itself for a CLI that reads one prompt). Lines written before the CLI started wait here.
   */
  const input = yield* Queue.unbounded<string, Cause.Done>()
  /** A server asked to stop the CLI: once it ended, nobody wants its lines, so the keeper leaves without waiting for Done. */
  const killed = yield* Deferred.make<void>()
  /** The CLI once it started, or null when it could not (`ended` then says why). */
  const spawned = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle | null>()
  /**
   * The spool: every entry is appended before any server can see it, so whatever a server applied is on disk, and a turn
   * whose server and keeper both died still finds its lines and its end. One writer at a time keeps the order.
   */
  const spoolLock = yield* Semaphore.make(1)
  const appendSpool = (entry: SpoolEntry) =>
    spoolLock
      .withPermits(1)(fs.writeFileString(spec.spool, `${encodeSpoolEntry(entry)}\n`, { flag: 'a', mode: 0o600 }))
      .pipe(
        // A spool that cannot be written loses the crash recovery, not the turn: the live connection still carries every line.
        Effect.catch(error => Effect.logWarning('the keeper could not write its spool', { error: error.message })),
      )

  const spawnCli = Effect.gen(function* () {
    const child = yield* spawner.spawn(
      yield* LaunchPriority.launch({
        priority: spec.launchPriority,
        binary: spec.binary,
        args: spec.args,
        options: {
          cwd: spec.cwd,
          env: spec.env,
          extendEnv: false,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
          forceKillAfter: '1 second',
        },
      }),
    )
    const encoder = new TextEncoder()
    yield* Stream.run(Stream.fromQueue(input).pipe(Stream.map(text => encoder.encode(text))), child.stdin).pipe(
      // A CLI that closed its stdin (it ended, or reads no more) takes no further line: its own end says what happened.
      Effect.catchIf(PlatformError.isPlatformError, () => Effect.void),
      Effect.forkScoped,
    )
    const pump = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(line =>
        Effect.suspend(() => {
          lines.push(line)
          const seq = lines.length
          return (spec.session === null ? Effect.void : countTurn(line)).pipe(
            Effect.andThen(appendSpool({ _tag: 'Line', seq, text: line })),
            Effect.andThen(SubscriptionRef.set(printed, seq)),
            Effect.andThen(Effect.flatMap(Clock.currentTimeMillis, at => Ref.set(lastSeen, at))),
          )
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    )
    const pumpErr = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(line =>
        Effect.sync(() => {
          stderr.push(line)
          if (stderr.length > stderrLines) stderr.shift()
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    )
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        const exit = yield* child.exitCode.pipe(
          Effect.map((code): Ended => ({ exitCode: Number(code), signal: null })),
          Effect.catchIf(PlatformError.isPlatformError, error => Effect.succeed<Ended>({ exitCode: null, signal: error.message })),
        )
        // Before its end is announced: whoever resumes the session finds no tool of the dead CLI still working.
        if (spec.session !== null && !(yield* wasAsked)) yield* tools.end({ cli: child.pid, grace: killGrace })
        // Every line the CLI printed is kept before its end is announced, but a process it left behind can hold its output
        // open for hours: the end waits only a short drain for it.
        yield* Effect.forEach([pump, pumpErr], fiber => Fiber.join(fiber).pipe(Effect.timeoutOption(outputDrain), Effect.andThen(Fiber.interrupt(fiber))), {
          discard: true,
        })
        yield* appendSpool({ _tag: 'Exit', exitCode: exit.exitCode, signal: exit.signal, stderr: [...stderr] })
        yield* Deferred.succeed(ended, exit)
      }),
    )

    return child
  })

  /**
   * The background tasks of a warm session's CLI still running (`task_started` minus `task_notification`): an idle reap
   * waits for them, so a subagent outlives the turn that launched it. The record carries their summary, so a server
   * making room stops a session held only by polls first (`ClaudeSessions.makeRoom`).
   */
  const background = makeBackgroundTasks()
  const pin = yield* SubscriptionRef.make(background.summary())
  /**
   * A user message went to the CLI's stdin and no `result` answered it yet. An idle reap waits for the answer: a turn
   * whose server died mid-answer (a crash, a takeover whose successor had not re-attached yet) was closed 10 min after
   * the server left, and the session's spool went with it, so the next server settled it as delivery uncertain
   * (2026-12-17 13:20, three turns).
   */
  let answering = false
  const asks = makeOpenAsks()
  const tools = yield* makeToolGroups
  const countTurn = (line: string) => {
    asks.printed(line)
    tools.printed(line)
    // A resumed CLI completes a message its session already held with no result (resume-same-uuid.ndjson, claude 2.1.332).
    const answered =
      answering && Option.exists(decodeTaskLine(line), each => each.type === 'result' || (each.type === 'command_lifecycle' && each.state === 'completed'))
    if (answered) answering = false
    return background.observe(line) || answered ? SubscriptionRef.set(pin, background.summary()) : Effect.void
  }
  /** Lines a server writes to the CLI's stdin: a warm session's `user` line starts a turn its CLI then answers. */
  const toCli = (text: string) =>
    Effect.suspend(() => {
      asks.written(text)
      tools.written(text)
      const starts = spec.session !== null && !answering && text.split('\n').some(line => Option.exists(decodeTaskLine(line), each => each.type === 'user'))
      if (starts) answering = true
      return Effect.andThen(starts ? SubscriptionRef.set(pin, background.summary()) : Effect.void, Queue.offer(input, text))
    })
  const acked = yield* Ref.make(0)
  const finished = yield* Deferred.make<void>()
  /** The server pid (from its `Hello`) whose frame ended this keeper's CLI; the end log names it. */
  let killBy: number | undefined
  let endInputBy: number | undefined
  let doneBy: number | undefined
  /** The timer that ended a warm session's CLI, for the end log. */
  let idleCause: 'idle' | 'background-pin' | 'unanswered' | undefined
  /** Whether a server or a timer ended the CLI, rather than the CLI itself. */
  const wasAsked = Effect.map(Deferred.isDone(killed), stopped => stopped || endInputBy !== undefined || idleCause !== undefined)
  const senderOf = (cause: KeeperEnd['cause']) => {
    switch (cause) {
      case 'kill':
        return killBy
      case 'end-input':
        return endInputBy
      case 'done':
        return doneBy
      default:
        return undefined
    }
  }
  const logEnd = (end: { readonly cause: KeeperEnd['cause'] }) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      const by = senderOf(end.cause)
      yield* fs.writeFileString(
        spec.record.replace(/\.json$/u, '.end.jsonl'),
        `${encodeKeeperEnd({ runId: spec.runId, keeper: process.pid, cause: end.cause, ...(by === undefined ? {} : { by }), at })}\n`,
        { flag: 'a', mode: 0o600 },
      )
    }).pipe(
      Effect.catchCause(cause => Effect.logWarning('the keeper could not write its end log', { cause: String(cause) })),
      Effect.ignore,
    )
  /** Which connection controls stdin now: each controlling Hello takes the next number, and a reader-only does not. */
  const current = yield* SubscriptionRef.make(0)
  const attached = yield* Ref.make(0)
  /** How many controlling connections are attached: while there is none, a reader may answer what the CLI asks. */
  const controlling = yield* Ref.make(0)
  const lastSeen = yield* Ref.make(yield* Clock.currentTimeMillis)
  /** When the last connection left; unlike `lastSeen`, a line the CLI prints does not move it. */
  const leftAt = yield* Ref.make(yield* Clock.currentTimeMillis)
  const token = globalThis.crypto.randomUUID()

  const session = (socket: Socket.Socket) =>
    Effect.scoped(
      Effect.gen(function* () {
        const conn = yield* socketLines(socket)
        const frames = yield* Queue.unbounded<string, Cause.Done>()
        yield* conn.lines.pipe(
          Stream.runForEach(line => Queue.offer(frames, line)),
          // End, not shut down: a frame that arrived just before the peer closed (a Kill) is still read.
          Effect.ensuring(Queue.end(frames)),
          Effect.forkScoped,
        )
        const hello = decodeClientFrame(yield* Queue.take(frames).pipe(Effect.timeout('5 seconds')))
        if (Option.isNone(hello) || hello.value._tag !== 'Hello' || hello.value.token !== token) return
        const helloFrame = hello.value
        const caller = helloFrame.pid
        const controls = helloFrame.control !== false
        const me = controls ? yield* SubscriptionRef.updateAndGet(current, at => at + 1) : -1
        yield* Ref.update(attached, count => count + 1)
        if (controls) yield* Ref.update(controlling, count => count + 1)
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Ref.update(attached, count => count - 1)
            if (controls) yield* Ref.update(controlling, count => count - 1)
            const now = yield* Clock.currentTimeMillis
            yield* Ref.set(lastSeen, now)
            yield* Ref.set(leftAt, now)
          }),
        )
        const send = (frame: KeeperFrame) => conn.write(encodeKeeperFrame(frame))
        const before = yield* Deferred.poll(spawned)
        yield* send({
          _tag: 'Welcome',
          acked: yield* Ref.get(acked),
          childPid: Option.isSome(before) ? ((yield* before.value)?.pid ?? null) : null,
          printed: lines.length,
        })
        const listen = Effect.gen(function* () {
          while (true) {
            const decoded = decodeClientFrame(yield* Queue.take(frames))
            if (Option.isNone(decoded)) continue
            const frame = decoded.value
            if (frame._tag === 'Ack' && frame.seq > (yield* Ref.get(acked))) {
              yield* Ref.set(acked, frame.seq)
              yield* appendSpool({ _tag: 'Ack', seq: frame.seq })
            }
            const newest = controls && (yield* SubscriptionRef.get(current)) === me
            if (frame._tag === 'Launch' && newest && !(yield* Deferred.isDone(launch))) {
              if (frame.input !== null) yield* toCli(frame.input)
              if (frame.end) yield* Queue.end(input)
              yield* Deferred.succeed(launch, undefined)
            }
            // A wake turn only reads, yet the turn the CLI started may ask: with no live turn attached, its answer is taken.
            if (frame._tag === 'Write' && (newest || (!controls && (yield* Ref.get(controlling)) === 0))) yield* toCli(frame.text)
            if (frame._tag === 'EndInput' && newest) {
              if (endInputBy === undefined) endInputBy = caller
              yield* Queue.end(input)
            }
            if (frame._tag === 'Kill') {
              if (killBy === undefined) killBy = caller
              yield* Deferred.succeed(killed, undefined)
              const child = yield* Deferred.poll(spawned)
              if (Option.isSome(child)) {
                const handle = yield* child.value
                // Forked: the escalation takes up to `killGrace`, and this connection keeps reading meanwhile.
                if (handle !== null) yield* Effect.forkDetach(stopCli(handle))
              }
            }
            if (frame._tag === 'Done') {
              if (doneBy === undefined) doneBy = caller
              yield* Deferred.succeed(finished, undefined)
            }
          }
          // The server closed the connection: the session ends, so the keeper counts it gone.
        }).pipe(Effect.catchCause(() => Effect.void))
        let sent = helloFrame.after ?? lines.length
        const sendUpTo = (count: number) =>
          Effect.gen(function* () {
            while (sent < count) {
              sent += 1
              yield* send({ _tag: 'Line', seq: sent, text: lines[sent - 1] ?? '' })
            }
          })
        const stream = Effect.gen(function* () {
          const child = yield* Deferred.await(spawned)
          if (Option.isNone(before)) yield* send({ _tag: 'Launched', childPid: child?.pid ?? null })
          yield* SubscriptionRef.changes(printed).pipe(
            Stream.map(count => Option.some(count)),
            Stream.merge(Stream.fromEffect(Effect.as(Deferred.await(ended), Option.none<number>()))),
            Stream.takeUntil(Option.isNone),
            Stream.runForEach(Option.match({ onNone: () => Effect.void, onSome: sendUpTo })),
          )
          const exit = yield* Deferred.await(ended)
          yield* sendUpTo(lines.length)
          const asked = yield* wasAsked
          yield* send({ _tag: 'Exit', lines: lines.length, exitCode: exit.exitCode, signal: exit.signal, stderr: [...stderr], asked })
          return yield* Effect.never
        })
        yield* Effect.raceAll([stream, listen])
      }),
    ).pipe(Effect.ignore)

  const listenFailed = (message: string) => new KeeperStartFailed({ step: 'listen', message, hint: 'Retry the turn; a keeper listens on 127.0.0.1 only.' })
  const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 }).pipe(
    Effect.mapError(error => listenFailed(`the keeper could not listen: ${error.message}`)),
  )
  const address = server.address
  if (address._tag !== 'InetAddressV4' && address._tag !== 'InetAddressV6') return yield* listenFailed('the keeper bound no loopback TCP address')
  // Sessions live in the keeper's own scope: when it leaves, their connections close with it and the process exits.
  const keeperScope = yield* Effect.scope
  yield* Effect.forkScoped(server.run(socket => Effect.forkIn(session(socket), keeperScope)))
  const recordFailed = Effect.mapError(
    (error: { readonly message: string }) =>
      new KeeperStartFailed({
        step: 'record',
        message: `the keeper could not write its record: ${error.message}`,
        hint: 'Check that the installation home is writable and its disk has room (`notre doctor`).',
      }),
  )
  yield* fs.makeDirectory(path.dirname(spec.record), { recursive: true, mode: 0o700 }).pipe(recordFailed)
  const host = yield* Host
  const staged = `${spec.record}.${String(host.pid)}`
  /** Record writes and the record's removal take turns: a pin change written after `leave` would leave a stale record. */
  const recordLock = yield* Semaphore.make(1)
  let left = false
  const writeRecord = (childPid: number | null) =>
    recordLock.withPermits(1)(
      Effect.suspend(() =>
        left
          ? Effect.void
          : Effect.andThen(
              fs.writeFileString(
                staged,
                encodeKeeperRecord({
                  runId: spec.runId,
                  pid: host.pid,
                  port: address.port,
                  token,
                  childPid,
                  owner: spec.owner,
                  account: spec.account,
                  ...(spec.session === null
                    ? {}
                    : {
                        background: background.summary(),
                        answering,
                        toolGroups: tools.groups(),
                        ...(spec.session.threadId === undefined ? {} : { threadId: spec.session.threadId }),
                      }),
                }),
                { mode: 0o600 },
              ),
              fs.rename(staged, spec.record),
            ),
      ),
    )
  const leave = Effect.gen(function* () {
    yield* recordLock.withPermits(1)(
      Effect.suspend(() => {
        left = true
        return fs.remove(spec.record).pipe(Effect.ignore)
      }),
    )
    yield* Effect.forEach(spec.cleanup, directory => Effect.ignore(fs.remove(directory, { recursive: true })), { discard: true })
  })
  yield* writeRecord(null).pipe(recordFailed)

  // No server launched the CLI in time (the one that started this keeper gave up on it): nobody would read it, so it
  // never starts.
  const launched = yield* Effect.raceFirst(Effect.as(Deferred.await(launch), true), Effect.as(Deferred.await(killed), false)).pipe(
    Effect.timeoutOption(Duration.millis(spec.attachTimeoutMs)),
  )
  if (!Option.getOrElse(launched, () => false)) {
    yield* logEnd({ cause: (yield* Deferred.isDone(killed)) ? 'kill' : 'never-launched' })
    return yield* leave
  }
  const child = yield* spawnCli.pipe(
    Effect.catch(error => Effect.as(Deferred.succeed(ended, { exitCode: null, signal: `the CLI could not start: ${error.message}` }), null)),
  )
  // Before `Launched` goes out: the turn that hears it lets the thread's next turn read the record.
  if (child !== null) yield* writeRecord(child.pid)
  yield* Deferred.succeed(spawned, child)
  // A Kill that arrived between Launch and the spawn found no CLI to stop: stop it now.
  if (child !== null && (yield* Deferred.isDone(killed))) yield* Effect.forkScoped(stopCli(child))
  yield* Ref.set(lastSeen, yield* Clock.currentTimeMillis)
  if (child !== null && spec.session !== null) {
    yield* Effect.forkScoped(SubscriptionRef.changes(pin).pipe(Stream.runForEach(() => Effect.ignore(writeRecord(child.pid)))))
    yield* Effect.forkScoped(tools.follow({ cli: child.pid, onChange: SubscriptionRef.set(pin, background.summary()) }))
  }

  /**
   * A warm session outlives its turns: it stops once nobody attached and its CLI printed nothing for `idleMs`, with no
   * turn left unanswered and no background task running (or past `backgroundPinMs` either way), by closing its CLI's
   * stdin as an idle CLI expects, or when its CLI ended with nobody attached. A CLI that ended with lines no server
   * acknowledged leaves the spool: the turn that resumes the session settles from it.
   *
   * A CLI that waits for an answer is the exception: only a server can give it, and none may come back (the runtime's
   * plugin is off). Once nobody was attached for `unansweredMs` it is stopped, whatever else it runs, and its spool stays,
   * so a server that does come back resumes the CLI's session. A wake turn's reader counts as attached: it may answer.
   */
  if (spec.session !== null) {
    const session = spec.session
    const idle = Effect.gen(function* () {
      if ((yield* Ref.get(attached)) > 0) return false
      if (yield* Deferred.isDone(ended)) return true
      const now = yield* Clock.currentTimeMillis
      if (asks.waiting() && now - (yield* Ref.get(leftAt)) > session.unansweredMs) {
        idleCause = 'unanswered'
        return true
      }
      const quiet = now - (yield* Ref.get(lastSeen))
      const pinned = quiet > session.backgroundPinMs
      const reap = quiet > session.idleMs && ((background.summary().tasks === 0 && !answering) || pinned)
      if (reap) idleCause = pinned && (background.summary().tasks > 0 || answering) ? 'background-pin' : 'idle'

      return reap
    }).pipe(Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: reap => reap }))
    const how = yield* Effect.raceAllFirst([
      Effect.as(idle, 'idle' as const),
      // The turn whose CLI ended read all of it and said so: its next CLI takes this keeper's name, so nothing waits here.
      Effect.as(Effect.andThen(Deferred.await(finished), Deferred.await(ended)), 'idle' as const),
      Effect.as(Effect.andThen(Deferred.await(killed), Deferred.await(ended)), 'killed' as const),
    ])
    if (how === 'idle' && child !== null && !(yield* Deferred.isDone(ended))) {
      if (idleCause === 'unanswered') {
        // Not by closing its stdin: a CLI could take that for a refusal and work on with nobody there.
        yield* stopCli(child)
        yield* Deferred.await(ended)
      } else {
        yield* Queue.end(input)
        const closed = yield* Deferred.await(ended).pipe(Effect.timeoutOption('10 seconds'))
        if (Option.isNone(closed)) yield* stopCli(child)
      }
    }
    if (how === 'killed') yield* logEnd({ cause: 'kill' })
    else if (idleCause !== undefined) yield* logEnd({ cause: idleCause })
    else yield* logEnd({ cause: endInputBy === undefined ? 'cli-exit' : 'end-input' })
    const settled = idleCause !== 'unanswered' && (yield* Ref.get(acked)) >= lines.length
    if (how === 'killed' || settled) yield* spoolLock.withPermits(1)(fs.remove(spec.spool)).pipe(Effect.ignore)
    return yield* leave
  }

  // Nobody attached for too long: the server that owned this turn is gone and none took it over.
  const abandoned = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis

    return (yield* Ref.get(attached)) === 0 && now - (yield* Ref.get(lastSeen)) > spec.attachTimeoutMs
  }).pipe(Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: gone => gone }))

  const outcome = yield* Effect.raceAll([
    Effect.as(Deferred.await(finished), 'done' as const),
    Effect.as(abandoned, 'abandoned' as const),
    Effect.as(Effect.andThen(Deferred.await(killed), Deferred.await(ended)), 'killed' as const),
  ])
  if (outcome === 'abandoned' && child !== null && !(yield* Deferred.isDone(ended))) yield* stopCli(child)
  if (outcome === 'killed') yield* logEnd({ cause: 'kill' })
  else if (outcome === 'abandoned') yield* logEnd({ cause: 'abandoned' })
  else yield* logEnd({ cause: endInputBy !== undefined ? 'end-input' : doneBy !== undefined ? 'done' : 'cli-exit' })
  // Only a server that stored the turn's receipt says Done: until then the spool is the turn's evidence.
  if (outcome === 'done') yield* spoolLock.withPermits(1)(fs.remove(spec.spool)).pipe(Effect.ignore)
  yield* leave
})

/** The keeper run to completion: from a source checkout below, or as `notre __keeper` from a bundle or a compiled binary. */
export const runKeeper = (): void => NodeRuntime.runMain({})(Effect.scoped(program).pipe(Effect.provide(NodeServices.layer)))

if (globalThis.process?.argv[1]?.endsWith('keeper-main.ts') === true) {
  claimProcessName()
  runKeeper()
}
