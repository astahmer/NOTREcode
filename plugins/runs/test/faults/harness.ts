/**
 * The crash-injection harness of the runs fault suite: one durable run driven through simulated process lifetimes on
 * one scratch SQLite file, with a crash armed at any journal write, a ledger of the side effects it really made, and
 * the invariants a crash must not break.
 *
 * A lifetime is a fresh kernel and SQLite connection on the same file: exactly what a restart is. A crash interrupts
 * the process at its chosen write (through the test's `Statement` transformer, see `sql-faults.ts`); recovery then runs
 * like it does at boot. Production code is untouched: the kernel, the runs engine and the database are the real ones.
 *
 * API for the rest of `test/faults/`:
 * - `runSchedule(schedule)` drives one schedule and reads the run's end state back.
 * - `baselineOf(steps)` is the same run without a crash, memoized per step list: what I2 compares against.
 * - `checkInvariants(outcome, baseline, outcome.ledger, outcome.committedAtStart)` lists the I1–I6 violations.
 * - `formatFailure({ schedule, outcome, violations })` is the message every assertion uses.
 */
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schedule as EffectSchedule, Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { activity, awaitEvent, awaitTimer, type RunControl, runKind, RunScope } from '../../src/authoring.ts'
import {
  recoverRuns,
  ActivityTimedOut,
  runsStop,
  runsPlugin,
  runsResume,
  runsRetry,
  runsSignal,
  runsStart,
  runsTimeline,
  SkipRejected,
  type TimelineEntry,
} from '../../src/index.ts'
import { RunLifecycle } from '../../src/run-machine.ts'
import { platform, scratch } from '../fixtures.ts'
import { type CrashPoint, makeSqlFaults, type SqlFaults, withoutSqlFaults, withSqlFaults } from './sql-faults.ts'

export { platform }

/** The one run under test; each schedule gets its own scratch database. */
const RUN_ID = 'r'
const KIND = 'faults.saga'
/** Short enough that a crashed driver's lease lapses in one simulated restart; the heartbeat well under it, as the README asks. */
const LEASE = 1_000
const HEARTBEAT = 400

/** A step of a schedule: what the driver does, in order, across lifetimes. */
export type Step =
  | { readonly _tag: 'start'; readonly timeoutMillis?: number }
  | { readonly _tag: 'signal'; readonly data: number }
  | { readonly _tag: 'jump'; readonly millis: number }
  | { readonly _tag: 'cancel' }
  | { readonly _tag: 'retry' }
  | { readonly _tag: 'restart' }

export interface Schedule {
  readonly steps: ReadonlyArray<Step>
  /** At most one crash per lifetime: a crash ends that lifetime. */
  readonly crashes: ReadonlyArray<{ readonly lifetime: number; readonly at: CrashPoint }>
  /** Fail the next `times` writes matching `match` in lifetime `lifetime` with a SQLite `SqlError` (busy). */
  readonly busy?: { readonly lifetime: number; readonly match: RegExp; readonly times: number } | undefined
  /** Hold B's first execution, resume the run from a second kernel, then let it through: the first driver's write is fenced. */
  readonly stealAtB?: boolean | undefined
  /** Re-issue a crashed step in the next lifetime (default true); false for a crash that happened after its signal landed. */
  readonly retryCrashedStep?: boolean | undefined
  /** Fail B's first `failB` executions with a retryable error. */
  readonly failB?: number | undefined
}

interface LedgerEntry {
  readonly lifetime: number
  readonly key: string
  readonly kind: 'do' | 'undo'
  readonly outcome: 'applied' | 'reconciled'
}

interface Hold {
  readonly key: string
  readonly reached: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
  used: boolean
  /**
   * True only while a step is being raced. A recovery pass drives the run outside every step, and a hold it ran into would
   * wait for a release nothing is there to give: the schedule then hangs with no live handle and node exits 0 silently.
   */
  armed: boolean
}

