import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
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
  Layer,
  Option,
  Path,
  PlatformError,
  Queue,
  Record,
  Ref,
  Runtime,
  Schedule,
  Schema,
  Semaphore,
  Stdio,
  Stream,
  SubscriptionRef,
} from 'effect'
import { HttpServer } from 'effect/http'
import { ChildProcessSpawner } from 'effect/process'
import type { Socket } from 'effect/socket'
import {
  decodeClientFrame,
  decodeKeeperRecord,
  encodeKeeperEnd,
  encodeKeeperFrame,
  encodeKeeperRecord,
  type KeeperEnd,
  type KeeperFrame,
  KeeperSpec,
  keeperStartExits,
  socketLines,
} from './wire.ts'
import { makeBackgroundTasks, pinnedByPollsOnly } from './background-tasks.ts'
import { makeLineLog } from './line-log.ts'
import { makeOpenAsks } from './open-asks.ts'
import { serveSessions } from './sessions.ts'
import { makeToolGroups } from './tool-groups.ts'
import { LeftoverWork } from '../leftover-work.ts'
import { mcpPassVariable } from '../mcp-gateway.ts'
import type * as OpenCodeBridges from './opencode-bridge.ts'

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
 * and the directories the turn handed it on the way out. Lines the disk refused keep it alive until they are written or a
 * server has them (`line-log.ts`).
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
/**
 * How long the CLI's output may stay open and silent after it exited, held by a process it left behind, before its end is
 * reported. Lines still arriving restart it, up to `outputDrainLimit` for a process that never stops printing.
 */
const outputDrain = Duration.seconds(2)
const outputDrainLimit = Duration.seconds(20)
/** How long a CLI whose leftover commands were stopped gets to hand its answer over and end; never longer than it waited for them. */
const leftoverGrace = Duration.seconds(30)

/** The CLI of the turn: the one running now, when a turn went on with a second one. */
type Cli = Pick<ChildProcessSpawner.ChildProcessHandle, 'pid' | 'kill'>

/** Stops the CLI's whole process group (it leads one): SIGTERM, then SIGKILL after `killGrace`, and waits for it. */
const stopCli = (child: Cli) => Effect.ignore(child.kill({ forceKillAfter: killGrace }))

interface Ended {
  readonly exitCode: number | null
  readonly signal: string | null
}

/**
 * The CLI's own NOTREcode address (`KeeperSpec.mcp`), open until the keeper leaves. Loaded only by a keeper whose CLI
 * speaks to the server over HTTP. One that cannot open it leaves the CLI the server's address, as before.
 */
const serveMcpAddress = Effect.fn('keeper mcp address')(
  function* (options: { readonly home: string; readonly pass: string }) {
    const [{ forwardHttp }, { makeNodeHttpServer }, NodeHttpClient] = yield* Effect.promise(() =>
      Promise.all([import('@notrecode/mcp/forward-http'), import('@notrecode/transport/node-server'), import('@effect/platform-node/NodeHttpClient')]),
    )
    // A connection per request: one kept from the last server would fail after the request left, when nobody can tell
    // whether it ran.
    const client = yield* Layer.build(NodeHttpClient.layerNodeHttpOptions({ keepAlive: false }))
    const app = yield* forwardHttp(options).pipe(Effect.provideContext(client))
    const server = yield* makeNodeHttpServer({ host: '127.0.0.1', port: 0 })
    yield* server.serve(app)

    return `${HttpServer.formatAddress(server.address)}/mcp`
  },
  Effect.catchCause(cause => Effect.as(Effect.logWarning('the keeper could not open its MCP address', { cause: String(cause) }), undefined)),
  Effect.map(Option.fromUndefinedOr),
)

