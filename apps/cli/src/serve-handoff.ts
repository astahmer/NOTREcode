import { Host, titleProcess } from '@notrecode/host'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import {
  bootRecovery,
  type NotrecodeConfig,
  recoveryConcurrency,
  type RestartAsk,
  RestartAsks,
  RestartFailures,
  type RuntimeShape,
  type ServerSocket,
} from '@notrecode/runtime'
import { RecoveryReport, runsLease, runsRecover, runsStart } from '@notrecode/runs/contracts'
import { type ServeRestarted, ServeRestartFailed } from '@notrecode/runtime-contracts/serve-restart'
import { handoverGrace } from '@notrecode/transport'
import { Clock, Config, Deferred, Duration, Effect, Fiber, FileSystem, Option, Path, PubSub, Queue, Ref, Schedule, Schema, Semaphore, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { OutputShape } from './output.ts'
import { restartRecord } from './restart-record.ts'
import { served, type ServeStart } from './served.ts'
import { startSuccessor } from './serve-successor.ts'
import { serviceUnit } from './serve-unit.ts'

/**
 * A `notre serve` restart that interrupts nothing (plans/03-harness.md "Zero-downtime `notre serve` restart", VISION 7.20).
 *
 * The successor (`notre serve --restart`) renames the home's `serve.lock` over with its pid, boots its whole kernel, answers
 * its own page once, then sends the old server SIGUSR2. One the old server started itself (`serve.restart`) inherited its
 * listening socket and accepts on it by then, so no connection is refused; one started in a terminal retries the bind until
 * the old listener is gone (`ServerHandoff` in `@notrecode/runtime`). The old server closes its listener (open WebSockets
 * get 1001, and a page reconnects to the same address with its stream cursors), hands its external CLI turns to their keepers
 * (`agent.external.handover`), lets every other run finish the step it is in (`runs.handover`) and exits; past its drain
 * cap it interrupts the rest, which releases their leases, and the successor resumes them all from the journal once the
 * old pid is gone. nginx's binary upgrade, pm2 `reload` and
 * Caddy's config swap keep the same shape (new first, old drains); SO_REUSEPORT is not used: Node answers ENOTSUP on
 * macOS, and on Linux it lets two homes share one port without a word.
 */

/** How long a handed-off server keeps finishing its runs before it interrupts them: `NOTRECODE_SERVE_DRAIN_MS`, else 15 min. */
const drainCap = Config.option(Config.Int('NOTRECODE_SERVE_DRAIN_MS')).pipe(
  Effect.orElseSucceed(() => Option.none<number>()),
  Effect.map(Option.match({ onNone: () => Duration.minutes(15), onSome: Duration.millis })),
)

/**
 * How long a handed-off server watches its successor before it trusts it: `server.probationMs` (default 30 s), with
 * `NOTRECODE_SERVE_PROBATION_MS` overriding it. A successor that dies before it binds or within it gets the port back.
 */
const probationOf = (config: NotrecodeConfig) =>
  Config.option(Config.Int('NOTRECODE_SERVE_PROBATION_MS')).pipe(
    Effect.orElseSucceed(() => Option.none<number>()),
    Effect.map(Option.match({ onNone: () => Duration.millis(config.server.probationMs ?? 30_000), onSome: Duration.millis })),
  )

/** How often a serving server reads whether the successor its lock names died before it asked for the port. */
const lockPoll = Schedule.spaced('1 second')

/**
 * While a server is handed off it starts nothing: its successor already runs the home's triggers, schedules and chat,
 * and two servers starting the same work would run it twice. One guard on `runs.start` covers every way new work
 * starts (a turn, a trigger, a chat message, a backlog dispatch); a run it already drives keeps going, children included,
 * because those start inside the run. Nor does it recover: a pass adopts runs the successor now owns and starts the turns
 * that read unread input, each one refused here (2026-12-21: 231 refusals in one drain). A rollback recovers again.
 */
const drainGate = (draining: Ref.Ref<boolean>) =>
  definePlugin({
    id: 'serve-drain-gate',
    version: '0.1.0',
    setup: Effect.succeed([
      whenLoaded(
        contribute(runsStart).admit({
          name: 'handed-off',
          guard: () =>
            Effect.map(Ref.get(draining), handedOff =>
              handedOff
                ? Verdict.deny('this `notre serve` handed its port to a successor and starts no new run; call the server at the same address again')
                : Verdict.allow,
            ),
        }),
      ),
      whenLoaded(
        contribute(runsRecover).admit({
          name: 'handed-off',
          guard: () =>
            Effect.map(Ref.get(draining), handedOff =>
              handedOff
                ? Verdict.deny('this `notre serve` handed its port to a successor, which recovers the runs; call it at the same address')
                : Verdict.allow,
            ),
        }),
      ),
    ]),
  })

/** Where this server answers, and the socket a successor inherits to answer there too. */
export interface ServedSocket {
  readonly url: string
  readonly socket: Effect.Effect<Option.Option<ServerSocket>>
}

/** How long a successor waits for the old listener to close once asked. */
const handoffWithin = Duration.seconds(10)

/** How often the draining server reads its leases, and a successor reads whether the old pid is gone. */
const drainPoll = Schedule.spaced('250 millis')

const DrivingRuns = Schema.Struct({ runIds: Schema.Array(Schema.String) })

/** The run ids `operation` answers; none when the runs plugin is off. Any other failure stays one: it never means "no runs". */
const runIdsOf = (kernel: KernelShape, operation: string) =>
  kernel.invokeEncoded(operation, {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(DrivingRuns)),
    Effect.map(answer => answer.runIds),
    Effect.catch(error =>
      error._tag === 'ResolutionError' && error.kind === 'UnknownOperation' ? Effect.succeed<ReadonlyArray<string>>([]) : Effect.fail(error),
    ),
  )

/** The runs this process holds a live lease on, for the drain and the exit guard; it fails when they cannot be read. */
const readDriven = (kernel: KernelShape) => runIdsOf(kernel, 'runs.driving')

const reasonOf = (error: Effect.Error<ReturnType<typeof runIdsOf>>) =>
  error._tag === 'OperationDenied' || error._tag === 'ApprovalRequired' ? error.reason : error.message || error._tag

/**
 * Asks every run this server drives to stop at its next step (`runs.handover`) and answers the runs it drove. None when
 * that failed, asked again a few times for a busy database: what runs is then unknown, not nothing, and the caller drains.
 */
const handOverRuns = (kernel: KernelShape) =>
  runIdsOf(kernel, 'runs.handover').pipe(
    Effect.retry({ schedule: drainPoll, times: 4 }),
    Effect.asSome,
    Effect.catch(error =>
      Effect.logWarning(
        `serve: could not ask the runs to stop at their next step (${reasonOf(error)}); this server keeps finishing them until they end or the drain cap passes`,
      ).pipe(Effect.annotateLogs({ error: error._tag }), Effect.as(Option.none<ReadonlyArray<string>>())),
    ),
  )

/**
 * Hands the external CLI turns this server follows through a keeper to the successor (`agent.external.handover`): their
 * CLIs keep running under their keepers and the successor re-attaches, so the drain does not wait for them. None when
 * the agent runtimes are off. With `warmOnly` (a plain stop, not a take-over), only a warm session's turn is marked: the
 * keeper keeps that CLI, while a turn's own keeper still stops its CLI when the server leaves.
 */
const handOverOnce = (kernel: KernelShape, options: { readonly warmOnly?: boolean } = {}) =>
  kernel.invokeEncoded('agent.external.handover', options.warmOnly === true ? { warmOnly: true } : {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(DrivingRuns)),
    Effect.map(answer => new Set(answer.runIds)),
  )

const handOver = (kernel: KernelShape, options: { readonly warmOnly?: boolean } = {}) =>
  handOverOnce(kernel, options).pipe(
    Effect.catch(error =>
      error._tag === 'ResolutionError' && error.kind === 'UnknownOperation'
        ? Effect.succeed(new Set<string>())
        : Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const reason = error._tag === 'OperationDenied' || error._tag === 'ApprovalRequired' ? error.reason : error.message || error._tag
            yield* Effect.logWarning(`serve: could not hand the CLI turns to their keepers (${reason}); the drain cap stops their CLIs`).pipe(
              Effect.annotateLogs({ correlationId: invocation.correlationId, error: error._tag }),
            )

            return new Set<string>()
          }),
    ),
  )