/** What the run's activities really did, across every lifetime: the side effects a crash must not duplicate or lose. */
export interface Ledger {
  lifetime: number
  readonly entries: Array<LedgerEntry>
  readonly failures: Map<string, number>
  hold: Hold | undefined
}

/** A step that fails on purpose: typed and retryable, so the activity's `retry` schedule sees it. */
class StepFailed extends Schema.TaggedError<StepFailed>()('StepFailed', { message: Schema.String }) {}

const Unit = Schema.Struct({ key: Schema.String })

/** One idempotent side effect: applied once per key, reconciled by every later run, so a re-run after a crash is visible. */
const record = (ledger: Ledger, kind: 'do' | 'undo', key: string): Effect.Effect<{ readonly key: string }, StepFailed> =>
  Effect.suspend(() => {
    const failed = ledger.failures.get(key) ?? 0
    if (failed > 0) {
      ledger.failures.set(key, failed - 1)
      return Effect.fail(new StepFailed({ message: `${key} failed on purpose (${failed - 1} failures left)` }))
    }
    const applied = ledger.entries.some(entry => entry.kind === kind && entry.key === key && entry.outcome === 'applied')
    ledger.entries.push({ lifetime: ledger.lifetime, key, kind, outcome: applied ? 'reconciled' : 'applied' })
    return Effect.succeed({ key })
  })

const holdGate = (ledger: Ledger, key: string) => {
  const hold = ledger.hold
  return hold !== undefined && hold.armed && hold.key === key && !hold.used
    ? Effect.andThen(
        Effect.sync(() => {
          hold.used = true
        }),
        Effect.andThen(Deferred.succeed(hold.reached, undefined), Deferred.await(hold.release)),
      )
    : Effect.void
}

/** One activity's real side effect: held when the schedule asks, otherwise applied once and reconciled after that. */
const sideEffect =
  (ledger: Ledger) =>
  (context: { readonly idempotencyKey: string }): Effect.Effect<{ readonly key: string }, StepFailed> =>
    Effect.andThen(holdGate(ledger, context.idempotencyKey), record(ledger, 'do', context.idempotencyKey))

const undo =
  (ledger: Ledger) =>
  (_result: typeof Unit.Type, context: { readonly idempotencyKey: string }): Effect.Effect<{ readonly key: string }, StepFailed> =>
    record(ledger, 'undo', context.idempotencyKey)

/** The scenario body: two compensable steps around a named event, then two timers (B3 only spins once the run parks twice). */
const harnessPlugin = (ledger: Ledger) =>
  definePlugin({
    id: 'faults-saga',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: KIND,
        description: 'A, a named event, a retried B, two durable timers, C: two timers so a stale unsettled wait makes the timer spin.',
        input: Schema.Struct({}),
        output: Schema.Struct({ event: Schema.String }),
        run: (): Effect.Effect<{ readonly event: string }, StepFailed | ActivityTimedOut | SkipRejected | RunControl, RunScope> =>
          Effect.gen(function* () {
            yield* activity('A', sideEffect(ledger), { output: Unit, compensate: undo(ledger) })
            const event = yield* awaitEvent('go', { timeout: '1 day' })
            yield* activity('B', sideEffect(ledger), { output: Unit, compensate: undo(ledger), retry: EffectSchedule.recurs(2) })
            yield* awaitTimer({ duration: '1 hour' })
            yield* activity('C', sideEffect(ledger), { output: Unit })
            yield* awaitTimer({ duration: '1 hour' })

            return { event: event._tag === 'Received' ? JSON.stringify(event.data) : 'timed-out' }
          }),
      }),
    ]),
  })

/** Yields until the fibers a step forked (the timer fiber, a heartbeat) have finished their synchronous SQLite work. */
const settle = Effect.repeat(Effect.yieldNow, { times: 200 })

/**
 * A one-day timer poll: every wait in these schedules is parked in this process, and a parked wait wakes the timer fiber
 * at once, so it sleeps exactly until the deadline. The default 30 s poll would re-run its queries 2 880 times per
 * simulated day (TestClock pops each poll sleep inside one adjust), which dominates a sweep for no added coverage.
 */