/** OpenCode's own server beside its CLI (`KeeperSpec.steerServer`), loaded only by a keeper whose CLI has one. */
const openBridge = Effect.fnUntraced(function* (options: Parameters<typeof OpenCodeBridges.openOpenCodeBridge>[0]) {
  const [{ goOnArgs, openOpenCodeBridge }, NodeHttpClient] = yield* Effect.promise(() =>
    Promise.all([import('./opencode-bridge.ts'), import('@effect/platform-node/NodeHttpClient')]),
  )
  const client = yield* Layer.build(NodeHttpClient.layerNodeHttpOptions({ keepAlive: false }))

  return { ...(yield* openOpenCodeBridge(options).pipe(Effect.provideContext(client))), goOnArgs }
})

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

  const token = globalThis.crypto.randomUUID()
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
  const spawned = yield* Deferred.make<Cli | null>()
  /**
   * Every line is in the spool before any server can see it, so whatever a server applied is on disk, and a turn whose
   * server and keeper both died still finds its lines and its end.
   */
  const log = yield* makeLineLog({
    file: spec.spool,
    token,
    // Another keeper that takes this name removes the record first, then the spool.
    named: fs.readFileString(spec.record).pipe(
      Effect.map(text => Option.exists(decodeKeeperRecord(text), record => record.token === token)),
      Effect.orElseSucceed(() => false),
    ),
  })
  const print = (arrived: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      yield* log.print(arrived, (line, seq) => (spec.session === null ? Effect.void : countTurn(line, seq, now)))
      yield* Ref.set(lastSeen, yield* Clock.currentTimeMillis)
    })
  /** What the servers wrote to a turn with a `steerServer`, whose CLI took its one prompt and reads no more. */
  const steers = yield* Queue.unbounded<string>()
  /** Nobody wants the turn any more: its CLI is not followed by another. */
  let abandons = false

  const spawnCli = Effect.gen(function* () {
    const pass = globalThis.crypto.randomUUID()
    // Only for a CLI that is handed the address: one that reaches the tools another way needs none held open for it.
    const theirs = spec.mcp !== undefined && [...spec.args, ...Object.values(spec.env)].some(text => text.includes(spec.mcp ?? text)) ? spec.mcp : undefined
    const ownAddress = theirs === undefined ? Option.none<string>() : yield* serveMcpAddress({ home: spec.owner.home, pass })
    const own = (text: string) =>
      theirs === undefined
        ? text
        : text.replaceAll(
            theirs,
            Option.getOrElse(ownAddress, () => theirs),
          )
    // Never one inherited from the server: a server started inside a session would hand on that session's password.
    const { [mcpPassVariable]: _inherited, ...inherited } = spec.env
    const env = { ...Record.map(inherited, own), ...(Option.isSome(ownAddress) ? { [mcpPassVariable]: pass } : {}) }
    const steered = spec.steerServer
    const bridge =
      steered === undefined
        ? undefined
        : yield* openBridge({
            launch: { priority: spec.launchPriority, binary: spec.binary, args: steered.args },
            cwd: spec.cwd,
            env,
            sessionId: steered.sessionId,
            print,
          })
    if (bridge !== undefined) yield* Stream.fromQueue(steers).pipe(Stream.runForEach(bridge.write), Effect.forkScoped)
    const addressed = spec.args.map(own)
    const beside = bridge?.server
    const args =
      beside == null || steered === undefined ? addressed : addressed.flatMap(arg => (arg === steered.standalone ? [steered.connect, beside.url] : [arg]))

    const start = Effect.fnUntraced(function* (cli: { readonly args: ReadonlyArray<string>; readonly input: Stream.Stream<string> }) {
      const child = yield* spawner.spawn(
        yield* LaunchPriority.launch({
          priority: spec.launchPriority,
          binary: spec.binary,
          args: cli.args,
          options: {
            cwd: spec.cwd,
            env: beside == null ? env : { ...env, OPENCODE_PASSWORD: beside.password },
            extendEnv: false,
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'pipe',
            forceKillAfter: '1 second',
          },
        }),
      )
      const encoder = new TextEncoder()
      yield* Stream.run(cli.input.pipe(Stream.map(text => encoder.encode(text))), child.stdin).pipe(
        // A CLI that closed its stdin (it ended, or reads no more) takes no further line: its own end says what happened.
        Effect.catchIf(PlatformError.isPlatformError, () => Effect.void),
        Effect.forkScoped,
      )
      /** The wait the CLI announced last, until it prints again: null while it works. */
      let leftoverWait: symbol | null = null
      /** Ends a wait that lasts too long: first the commands, whose end lets the answer out, then a CLI that still does not end. */
      const endLeftover = Effect.fnUntraced(function* (wait: symbol, waitMs: number) {
        const over = Effect.map(Deferred.isDone(ended), done => done || leftoverWait !== wait)
        yield* Effect.sleep(Duration.millis(waitMs))
        if (yield* over) return
        yield* tools.stopTools({ cli: child.pid, grace: killGrace })
        yield* Effect.sleep(Duration.min(leftoverGrace, Duration.millis(waitMs)))
        if (yield* over) return
        yield* print([LeftoverWork.stopped(waitMs)])
        yield* stopCli(child)
      })
      const noteLeftover = (line: string) =>
        Effect.gen(function* () {
          const leftover = spec.leftover
          if (leftover === undefined || leftoverWait !== null || !line.includes(leftover.notice)) return
          const wait = Symbol('leftover')
          leftoverWait = wait
          yield* print([LeftoverWork.waiting])
          if (leftover.waitMs > 0) yield* Effect.forkScoped(endLeftover(wait, leftover.waitMs))
        })
      const pump = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEachArray(arrived => {
          leftoverWait = null
          const kept = bridge === undefined ? arrived : arrived.filter(bridge.heard)
          return kept.length === 0 ? Effect.void : print(kept)
        }),
        Effect.ignore,
        Effect.forkScoped,
      )
      const pumpErr = yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach(line =>
          Effect.suspend(() => {
            stderr.push(line)
            if (stderr.length > stderrLines) stderr.shift()
            return noteLeftover(line)
          }),
        ),
        Effect.ignore,
        Effect.forkScoped,
      )

      return { child, pumps: [pump, pumpErr] }
    })
    type Started = Effect.Success<ReturnType<typeof start>>

    /** Waits for a CLI's end, with every line it printed kept. */
    const endOf = Effect.fnUntraced(function* ({ child, pumps }: Started) {
      const exit = yield* child.exitCode.pipe(
        Effect.map((code): Ended => ({ exitCode: Number(code), signal: null })),
        Effect.catchIf(PlatformError.isPlatformError, error => Effect.succeed<Ended>({ exitCode: null, signal: error.message })),
      )
      // Before its end is announced: whoever resumes the session finds no tool of the dead CLI still working.
      if (spec.session !== null && !(yield* wasAsked)) yield* tools.end({ cli: child.pid, grace: killGrace })
      // Every line the CLI printed is kept before its end is announced, but a process it left behind can hold its output
      // open for hours: the end waits only a short drain for it.
      const silent = Effect.suspend(() => {
        const before = log.count()
        return Effect.as(Effect.sleep(outputDrain), before)
      }).pipe(Effect.repeat({ until: before => before === log.count() }))
      yield* Effect.forEach(
        pumps,
        fiber => Effect.raceFirst(Fiber.await(fiber), silent).pipe(Effect.timeoutOption(outputDrainLimit), Effect.andThen(Fiber.interrupt(fiber))),
        { discard: true },
      )

      return exit
    })

    const first = yield* start({ args, input: Stream.fromQueue(input) })
    let current = first
    /**
     * The end of a turn with a `steerServer`: a message the CLI never read (it came as the CLI was leaving) is asked by
     * a second CLI on the same session, so the turn a person wrote into is the one that answers.
     */
    const goesOn = Effect.fnUntraced(function* (steering: NonNullable<typeof bridge>, exit: Ended) {
      const turn = yield* steering.settle({ exitCode: exit.exitCode, goesOn: !abandons && !(yield* Deferred.isDone(killed)) })
      if (turn.unread.length === 0) {
        yield* steering.end
        return { exit: turn.succeeded ? { exitCode: 0, signal: null } : exit, next: undefined }
      }
      const pictures = turn.unread.flatMap(message => message.pictures)
      const folder = pictures.length === 0 ? '' : yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-steer-' })
      const files = yield* Effect.forEach(pictures, (picture, index) => {
        const file = path.join(folder, `${index + 1}.${picture.mediaType.split('/')[1] ?? 'png'}`)
        return Effect.as(
          fs.writeFile(
            file,
            Uint8Array.from(atob(picture.base64), char => char.charCodeAt(0)),
          ),
          file,
        )
      })
      const next = yield* start({
        args: steering.goOnArgs(args, { sessionId: turn.sessionId, files }),
        input: Stream.make(turn.unread.map(message => message.text).join('\n\n')),
      })

      return { exit, next }
    })
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        let exit = yield* endOf(first)
        while (bridge !== undefined) {
          const turn = yield* goesOn(bridge, exit).pipe(
            Effect.catch(error =>
              Effect.succeed({ exit: { exitCode: null, signal: `the CLI could not go on with your message: ${error.message}` }, next: undefined }),
            ),
          )
          exit = turn.exit
          if (turn.next === undefined) break
          current = turn.next
          // A Kill that arrived between the two CLIs found none to stop.
          if (abandons || (yield* Deferred.isDone(killed))) yield* stopCli(current.child)
          exit = yield* endOf(current)
        }
        yield* log.ended({ exitCode: exit.exitCode, signal: exit.signal, stderr: [...stderr] })
        yield* Deferred.succeed(ended, exit)
      }),
    )

    const cli: Cli = { pid: first.child.pid, kill: options => Effect.suspend(() => current.child.kill(options)) }

    return cli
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
  const countTurn = (line: string, seq: number, at: number) => {
    asks.printed(line, seq, at)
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
  const logEnd = (end: { readonly cause: KeeperEnd['cause']; readonly by?: number | undefined; readonly usedBy?: KeeperEnd['usedBy'] }) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      const by = end.by ?? senderOf(end.cause)
      yield* fs.writeFileString(
        spec.record.replace(/\.json$/u, '.end.jsonl'),
        `${encodeKeeperEnd({ runId: spec.runId, keeper: process.pid, cause: end.cause, ...(by === undefined ? {} : { by }), ...(end.usedBy === undefined ? {} : { usedBy: end.usedBy }), at })}\n`,
        { flag: 'a', mode: 0o600 },
      )
    }).pipe(
      Effect.catchCause(cause => Effect.logWarning('the keeper could not write its end log', { cause: String(cause) })),
      Effect.ignore,
    )
  /**
   * The controlling connections, oldest first: the last one controls stdin, also after it left (a turn it took over from
   * does not write again). A reader-only takes no place here.
   */
  const controllers: Array<symbol> = []
  /** The controlling connections attached now, oldest first, each with the pid its server named. */
  const driving = new Map<symbol, number | undefined>()
  let attached = 0
  /**
   * A warm session that closes takes no further turn. Set in the same step that found nobody attached, and read in the
   * step that counts a connection: a turn is either seen by the close, or told of it (`Welcome.leaving`). Two turns
   * lost their message to a session closed under them (2026-12-24, plans/work/claude-runtime.md D1).
   */
  let leaving = false
  /**
   * The CLI ended and this process still has lines that are nowhere else (`holdUnwritten`): it takes turns again, so one
   * can read them.
   */
  let holding = false
  /**
   * Closes the session for a server making room, or says what still uses it: a turn attached (`others`, the asker not
   * counted) or unanswered, a request the CLI waits on (closing would refuse it for the person), or a working background
   * task. A CLI whose stdin closed under a working task runs on and reads nothing
   * more: on 2026-12-24 the messages to 16 such sessions were lost, and 11 of their turns never ended.
   */
  const closeForRoom = (others: number) => {
    const work = background.summary()
    if (!leaving && (others > 0 || answering)) return 'turn' as const
    if (!leaving && asks.waiting()) return 'ask' as const
    if (!leaving && work.tasks > 0 && !pinnedByPollsOnly(work)) return 'task' as const
    leaving = true
    return null
  }
  /**
   * Whether a turn other than the sender's uses the warm session a `Kill` names. A server that only takes over an old run
   * record knows nothing of the turn another server runs: on 2026-12-24 the 30-minute check of one ended a stale wake turn,
   * and its `Kill` ended the live turn of the other. A server stops its own newest turn as before.
   */
  const usedByAnother = (sender: { readonly me: symbol; readonly pid: number | undefined; readonly reader: boolean }) => {
    if (spec.session === null || leaving) return false
    const others = [...driving].filter(([connection]) => connection !== sender.me)
    if (sender.reader && (others.length > 0 || answering)) return true
    const newest = others.at(-1)?.[1]
    return newest !== undefined && sender.pid !== undefined && newest !== sender.pid
  }
  /** How many controlling connections are attached: while there is none, a reader may answer what the CLI asks. */
  const controlling = yield* Ref.make(0)
  const lastSeen = yield* Ref.make(yield* Clock.currentTimeMillis)
  /** When the last connection left; unlike `lastSeen`, a line the CLI prints does not move it. */
  const leftAt = yield* Ref.make(yield* Clock.currentTimeMillis)
  /** After the CLI's stdin closed: an idle one ends by itself, one that has not within 10 s is stopped if it is still `stuck`. */
  const stopUnlessEnded = Effect.fnUntraced(function* (stuck: () => boolean) {
    if (Option.isSome(yield* Deferred.await(ended).pipe(Effect.timeoutOption('10 seconds')))) return
    if (!stuck()) return
    const child = yield* Deferred.await(spawned)
    if (child !== null) yield* stopCli(child)
  })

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
        const reaps = helloFrame.reap === true && spec.session !== null
        const controls = helloFrame.control !== false && !reaps
        const me = Symbol('connection')
        if (controls) {
          controllers.push(me)
          driving.set(me, caller)
        }
        // `afterEnd`: a turn's message never reached this CLI, whoever stopped that, so the turn goes on in the session like
        // after a dead keeper. A reader has no message there: it hears who stopped the CLI, and resumes nothing a person stopped.
        const { late, afterEnd } = yield* Effect.sync(() => {
          if (!reaps) attached += 1
          return { late: leaving, afterEnd: holding && controls }
        })
        if (controls) yield* Ref.update(controlling, count => count + 1)
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            // A server that only asked for room leaves no trace: the session's quiet time goes on.
            if (reaps) return
            attached -= 1
            driving.delete(me)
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
          printed: log.count(),
          ...(late ? { leaving: true } : {}),
          asks: asks.list(),
        })
        const listen = Effect.gen(function* () {
          while (true) {
            const decoded = decodeClientFrame(yield* Queue.take(frames))
            if (Option.isNone(decoded)) continue
            const frame = decoded.value
            if (frame._tag === 'Ack' && frame.seq > (yield* Ref.get(acked))) {
              yield* Ref.set(acked, frame.seq)
              yield* log.acknowledge(frame.seq)
            }
            const newest = controls && controllers.at(-1) === me
            if (frame._tag === 'Launch' && newest && !(yield* Deferred.isDone(launch))) {
              if (frame.input !== null) yield* toCli(frame.input)
              if (frame.end) yield* Queue.end(input)
              yield* Deferred.succeed(launch, undefined)
            }
            // A wake turn only reads, yet the turn the CLI started may ask: with no live turn attached, its answer is taken.
            if (frame._tag === 'Write' && (newest || (!controls && (yield* Ref.get(controlling)) === 0)))
              yield* spec.steerServer === undefined ? toCli(frame.text) : Queue.offer(steers, frame.text)
            if (frame._tag === 'EndInput' && (newest || reaps)) {
              // On a warm session only a server making room sends it. One from before `reap` connects as a turn does.
              const first = !leaving
              const usedBy = spec.session === null ? null : closeForRoom(reaps ? attached : attached - 1)
              if (usedBy !== null) {
                yield* logEnd({ cause: 'kept', by: caller, usedBy })
                if (reaps) {
                  yield* send({ _tag: 'Kept' })
                  continue
                }
                // It knows no `Kept`: its connection ends, and the turn it took stdin from has it back.
                controllers.splice(controllers.indexOf(me), 1)
                return
              }
              if (endInputBy === undefined) endInputBy = caller
              yield* Queue.end(input)
              // A CLI held by a poll runs on after its stdin closed: it is stopped. One whose poll ended meanwhile writes its report and ends.
              if (spec.session !== null && first) yield* Effect.forkDetach(stopUnlessEnded(() => background.summary().tasks > 0))
            }
            if (frame._tag === 'Kill') {
              if (usedByAnother({ me, pid: caller, reader: frame.reader === true })) {
                yield* logEnd({ cause: 'kept', by: caller, usedBy: 'turn' })
                yield* send({ _tag: 'Kept' })
                if (!controls) continue
                // One from before `Kept` waits for its connection's end, and the turn it took stdin from has it back.
                controllers.splice(controllers.indexOf(me), 1)
                return
              }
              if (killBy === undefined) killBy = caller
              if (spec.session !== null) leaving = true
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
        let sent = helloFrame.after ?? log.count()
        const sendUpTo = (count: number) =>
          log.read(sent, count, line =>
            Effect.suspend(() => {
              sent = line.seq
              return send({ _tag: 'Line', ...line })
            }),
          )
        const stream = Effect.gen(function* () {
          const child = yield* Deferred.await(spawned)
          if (Option.isNone(before)) yield* send({ _tag: 'Launched', childPid: child?.pid ?? null })
          yield* SubscriptionRef.changes(log.printed).pipe(
            Stream.map(count => Option.some(count)),
            Stream.merge(Stream.fromEffect(Effect.as(Deferred.await(ended), Option.none<number>()))),
            Stream.takeUntil(Option.isNone),
            Stream.runForEach(Option.match({ onNone: () => Effect.void, onSome: sendUpTo })),
          )
          const exit = yield* Deferred.await(ended)
          yield* sendUpTo(log.count())
          const asked = !afterEnd && (yield* wasAsked)
          yield* send({ _tag: 'Exit', lines: log.count(), exitCode: exit.exitCode, signal: exit.signal, stderr: [...stderr], asked })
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
  yield* serveSessions({ server, session, connection: Effect.serviceOption(NodeSocket.NetSocket) })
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
   * Waits, once the CLI ended, while lines are neither on disk nor with a server: only this process has them, also when
   * the CLI was stopped or the session killed. It ends when the disk took them, a server read them or says Done, or the
   * installation's folder is gone, where nobody finds this keeper again.
   */
  const holdUnwritten = Effect.gen(function* () {
    yield* Deferred.await(ended)
    if (!log.unsafe(yield* Ref.get(acked))) return
    const over = Effect.gen(function* () {
      const reachable = yield* fs.exists(path.dirname(spec.record)).pipe(Effect.orElseSucceed(() => true))
      const read = yield* Ref.get(acked)

      return yield* Effect.sync(() => {
        holding = reachable && (attached > 0 || log.unsafe(read))
        // A Kill or a server making room set it: a turn told so would wait for this keeper to go instead of reading.
        leaving = !holding
        return leaving
      })
    }).pipe(Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: left => left }))
    yield* Effect.raceFirst(Deferred.await(finished), over)
    leaving = true
  })

  /**
   * A warm session outlives its turns: it stops once nobody attached and its CLI printed nothing for `idleMs`, with no
   * turn left unanswered and no background task running (or past `backgroundPinMs` either way), by closing its CLI's
   * stdin as an idle CLI expects, or when its CLI ended with nobody attached. A CLI that ended with lines no server
   * acknowledged leaves the spool: the turn that resumes the session settles from it.
   *
   * A CLI that waits for an answer is the exception: only a server can give it, and none may come back (the runtime's
   * plugin is off). `unansweredMs` with nobody attached is its only limit, however short `idleMs` is, and it
   * counts from the request when the CLI asked after the last server left. It is then stopped, whatever else it runs, and
   * its spool stays, so a server that does come back resumes the CLI's session. A wake turn's reader counts as attached:
   * it may answer.
   */
  if (spec.session !== null) {
    const session = spec.session
    const idle = Effect.gen(function* () {
      const over = yield* Deferred.isDone(ended)
      const now = yield* Clock.currentTimeMillis
      const left = yield* Ref.get(leftAt)
      const seen = yield* Ref.get(lastSeen)

      // One step from the look at `attached` to `leaving`: a turn that attaches in between would write to a closed CLI.
      return yield* Effect.sync(() => {
        if (attached > 0) return false
        if (over) {
          leaving = true
          return true
        }
        const quiet = now - seen
        const pinned = quiet > session.backgroundPinMs
        if (asks.waiting()) {
          if (now - Math.max(left, asks.askedAt()) <= session.unansweredMs) return false
          idleCause = 'unanswered'
        } else if (quiet > session.idleMs && ((background.summary().tasks === 0 && !answering) || pinned))
          idleCause = pinned && (background.summary().tasks > 0 || answering) ? 'background-pin' : 'idle'
        else return false
        leaving = true

        return true
      })
    }).pipe(Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: reap => reap }))
    const how = yield* Effect.raceAllFirst([
      Effect.as(idle, 'idle' as const),
      // The turn whose CLI ended read all of it and said so: its next CLI takes this keeper's name, so nothing waits here.
      Effect.as(Effect.andThen(Deferred.await(finished), Deferred.await(ended)), 'idle' as const),
      Effect.as(Effect.andThen(Deferred.await(killed), Deferred.await(ended)), 'killed' as const),
    ])
    leaving = true
    if (how === 'idle' && child !== null && !(yield* Deferred.isDone(ended))) {
      if (idleCause === 'unanswered') {
        // Not by closing its stdin: a CLI could take that for a refusal and work on with nobody there.
        yield* stopCli(child)
        yield* Deferred.await(ended)
      } else {
        yield* Queue.end(input)
        yield* stopUnlessEnded(() => true)
      }
    }
    yield* holdUnwritten
    if (how === 'killed') yield* logEnd({ cause: 'kill' })
    else if (idleCause !== undefined) yield* logEnd({ cause: idleCause })
    else yield* logEnd({ cause: endInputBy === undefined ? 'cli-exit' : 'end-input' })
    // Also after a kill: what no server stored is only here.
    const settled = idleCause !== 'unanswered' && (yield* Ref.get(acked)) >= log.count()
    if (settled) yield* log.remove
    return yield* leave
  }

  // Nobody attached for too long: the server that owned this turn is gone and none took it over.
  const abandoned = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis

    return attached === 0 && now - (yield* Ref.get(lastSeen)) > spec.attachTimeoutMs
  }).pipe(Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: gone => gone }))

  const outcome = yield* Effect.raceAll([
    Effect.as(Deferred.await(finished), 'done' as const),
    Effect.as(abandoned, 'abandoned' as const),
    Effect.as(Effect.andThen(Deferred.await(killed), Deferred.await(ended)), 'killed' as const),
  ])
  if (outcome === 'abandoned') abandons = true
  if (outcome === 'abandoned' && child !== null && !(yield* Deferred.isDone(ended))) yield* stopCli(child)
  if (outcome !== 'done') yield* holdUnwritten
  if (outcome === 'killed') yield* logEnd({ cause: 'kill' })
  else if (outcome === 'abandoned') yield* logEnd({ cause: 'abandoned' })
  else yield* logEnd({ cause: endInputBy !== undefined ? 'end-input' : doneBy !== undefined ? 'done' : 'cli-exit' })
  // Only a server that stored the turn's receipt says Done: until then the spool is the turn's evidence.
  if (outcome === 'done') yield* log.remove
  yield* leave
})

/** The keeper run to completion: from a source checkout below, or as `notre __keeper` from a bundle or a compiled binary. */
export const runKeeper = (): void => NodeRuntime.runMain({})(Effect.scoped(program).pipe(Effect.provide(NodeServices.layer)))

if (globalThis.process?.argv[1]?.endsWith('keeper-main.ts') === true) {
  claimProcessName()
  runKeeper()
}