/**
 * Waits until this server drives nothing but the CLI turns it handed over, or the cap passed (`capped`): the caller's
 * scope then closes, which stops every CLI whose turn was not handed over. A keeper turn can start after the first
 * handover (a recovery watch adopting a released run), so each read hands over again, and so does the end of the drain.
 * `handed` names the runs handed over. A read that fails says nothing about the runs, so the drain reads again until one
 * answers or the cap passes, and logs the first failure only.
 */
const drain = Effect.fn('serve drain')(function* (options: {
  readonly kernel: KernelShape
  readonly handed: ReadonlySet<string>
  readonly cap: Duration.Duration
}) {
  const handed = new Set(options.handed)
  const mark = (ids: ReadonlySet<string>) => ids.forEach(id => handed.add(id))
  const warned = yield* Ref.make(false)
  const read = readDriven(options.kernel).pipe(
    Effect.asSome,
    Effect.catch(error =>
      Effect.gen(function* () {
        if (!(yield* Ref.getAndSet(warned, true)))
          yield* Effect.logWarning(
            `serve: could not read which runs this server still drives (${reasonOf(error)}); it keeps draining until a read answers`,
          ).pipe(Effect.annotateLogs({ error: error._tag }))

        return Option.none<ReadonlyArray<string>>()
      }),
    ),
  )
  const left = yield* handOverOnce(options.kernel).pipe(
    Effect.orElseSucceed(() => new Set<string>()),
    Effect.tap(ids => Effect.sync(() => mark(ids))),
    Effect.andThen(read),
    Effect.repeat({ schedule: drainPoll, until: ids => Option.isSome(ids) && ids.value.every(id => handed.has(id)) }),
    Effect.timeoutOption(options.cap),
  )
  mark(yield* handOver(options.kernel))

  return { capped: Option.isNone(left), handed }
})