const runsOptions = () => runsPlugin({ lease: LEASE, heartbeat: HEARTBEAT, storageWarning: false, timerPollInterval: '1 day' })

// ---------------------------------------------------------------------------------------------------------------
// Reading the journal: every read goes through `withoutSqlFaults`, or it would count and crash (trap 4).

const RunRow = Schema.Struct({
  state: Schema.String,
  snapshot: Schema.String,
  output: Schema.NullOr(Schema.String),
  compensation: Schema.NullOr(Schema.String),
  epoch: Schema.Number,
})
type RunRow = typeof RunRow.Type

const decodeRun = Schema.decodeUnknownEffect(Schema.Array(RunRow))
const decodeNamed = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ name: Schema.String })))
const decodeCounted = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ count: Schema.Number })))
const decodeKeyed = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ key: Schema.String })))
const decodeSignals = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ signal_id: Schema.String })))
const decodeOutput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/** Runs a read with the journal client and no fault transformer in scope. */
const query = <A, E, R>(read: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, R>) => withoutSqlFaults(Effect.flatMap(SqlClient.SqlClient, read))

const selectRun = (sql: SqlClient.SqlClient) =>
  Effect.flatMap(sql`SELECT state, snapshot, output, compensation, epoch FROM runs WHERE run_id = ${RUN_ID}`, decodeRun)

const committedNames = (sql: SqlClient.SqlClient) =>
  Effect.map(Effect.flatMap(sql`SELECT name FROM run_activities ORDER BY committed_at, name`, decodeNamed), rows => rows.map(row => row.name))

const openWaitKeys = (sql: SqlClient.SqlClient) =>
  Effect.map(Effect.flatMap(sql`SELECT key FROM run_waits WHERE run_id = ${RUN_ID} AND settled_at IS NULL ORDER BY created_at, key`, decodeKeyed), rows =>
    rows.map(row => row.key),
  )

const wakeSignalIds = (sql: SqlClient.SqlClient) =>
  Effect.map(Effect.flatMap(sql`SELECT signal_id FROM run_signals WHERE run_id = ${RUN_ID} AND kind = 'wake' ORDER BY signal_id`, decodeSignals), rows =>
    rows.map(row => row.signal_id),
  )

const unconsumedSignals = (sql: SqlClient.SqlClient) =>
  Effect.map(
    Effect.flatMap(sql`SELECT COUNT(*) AS count FROM run_signals WHERE run_id = ${RUN_ID} AND consumed_at IS NULL AND kind != 'skip'`, decodeCounted),
    rows => rows[0]?.count ?? 0,
  )

const stateOf = (row: RunRow) => RunLifecycle.read(row.snapshot).state

interface Reader {
  readonly run: Effect.Effect<Option.Option<RunRow>>
  readonly waits: Effect.Effect<ReadonlyArray<string>>
  readonly committed: Effect.Effect<ReadonlyArray<string>>
}

const makeReader = (db: string): Effect.Effect<Reader, never, Scope.Scope> =>
  Effect.map(Effect.orDie(Layer.build(SqlitePlatform.node({ filename: db }))), (services: Context.Context<SqlClient.SqlClient>) => ({
    run: Effect.provideContext(
      query(sql => Effect.map(selectRun(sql), rows => Option.fromUndefinedOr(rows[0]))),
      services,
    ).pipe(Effect.orDie),
    waits: Effect.provideContext(
      query(sql => openWaitKeys(sql)),
      services,
    ).pipe(Effect.orDie),
    committed: Effect.provideContext(
      query(sql => committedNames(sql)),
      services,
    ).pipe(Effect.orDie),
  }))

export interface Outcome {
  readonly state: string
  readonly reason: string | null
  readonly output: unknown
  readonly compensation: string | null
  /** Activity names the journal committed, compensation steps included. */
  readonly committed: ReadonlyArray<string>
  /** `kind:key` of the side effects that ran for the first time, sorted. */
  readonly applied: ReadonlyArray<string>
  readonly wakeSignals: ReadonlyArray<string>
  readonly unconsumed: number
  readonly unsettledWaits: ReadonlyArray<string>
  readonly epoch: number
  readonly errors: ReadonlyArray<string>
  /** I6, collected after each step: the journal and the run's state disagreed. */
  readonly violations: ReadonlyArray<string>
  /** Per lifetime, the compiled SQL of every counted write. */
  readonly writes: ReadonlyArray<ReadonlyArray<string>>
  /** What `runs.timeline` shows of the run when the schedule ended: how many attempts each activity took. */
  readonly timeline: ReadonlyArray<TimelineEntry>
  readonly steps: number
  readonly crashed: boolean
  readonly crashedAt: string | undefined
  readonly ledger: Ledger
  /** Per lifetime, the activities already committed when that lifetime booted (I1). */
  readonly committedAtStart: ReadonlyArray<ReadonlyArray<string>>
}

// ---------------------------------------------------------------------------------------------------------------
// Driving one schedule

interface FaultRun {
  readonly db: string
  readonly ledger: Ledger
  readonly schedule: Schedule
  readonly errors: Array<string>
  readonly violations: Array<string>
  readonly writes: Array<Array<string>>
  readonly committedAtStart: Array<ReadonlyArray<string>>
  crashed: boolean
  crashedAt: string | undefined
}

interface Session {
  readonly run: FaultRun
  readonly kernel: KernelShape
  readonly faults: SqlFaults
  readonly reader: Reader
  readonly lifetime: number
}

interface Finished {
  readonly crashed: boolean
  /** The step index the next lifetime resumes from. */
  readonly next: number
}

type DriveStep = Exclude<Step, { readonly _tag: 'jump' } | { readonly _tag: 'restart' }>

type Winner = { readonly _tag: 'exit'; readonly exit: Exit.Exit<unknown, unknown> } | { readonly _tag: 'crash' } | { readonly _tag: 'hold' }

const errorOf = (exit: Exit.Exit<unknown, unknown>): string | undefined => {
  if (Exit.isSuccess(exit)) return undefined
  const error = Cause.findErrorOption(exit.cause)
  return Option.match(error, { onNone: () => `defect: ${Cause.pretty(exit.cause).slice(0, 200)}`, onSome: describe })
}

const describe = (error: unknown): string => {
  const tag = typeof error === 'object' && error !== null && '_tag' in error && typeof error._tag === 'string' ? error._tag : 'unknown'
  const message = typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : String(error)
  return `${tag}: ${message.slice(0, 160)}`
}

/** Records a step's typed failure as data; an interruption (the crash) is not one. */
const recordExit = (exit: Exit.Exit<unknown, unknown>, errors: Array<string>) => {
  const error = errorOf(exit)
  if (error !== undefined) errors.push(error)
}

const invokeStep = (kernel: KernelShape, step: DriveStep): Effect.Effect<unknown, unknown> => {
  if (step._tag === 'signal') return kernel.invoke(runsSignal, { event: 'go', data: step.data })
  if (step._tag === 'cancel') return kernel.invoke(runsStop, { runId: RUN_ID })
  if (step._tag === 'retry') return kernel.invoke(runsRetry, { runId: RUN_ID })
  const base = { kind: KIND, input: {}, runId: RUN_ID }
  const input: typeof base & { readonly timeoutMillis?: number } = step.timeoutMillis === undefined ? base : { ...base, timeoutMillis: step.timeoutMillis }
  return kernel.invoke(runsStart, input)
}

/** A second kernel on the same database resumes the run: its claim supersedes the held driver's epoch. */
const steal = (session: Session) =>
  Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(SqlitePlatform.node({ filename: session.run.db }))
      const second = yield* makeKernel([runsOptions(), harnessPlugin(session.run.ledger)]).pipe(Effect.provideContext(services))
      recordExit(yield* Effect.exit(second.invoke(runsResume, { runId: RUN_ID })), session.run.errors)
      yield* settle
    }),
  ).pipe(withoutSqlFaults)