/**
 * The end of a hand-off: stops every run at its next step and waits for what is left. `announce` hears how many runs are
 * left first, or none when the handover failed and nobody knows; only a known zero skips the drain.
 */
const finishRuns = Effect.fn('serve finish runs')(function* <E, R>(options: {
  readonly kernel: KernelShape
  readonly handed: ReadonlySet<string>
  readonly cap: Duration.Duration
  readonly announce: (left: Option.Option<number>) => Effect.Effect<void, E, R>
}) {
  // The runs this server was driving when it handed over, not what a fresh read finds once they released their
  // leases at the step boundary: that read answered 0 while three turns were mid-step (2026-12-15 11:47).
  const left = Option.map(yield* handOverRuns(options.kernel), ids => ids.filter(id => !options.handed.has(id)).length)
  yield* options.announce(left)
  if (Option.contains(left, 0)) return { capped: false }

  return { capped: (yield* drain(options)).capped }
})

const portOf = (url: string) => new URL(url).port

/** How a successor takes the port: with the socket it inherited, else by asking the pid it replaced to let go and retrying for a while. */
const handoffTo = (options: { readonly previous: number; readonly socket: ServerSocket | undefined }) => ({
  socket: options.socket,
  ask: Effect.gen(function* () {
    const host = yield* Host
    yield* host.signal({ pid: options.previous, signal: 'SIGUSR2' })
  }),
  within: handoffWithin,
})

/**
 * A successor that renamed the lock and then died before it asked for the port (a crash at boot): the lock names a dead
 * pid while this server still serves. Take the lock back, so the home keeps exactly one server and `notre serve` refuses a
 * second one. Runs only while this server holds its port.
 */
const healLock = (options: { readonly home: string; readonly url: string; readonly out: OutputShape }) =>
  Effect.gen(function* () {
    const host = yield* Host
    const holder = yield* served.holder(options.home)
    // A successor that failed its boot cleanly removed the lock on its way out; one that crashed left its pid in it.
    if (Option.isSome(holder) && (holder.value === host.pid || (yield* host.isAlive(holder.value)))) return
    yield* served.reclaim(options.home)
    const who = Option.match(holder, { onNone: () => 'the next `notre serve`', onSome: pid => `the next \`notre serve\` (pid ${String(pid)})` })
    yield* options.out.status(`${who} stopped before it took ${options.url}; this server keeps serving it`)
  }).pipe(
    Effect.catchCause(cause => Effect.logWarning('serve: could not check the successor named in serve.lock', cause)),
    Effect.repeat(lockPoll),
    Effect.asVoid,
  )