const runStep = (session: Session, step: DriveStep) => {
  const hold = session.run.ledger.hold
  return Effect.gen(function* () {
    // The hold only traps a drive a step is waiting on; a recovery pass drives the run outside every step and would block
    // on a release nothing is there to give (`armed`).
    if (hold !== undefined && !hold.used) hold.armed = true
    // The fiber's own exit, not `Effect.exit`: wrapping it would make every failure look like a success.
    const fiber = yield* Effect.forkChild(invokeStep(session.kernel, step))
    const waiting: Array<Effect.Effect<Winner>> = [
      Effect.map(Fiber.await(fiber), (exit): Winner => ({ _tag: 'exit', exit })),
      Effect.as(Deferred.await(session.faults.crashed), { _tag: 'crash' as const }),
    ]
    if (session.run.schedule.stealAtB === true && hold !== undefined && !hold.used)
      waiting.push(Effect.as(Deferred.await(hold.reached), { _tag: 'hold' as const }))
    const winner = yield* Effect.raceAll(waiting)
    if (winner._tag === 'crash') {
      // The process died mid-step: stop its fibers instead of letting them write into a dead journal.
      yield* Fiber.interrupt(fiber)
      return { crashed: true, error: undefined }
    }
    if (winner._tag === 'hold' && hold !== undefined) {
      yield* steal(session)
      yield* Deferred.succeed(hold.release, undefined)
      const exit: Exit.Exit<unknown, unknown> = yield* Fiber.await(fiber)
      return { crashed: session.faults.dead, error: errorOf(exit) }
    }

    if (winner._tag === 'exit') return { crashed: session.faults.dead, error: errorOf(winner.exit) }
    return { crashed: session.faults.dead, error: undefined }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        if (hold !== undefined) hold.armed = false
      }),
    ),
  )
}

/** I6, after every step: the journal's open waits agree with the run's state (see the rule below). */
const checkQuiescent = (session: Session) =>
  Effect.gen(function* () {
    const run = yield* session.reader.run
    const waits = yield* session.reader.waits
    const state = Option.match(run, { onNone: () => 'absent', onSome: stateOf })
    // While `waiting`: exactly the one wait the run parked on, never zero (a run nobody can wake) and never two (a stale
    // row from an earlier wait nobody settled, B3). Otherwise a settled run must not add an open row: a run cancelled
    // while parked legitimately keeps the wait it never woke from, so one is allowed and two is a leak.
    const wrong = state === 'waiting' ? waits.length !== 1 : waits.length > 1
    if (wrong) session.run.violations.push(`I6: ${waits.length} unsettled run_waits (${waits.join(', ')}) while the run is ${state}`)
  })

const isSettledRun = (row: RunRow) =>
  (stateOf(row) === 'completed' || stateOf(row) === 'failed' || stateOf(row) === 'cancelled') &&
  row.compensation !== 'pending' &&
  row.compensation !== 'running'

/** Up to three simulated days for a parked run's timers and saga to finish, like a quiet runtime would give it. */
const finalize = (session: Session) =>
  Effect.gen(function* () {
    for (let round = 0; round < 3; round++) {
      yield* TestClock.adjust('1 day')
      yield* settle
      if (session.faults.dead) return { crashed: true, next: session.run.schedule.steps.length } satisfies Finished
      const row = yield* session.reader.run
      if (Option.match(row, { onNone: () => true, onSome: isSettledRun })) return { crashed: false, next: session.run.schedule.steps.length } satisfies Finished
    }

    return { crashed: false, next: session.run.schedule.steps.length } satisfies Finished
  })