/** What the probation watch saw: the successor died (when), or it lived through the whole window. */
type Probation = { readonly _tag: 'Died'; readonly pid: number } | { readonly _tag: 'Kept' }

/** Watches the successor for the probation window: `Died` as soon as its pid is gone, `Kept` once the window passed. */
const watchSuccessor = (options: { readonly successor: Option.Option<number>; readonly probation: Duration.Duration }) =>
  Effect.gen(function* () {
    const host = yield* Host
    if (Option.isNone(options.successor) || options.successor.value === host.pid) return { _tag: 'Kept' } satisfies Probation
    const pid = options.successor.value
    const died = yield* host.isAlive(pid).pipe(Effect.repeat({ schedule: drainPoll, while: alive => alive }), Effect.timeoutOption(options.probation))

    return Option.isSome(died) ? ({ _tag: 'Died', pid } satisfies Probation) : ({ _tag: 'Kept' } satisfies Probation)
  }).pipe(Effect.withSpan('serve handoff probation'))

/**
 * The successor died within probation: bind the address again, name this server in the lock and the served record,
 * start work again, and take back the runs the successor leased through the journal's lease fence (each one once its
 * dead owner's lease lapses, with a new claim epoch, so nothing it committed runs twice).
 */
const rollBack = (options: {
  readonly kernel: KernelShape
  readonly runtime: RuntimeShape
  readonly url: string
  readonly out: OutputShape
  readonly draining: Ref.Ref<boolean>
  readonly handedOver: Ref.Ref<boolean>
  readonly successor: number
  readonly hot: boolean
  readonly version: string | undefined
  readonly explicitHost: string | undefined
  readonly start: ServeStart
}) =>
  Effect.gen(function* () {
    const home = options.runtime.config.home
    yield* options.runtime.rebind
    yield* served.reclaim(home)
    yield* served.record({
      home,
      url: options.url,
      hot: options.hot,
      version: options.version,
      explicitHost: options.explicitHost,
      password: options.runtime.homePassword,
      start: options.start,
    })
    yield* Ref.set(options.draining, false)
    yield* Ref.set(options.handedOver, false)
    titleProcess(`notre serve :${portOf(options.url)}`)
    yield* options.out.status(
      `the next \`notre serve\` (pid ${String(options.successor)}) died within its probation; ${options.url} is served by this server again`,
    )
    yield* bootRecovery({
      recover: options.kernel
        .invokeEncoded('runs.recover', { concurrency: recoveryConcurrency })
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(RecoveryReport))),
      lease: runId => options.kernel.invoke(runsLease, { runId }),
    })
  }).pipe(Effect.withSpan('serve handoff rollback'))

/** `a4f1b8f1` from a checkout's `0.0.3 (source a4f1b8f1fbec)`, else the version as recorded. */
/**
 * The old server's side, raced against its stop signals: on SIGUSR2 it stops starting work, lets the port go, retitles
 * itself for whoever reads a process list (golden rule 13: it names the server it handed over to), and watches its
 * successor through probation. A successor that dies in that window gets the port back from this server (`rollBack`),
 * which then serves on as before. Otherwise it returns once its runs finished or the cap passed; its caller's scope then
 * closes as on any stop, which interrupts what is left and releases its leases.
 */
const whenHandedOff = (options: {
  readonly kernel: KernelShape
  readonly runtime: RuntimeShape
  readonly url: string
  readonly out: OutputShape
  readonly draining: Ref.Ref<boolean>
  /** True from the moment the port is let go until a rollback; `draining`, which refuses new runs, follows `handoverGrace` later. */
  readonly handedOver: Ref.Ref<boolean>
  readonly hot: boolean
  readonly version: string | undefined
  readonly explicitHost: string | undefined
  readonly start: ServeStart
}) =>
  Effect.gen(function* () {
    const host = yield* Host
    const home = options.runtime.config.home
    // One subscription for the server's life: a SIGUSR2 between two takeovers is queued, never the default (exit).
    const asked = yield* Queue.unbounded<void>()
    yield* host.onSignal('SIGUSR2').pipe(
      Stream.runForEach(() => Queue.offer(asked, undefined)),
      Effect.forkScoped,
    )
    const probation = yield* probationOf(options.runtime.config)
    for (;;) {
      yield* Effect.raceFirst(Queue.take(asked), healLock({ home, url: options.url, out: options.out }))
      const successor = yield* served.holder(home)
      const next = Option.match(successor, { onNone: () => 'its successor', onSome: pid => `pid ${String(pid)}` })
      // `notre serve stop --drain`: the same drain with nobody to hand to, so nothing is restarted or put on probation.
      const alone = Option.isNone(successor) || successor.value === host.pid
      yield* Ref.set(options.handedOver, true)
      yield* options.runtime.release
      titleProcess(`notre serve :${portOf(options.url)} draining for ${next}`)
      yield* options.out.status(
        alone
          ? `draining ${options.url}: stopped taking work`
          : `handed ${options.url} to ${next}; watching it for ${Duration.format(probation)} before trusting it`,
      )
      // A request that was on its way here is answered as before (`handoverGrace`), a turn it starts included.
      const settled = yield* watchSuccessor({ successor, probation: handoverGrace })
      if (settled._tag === 'Kept') yield* Ref.set(options.draining, true)
      const watched = settled._tag === 'Died' ? settled : yield* watchSuccessor({ successor, probation })
      if (watched._tag === 'Died') {
        yield* rollBack({ ...options, successor: watched.pid })
        continue
      }
      const cap = yield* drainCap
      // A unit's main process until now: the unit keeps supervising the server that serves (`./serve-unit.ts`).
      if (Option.isSome(successor)) yield* serviceUnit.handMainPid(successor.value)
      // The successor proved itself: it starts the trigger supervisor, the chat listener and the relay connection now, so
      // this server stops its own. CLI turns move to it through their keepers, and every other run finishes the step it is
      // in and stops at the next one, its lease released for the successor (`runs.handover`); the drain then waits for
      // steps, not whole turns.
      yield* options.runtime.stopBackground
      // The fleet coordinator's pinned port goes to the successor too: its workers finish what they hold here, then
      // rejoin there. Without it the draining server kept the port and every worker for the whole drain.
      const fleet = yield* Effect.forkChild(options.kernel.invokeEncoded('fleet.handover', { timeoutMs: Duration.toMillis(cap) }).pipe(Effect.ignore))
      const handed = yield* handOver(options.kernel)
      // Beside the drain, never before it: a successor that boots slowly records its build after this server let go.
      const restarted =
        alone || Option.isNone(successor)
          ? Effect.void
          : Effect.gen(function* () {
              const at = yield* Clock.currentTimeMillis
              const to = yield* restartRecord.versionServedBy({ home, pid: successor.value, within: '30 seconds' })
              yield* options.out.status(restartRecord.restartedLine({ at, from: options.version, to, pid: next }))
            })
      const said = yield* Effect.forkChild(restarted)
      if (!alone) {
        // A restart that serves forgets the one that failed before it.
        yield* RestartFailures.clear(home).pipe(Effect.ignore)
      }
      const announce = (left: Option.Option<number>) => {
        const what = Option.match(left, { onNone: () => 'the runs it still drives', onSome: count => `the current step of ${String(count)} run(s)` })
        const finishing = `finishing ${what} before exiting (at most ${Duration.format(cap)})`

        return options.out.status(
          alone ? finishing : `${next} passed its probation${handed.size === 0 ? '' : ` and re-attaches to ${String(handed.size)} CLI turn(s)`}; ${finishing}`,
        )
      }
      const drained = yield* finishRuns({ kernel: options.kernel, handed, cap, announce })
      if (drained.capped) yield* options.out.status(`drain cap reached: interrupting what this server still drives; ${next} resumes it from the journal`)
      yield* Fiber.join(said)

      return yield* Fiber.join(fleet)
    }
  }).pipe(Effect.withSpan('serve handoff drain'))