/** One simulated process: boot, recover what the last one left, run the remaining steps, then let the run finish. */
const process = (session: Session, startAt: number) =>
  Effect.gen(function* () {
    const { run, kernel, faults, reader } = session
    // 3. what this lifetime inherits, before recovery changes anything.
    run.committedAtStart.push(yield* reader.committed)
    // 4. a crashed process still holds its lease: let it lapse in test time, then recover like a booting runtime.
    if (session.lifetime > 0) {
      yield* TestClock.adjust(LEASE + 1)
      const recovery = yield* Effect.exit(recoverRuns().pipe(Effect.provideService(Kernel, kernel)))
      yield* settle
      if (faults.dead) return { crashed: true, next: startAt } satisfies Finished
      recordExit(recovery, run.errors)
    }
    let index = startAt
    const steps = run.schedule.steps
    while (index < steps.length) {
      const step = steps[index]
      if (step === undefined) break
      if (step._tag === 'jump') {
        // Applied once: a crash here must not replay the jump (trap 5).
        index++
        yield* TestClock.adjust(step.millis)
        yield* settle
        if (faults.dead) return { crashed: true, next: index } satisfies Finished
        yield* checkQuiescent(session)
        if (faults.dead) return { crashed: true, next: index } satisfies Finished
        continue
      }
      if (step._tag === 'restart') {
        index++
        yield* settle
        if (faults.dead) return { crashed: true, next: index } satisfies Finished
        yield* checkQuiescent(session)
        return { crashed: false, next: index } satisfies Finished
      }
      const result = yield* runStep(session, step)
      if (result.crashed) return { crashed: true, next: run.schedule.retryCrashedStep === false ? index + 1 : index } satisfies Finished
      if (result.error !== undefined) run.errors.push(result.error)
      index++
      yield* settle
      if (faults.dead) return { crashed: true, next: index } satisfies Finished
      yield* checkQuiescent(session)
      if (faults.dead) return { crashed: true, next: index } satisfies Finished
    }
    return yield* finalize(session)
  })

/** One lifetime: its faults, its kernel, its reads, and the clean end (`armed` off) before the scope closes. */
const lifetime = (run: FaultRun, index: number, startAt: number) =>
  Effect.gen(function* () {
    const faults = yield* makeSqlFaults({
      crash: run.schedule.crashes.find(entry => entry.lifetime === index)?.at,
      busy: run.schedule.busy?.lifetime === index ? { match: run.schedule.busy.match, times: run.schedule.busy.times } : undefined,
    })
    const finished = yield* Effect.scoped(
      // The transformer is in scope while the kernel boots, so the timer fiber and every heartbeat a setup forks inherit
      // it; `armed` stays false until the boot is over (migrations write `_migrations`, trap 1).
      withSqlFaults(faults)(
        Effect.gen(function* () {
          const services = yield* Layer.build(SqlitePlatform.node({ filename: run.db }))
          const kernel = yield* makeKernel([runsOptions(), harnessPlugin(run.ledger)]).pipe(Effect.provideContext(services))
          const session: Session = { run, kernel, faults, reader: yield* makeReader(run.db), lifetime: index }
          faults.armed = true
          run.ledger.lifetime = index
          const result = yield* process(session, startAt)

          faults.armed = false
          return result
        }),
      ),
    )

    return { ...finished, faults }
  })