/**
 * The successor's side of probation: the trigger supervisor, the chat listener and the relay connection start once the
 * server it replaced trusts it (the same window that server watches) or is gone, so they never run in both and a rollback
 * leaves them where they were.
 */
const startBackgroundWhenTrusted = (options: { readonly runtime: RuntimeShape; readonly previous: number }) =>
  Effect.gen(function* () {
    const host = yield* Host
    const probation = yield* probationOf(options.runtime.config)
    yield* Effect.raceFirst(Effect.sleep(probation), host.isAlive(options.previous).pipe(Effect.repeat({ schedule: drainPoll, while: alive => alive })))
    yield* options.runtime.startBackground
  }).pipe(Effect.withSpan('serve takeover background'))

/**
 * A serving server's catch-up pass for the runs no project claims: one started over HTTP records no project, so the
 * project-scoped pass at boot never lists it, and a warm turn's keeper can outlive the server that drove it. After a
 * take-over it also waits for the replaced pid to leave first: that server's drives still hold their leases until then.
 */
const recoverUnclaimed = (options: { readonly kernel: KernelShape; readonly previous: number | undefined }) =>
  Effect.gen(function* () {
    const host = yield* Host
    if (options.previous !== undefined) yield* host.isAlive(options.previous).pipe(Effect.repeat({ schedule: drainPoll, while: alive => alive }))
    // Every run the previous server drove, whatever project it recorded: one started over HTTP records none, and a
    // project-scoped pass (the boot's) never lists it.
    const invocation = yield* CurrentInvocation
    const { project: _project, ...unscoped } = invocation.scope
    const recover = options.kernel
      .invokeEncoded('runs.recover', {})
      .pipe(withInvocation({ ...invocation, scope: unscoped }), Effect.flatMap(Schema.decodeUnknownEffect(RecoveryReport)))
    // The pass adopts a run by driving it to its end, and an external turn is minutes or hours: it runs in this server's
    // scope (bootRecovery forks it, and its lease watch re-passes a run the dead server still leased), never under a
    // timeout. A pass cut at a fixed cap released the adopted run's lease and left it `running` with no driver, which is
    // the 2026-12-12 stuck warm turn: the keeper kept the CLI and nothing ever read its answer.
    // The watch outlives this fiber (a pass rides an adopted run to its end), so it is forked into the caller's scope,
    // which has to close before the runtime does: an adopted run gives up its lease through the open database.
    const lease = (runId: string) => options.kernel.invoke(runsLease, { runId }).pipe(withInvocation({ ...invocation, scope: unscoped }))
    yield* bootRecovery({ recover, lease })
  }).pipe(Effect.withSpan('serve takeover recover'))

/**
 * `serve.restart` in the `notre serve` process (the runtime plugin defines it everywhere and answers "no server here"
 * elsewhere): start the successor on the address this server bound, once it is bound: a `--hot` core save made while this
 * server still boots (a successor itself) hands over as soon as it serves. A successor that dies while this server still
 * holds the address (before it asked for it, or rolled back) is published on `servingAgain`. Its services and scope are
 * captured once, so the effect the runtime holds needs none.
 *
 * One successor at a time: a restart asked for while the last one's successor still boots answers with that one. Two of
 * them claimed the home in turn and took the port from each other. When the command was built again since that successor
 * started, it runs an older build than the one asked for: it is stopped, and the next one starts.
 */