const readOutcome = (run: FaultRun) =>
  Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(SqlitePlatform.node({ filename: run.db }))
      const read = <A, E>(effect: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) => Effect.provideContext(query(effect), services)
      const [row, waits, wake, unconsumed, committed] = yield* Effect.all(
        [
          read(sql => Effect.map(selectRun(sql), rows => Option.fromUndefinedOr(rows[0]))),
          read(sql => openWaitKeys(sql)),
          read(sql => wakeSignalIds(sql)),
          read(sql => unconsumedSignals(sql)),
          read(sql => committedNames(sql)),
        ],
        { concurrency: 1 },
      )
      const view = Option.flatMap(row, entry => Option.some(RunLifecycle.read(entry.snapshot)))
      // The real inspector view: the assertions about attempts are about what a user reads, not about the raw events.
      const kernel = yield* makeKernel([runsOptions(), harnessPlugin(run.ledger)]).pipe(Effect.provideContext(services))
      const timeline = yield* kernel.invoke(runsTimeline, { runId: RUN_ID })

      const output = Option.getOrNull(
        Option.flatMap(
          Option.flatMap(row, entry => Option.fromNullishOr(entry.output)),
          decodeOutput,
        ),
      )
      const applied = run.ledger.entries
        .filter(entry => entry.outcome === 'applied')
        .map(entry => `${entry.kind}:${entry.key}`)
        .sort()
      const outcome: Outcome = {
        state: Option.match(view, { onNone: () => 'absent', onSome: value => value.state }),
        reason: Option.getOrNull(Option.map(view, value => value.reason)),
        output,
        compensation: Option.flatMap(row, entry => Option.fromNullishOr(entry.compensation)).pipe(Option.getOrNull),
        committed: [...committed].sort(),
        applied,
        wakeSignals: wake,
        unconsumed,
        unsettledWaits: waits,
        epoch: Option.match(row, { onNone: () => 0, onSome: entry => entry.epoch }),
        errors: run.errors,
        violations: run.violations,
        writes: run.writes,
        timeline: timeline.entries,
        steps: run.schedule.steps.length,
        crashed: run.crashed,
        crashedAt: run.crashedAt,
        ledger: run.ledger,
        committedAtStart: run.committedAtStart,
      }
      return outcome
    }),
  )

/** Drives one schedule, then reads the run's end state and the ledger of what really happened. */
export const runSchedule = (schedule: Schedule) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { db } = yield* scratch
      const ledger: Ledger = { lifetime: 0, entries: [], failures: new Map(), hold: undefined }
      if (schedule.failB !== undefined) ledger.failures.set(`${RUN_ID}/B`, schedule.failB)
      if (schedule.stealAtB === true)
        ledger.hold = {
          key: `${RUN_ID}/B`,
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          used: false,
          armed: false,
        }
      const run: FaultRun = { db, ledger, schedule, errors: [], violations: [], writes: [], committedAtStart: [], crashed: false, crashedAt: undefined }
      const maxLifetimes = schedule.steps.length + schedule.crashes.length + 1
      let startAt = 0
      for (let index = 0; index <= maxLifetimes; index++) {
        const lifetimeRun = yield* lifetime(run, index, startAt)
        run.writes.push(lifetimeRun.faults.writes)
        if (lifetimeRun.faults.dead) {
          run.crashed = true
          run.crashedAt = yield* Deferred.await(lifetimeRun.faults.crashed)
        }
        startAt = lifetimeRun.next
        // A lifetime also ends cleanly on `restart` with steps left: only the end of the step list stops the schedule.
        if (!lifetimeRun.crashed && startAt >= schedule.steps.length) break
        if (index === maxLifetimes) run.errors.push(`harness: the schedule was still crashing after ${maxLifetimes + 1} lifetimes`)
      }
      return yield* readOutcome(run)
    }),
  )

// ---------------------------------------------------------------------------------------------------------------
// Invariants

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const sameArray = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && a.every((value, index) => value === b[index])

/** The activity name behind an idempotency key: `r/A` and the undo's `r/A/compensate` both become `A`. */
const nameOf = (key: string) => key.slice(RUN_ID.length + 1).replace(/\/compensate$/, '')

/**
 * I1–I6 (I6 already collected during the run): what a crash may not change, and what no journal may do.
 * Each violation starts with its id, so a sweep can report `['I1', 'I4']`.
 */