const restartWith = Effect.fn('serve restart prepare')(function* (options: {
  readonly home: string
  readonly address: Deferred.Deferred<ServedSocket>
  readonly host: string | undefined
  readonly ownerPipe: boolean
  readonly hot: boolean
  readonly profile?: string | undefined
  /** Whether a successor holds the port now (`whenHandedOff`). */
  readonly handedOver: Ref.Ref<boolean>
  readonly servingAgain: PubSub.PubSub<void>
}) {
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>()
  const host = yield* Host
  const scope = yield* Effect.scope
  /**
   * Once `pid` is gone, waits until this server serves again (it never let go, or rolled back), then records why the
   * successor stopped from what it printed since `offset`, so the Update panel says the restart failed and why (owner
   * 2026-12-14: it kept saying "restart the server to run it"). One it handed to for good never comes back here.
   */
  const watchSuccessor = Effect.fn('serve successor watch')(function* (started: { readonly pid: number; readonly log: string; readonly offset: number }) {
    yield* host.isAlive(started.pid).pipe(Effect.repeat({ schedule: drainPoll, while: alive => alive }))
    // Stopped for a newer build: the restart goes on with the next one.
    if (!Option.exists(yield* Ref.get(booting), last => last.started.nextPid === started.pid)) return
    yield* Ref.get(options.handedOver).pipe(Effect.repeat({ schedule: drainPoll, until: handedOff => !handedOff }))
    const said = RestartFailures.describe({
      output: yield* RestartFailures.outputSince(started.log, started.offset),
      log: started.log,
      retry: 'press Retry restart in the Update panel, or run `notre serve --restart`',
    })
    yield* RestartFailures.write(options.home, { at: yield* Clock.currentTimeMillis, nextPid: started.pid, target: null, ...said, log: started.log }).pipe(
      Effect.ignore,
    )
    yield* PubSub.publish(options.servingAgain, undefined)
  })
  const booting = yield* Ref.make(Option.none<{ readonly started: ServeRestarted; readonly build: string }>())
  const oneAtATime = yield* Semaphore.make(1)
  /** The file this server's command runs from, as it is now: a new build of the command replaces it. */
  const installedBuild = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { size, mtime } = yield* fs.stat(host.script ?? host.execPath)

    return `${String(size)} ${String(Option.getOrUndefined(mtime)?.getTime())}`
  }).pipe(Effect.orElseSucceed(() => 'unknown'))
  /** The successor that already boots `build`; one that boots an older build is stopped first, and this server keeps the home. */
  const stillBooting = Effect.fn('serve restart under way')(function* (build: string) {
    const last = yield* Ref.get(booting)
    if (Option.isNone(last)) return undefined
    const { started } = last.value
    if (!(yield* host.isAlive(started.nextPid))) return undefined
    if (last.value.build === build) return started
    if (yield* Ref.get(options.handedOver)) return undefined
    yield* Ref.set(booting, Option.none())
    yield* host.signal({ pid: started.nextPid, signal: 'SIGTERM' }).pipe(Effect.ignore)
    yield* host.isAlive(started.nextPid).pipe(Effect.repeat({ schedule: drainPoll, while: alive => alive }), Effect.timeoutOption(handoffWithin))
    yield* served.reclaim(options.home).pipe(
      Effect.mapError(
        error =>
          new ServeRestartFailed({
            message: `the next server on an older build was stopped, but this one could not take its lock back: ${error.message}`,
            hint: `Check that ${options.home} can be written and has free space, then restart again. This server keeps serving.`,
          }),
      ),
    )

    return undefined
  })

  const restart = Effect.fn('serve restart')(function* (ask: RestartAsk) {
    const mine = Option.filter(yield* served.recorded(options.home), record => record.pid === host.pid)
    yield* RestartAsks.record({
      home: options.home,
      ask,
      pid: host.pid,
      build: restartRecord.shortVersion(Option.getOrUndefined(mine)?.version),
    })
    const { url, socket } = yield* Deferred.await(options.address)
    const build = yield* installedBuild
    const underWay = yield* stillBooting(build)
    if (underWay !== undefined) return underWay
    const path = yield* Path.Path
    const offset = yield* RestartFailures.logSize(path.join(options.home, 'logs', 'serve.log'))
    const started = yield* startSuccessor({
      home: options.home,
      url,
      host: options.host,
      previousPid: host.pid,
      ownerPipe: options.ownerPipe,
      hot: options.hot,
      profile: options.profile,
      socket: Option.getOrUndefined(yield* socket),
    })
    yield* Ref.set(booting, Option.some({ started, build }))
    yield* Effect.forkIn(watchSuccessor({ pid: started.nextPid, log: started.log, offset }), scope)

    return started
  })

  return (ask: RestartAsk) => restart(ask).pipe(oneAtATime.withPermit, Effect.provideContext(services), Effect.provideService(Host, host))
})

export const serveHandoff = {
  handoffTo,
  handOver,
  readDriven,
  drain,
  finishRuns,
  whenHandedOff,
  recoverUnclaimed,
  startBackgroundWhenTrusted,
  restartWith,
  drainGate,
} as const