export const checkInvariants = (
  outcome: Outcome,
  baseline: Outcome,
  ledger: Ledger,
  committedAtStart: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<string> => {
  const violations: Array<string> = [...outcome.violations]
  // I1 no committed activity runs again: an applied do entry in a lifetime meets the activities it inherited.
  for (const entry of ledger.entries) {
    if (entry.kind !== 'do' || entry.outcome !== 'applied') continue
    const inherited = committedAtStart[entry.lifetime] ?? []
    if (inherited.includes(nameOf(entry.key))) violations.push(`I1: ${entry.key} ran again in lifetime ${entry.lifetime} although the journal had it committed`)
  }
  // I2 the same end as a crash-free run.
  if (outcome.state !== baseline.state || outcome.reason !== baseline.reason || !sameJson(outcome.output, baseline.output))
    violations.push(
      `I2: ended ${outcome.state} (${outcome.reason}) with output ${JSON.stringify(outcome.output)}, crash-free baseline ${baseline.state} (${baseline.reason}) with ${JSON.stringify(baseline.output)}`,
    )
  if (outcome.compensation !== baseline.compensation) violations.push(`I2: compensation ${outcome.compensation}, crash-free baseline ${baseline.compensation}`)
  if (!sameArray(outcome.committed, baseline.committed)) violations.push(`I2: committed [${outcome.committed}], crash-free baseline [${baseline.committed}]`)
  if (!sameArray(outcome.applied, baseline.applied)) violations.push(`I2: applied [${outcome.applied}], crash-free baseline [${baseline.applied}]`)
  // I3 every signal lands at most once, and none is left behind.
  const duplicated = outcome.wakeSignals.filter((id, index) => outcome.wakeSignals.indexOf(id) !== index)
  if (duplicated.length > 0) violations.push(`I3: wake signal recorded twice (${duplicated.join(', ')})`)
  if (outcome.unconsumed !== 0) violations.push(`I3: ${outcome.unconsumed} signals left unconsumed at the end`)
  // I4 compensation exactly for the committed compensable steps.
  const undone = ledger.entries
    .filter(entry => entry.kind === 'undo' && entry.outcome === 'applied')
    .map(entry => nameOf(entry.key))
    .sort()
  const compensable = outcome.committed.filter(name => name === 'A' || name === 'B')
  if (outcome.compensation === 'done' && !sameArray(undone, compensable))
    violations.push(`I4: compensation done but the undos ran for [${undone}] and the committed compensable steps are [${compensable}]`)
  if (outcome.state === 'completed' && undone.length > 0) violations.push(`I4: a completed run undid [${undone}]`)
  // I5 no driver or timer spin: each claim bumps the epoch once.
  const bound = 4 * (outcome.writes.length + outcome.steps + 3)
  if (outcome.epoch > bound)
    violations.push(
      `I5: epoch ${outcome.epoch} over ${outcome.writes.length} lifetimes and ${outcome.steps} steps (bound ${bound}): the timer or the drive is spinning`,
    )
  return violations
}

const crashFree = new Map<string, Outcome>()

/** The same steps on a crash-free run, memoized: I2's baseline. */
export const baselineOf = (steps: ReadonlyArray<Step>) =>
  Effect.suspend(() => {
    const key = JSON.stringify(steps)
    const cached = crashFree.get(key)
    return cached === undefined
      ? Effect.map(runSchedule({ steps, crashes: [] }), outcome => {
          crashFree.set(key, outcome)
          return outcome
        })
      : Effect.succeed(cached)
  })

const lastThree = (writes: ReadonlyArray<string>) => (writes.length === 0 ? '(none)' : writes.slice(-3).join(' | '))

/** One string with the schedule, each lifetime's last writes, and the violations: every assertion message uses it. */
export const formatFailure = (input: {
  readonly seed?: string | number | undefined
  readonly schedule: Schedule
  readonly outcome: Outcome
  readonly violations: ReadonlyArray<string>
}): string => {
  const seed = input.seed === undefined ? '' : `seed ${input.seed}\n`
  const writes = input.outcome.writes.map((writes, lifetime) => `  lifetime ${lifetime}: ${lastThree(writes)}`).join('\n')
  return `${seed}schedule ${JSON.stringify(input.schedule)}\nlast writes before each crash:\n${writes}\nstate ${input.outcome.state} (${input.outcome.reason}) compensation ${input.outcome.compensation} committed [${input.outcome.committed}] applied [${input.outcome.applied}] epoch ${input.outcome.epoch} unconsumed ${input.outcome.unconsumed} errors [${input.outcome.errors}]\nviolations:\n${input.violations.map(violation => `  ${violation}`).join('\n')}`
}
