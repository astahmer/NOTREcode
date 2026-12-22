import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { invoke, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Layer, Queue, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { TestClock } from 'effect/testing'
import { awaitEvent, awaitTimer, runKind } from '../src/authoring.ts'
import { runsCancel, runsGet, runsResume, runsSignal, runsStart, runsWatch, WaitOutcome } from '../src/index.ts'
import { activity } from '../src/authoring.ts'
import { fileLines, fixtureAppend, platform, restart, scratch } from './fixtures.ts'
import { RunStates } from '../src/contracts.ts'

const AppendResult = Schema.Struct({ idempotencyKey: Schema.String, outcome: Schema.Literals(['appended', 'reconciled']) })

/** `fixture.sleep` appends, sleeps durably, appends again; `fixture.event` waits for a named event (with an optional timeout). */
const waitsPlugin = definePlugin({
  id: 'fixture-waits',
  version: '1.0.0',
  setup: Effect.succeed([
    ...runKind({
      kind: 'fixture.sleep',
      description: 'Appends, waits for a durable timer, appends again.',
      input: Schema.Struct({ path: Schema.String, minutes: Schema.Number }),
      output: Schema.Struct({ firedAt: Schema.Number }),
      run: input =>
        Effect.gen(function* () {
          const append = (line: string) =>
            activity(`line:${line}`, ({ idempotencyKey }) => invoke(fixtureAppend, { path: input.path, line, idempotencyKey }), { output: AppendResult })
          yield* append('before')
          const fired = yield* awaitTimer({ duration: `${input.minutes} minutes` })
          yield* append('after')

          return fired
        }),
    }),
    ...runKind({
      kind: 'fixture.lineThenEvent',
      description: 'Appends through fixture-lines, so the run depends on it, then waits for an event.',
      input: Schema.Struct({ path: Schema.String, event: Schema.String }),
      output: WaitOutcome,
      run: input =>
        activity('line:before', ({ idempotencyKey }) => invoke(fixtureAppend, { path: input.path, line: 'before', idempotencyKey }), {
          output: AppendResult,
        }).pipe(Effect.andThen(awaitEvent(input.event, { key: 'signal' }))),
    }),
    ...runKind({
      kind: 'fixture.undoableThenEvent',
      description: 'Appends a line its compensation undoes through fixture-lines, then waits for an event.',
      input: Schema.Struct({ path: Schema.String, event: Schema.String }),
      output: WaitOutcome,
      run: input =>
        activity('line:done', ({ idempotencyKey }) => invoke(fixtureAppend, { path: input.path, line: 'done', idempotencyKey }), {
          output: AppendResult,
          compensate: (_, context) => invoke(fixtureAppend, { path: input.path, line: 'undo:done', idempotencyKey: context.idempotencyKey }),
        }).pipe(Effect.andThen(awaitEvent(input.event, { key: 'signal' }))),
    }),
    ...runKind({
      kind: 'fixture.event',
      description: 'Waits for an event, optionally with a timeout.',
      input: Schema.Struct({ event: Schema.String, timeoutMinutes: Schema.optionalKey(Schema.Number) }),
      output: WaitOutcome,
      run: input =>
        awaitEvent(input.event, input.timeoutMinutes === undefined ? { key: 'signal' } : { key: 'signal', timeout: `${input.timeoutMinutes} minutes` }),
    }),
    ...runKind({
      kind: 'fixture.timerThenEvent',
      description: 'Waits for a timer, then for an event, so an event can arrive while the run is not parked on it yet.',
      input: Schema.Struct({ event: Schema.String, minutes: Schema.Number }),
      output: WaitOutcome,
      run: input => awaitTimer({ duration: `${input.minutes} minutes` }).pipe(Effect.andThen(awaitEvent(input.event, { key: 'signal' }))),
    }),
  ]),
})

const plugins = [waitsPlugin]

/** Completes once the run reaches a final or failed state, read from the journal's own event feed. */
const settled = (kernel: KernelShape, runId: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
    Stream.runHead,
    Effect.andThen(kernel.invoke(runsGet, { runId })),
  )

describe('durable waits (awaitTimer, awaitEvent, runs.signal)', () => {
  it.effect('a timer survives a restart: the new process wakes the run when its deadline passes, the first activity does not re-run', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const parked = yield* restart({
        db,
        plugins,
        use: session => session.kernel.invoke(runsStart, { kind: 'fixture.sleep', input: { path: file, minutes: 30 }, runId: 'sleep-1' }),
      })
      assert.strictEqual(parked.state, 'waiting')
      assert.deepStrictEqual(parked.pendingWait, { key: 'wait:1', kind: 'timer', until: 30 * 60_000, event: null })

      const woken = yield* restart({
        db,
        plugins,
        use: session =>
          Effect.gen(function* () {
            const early = yield* session.kernel.invoke(runsGet, { runId: 'sleep-1' })
            assert.strictEqual(early.state, 'waiting', 'nothing fires before the deadline')
            yield* TestClock.adjust('30 minutes')
            const run = yield* settled(session.kernel, 'sleep-1')

            return { run, appended: session.appended() }
          }),
      })
      assert.strictEqual(woken.run.state, 'completed')
      assert.deepStrictEqual(woken.run.output, { firedAt: 30 * 60_000 })
      assert.deepStrictEqual(woken.appended, ['after:appended'], 'the activity committed before the restart is not re-run')
      assert.deepStrictEqual(yield* fileLines(file), ['sleep-1/line:before\tbefore', 'sleep-1/line:after\tafter'])
      assert.deepStrictEqual(
        woken.run.activities.map(entry => entry.name).toSorted(),
        ['line:after', 'line:before', 'wait:1', 'wait:1:until'],
        'the deadline and the outcome are journaled like activities',
      )
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a wait parked here fires at its deadline, not at the next journal poll', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      // An hour-long poll would never see the five-minute deadline if the fiber only woke on polls.
      const run = yield* restart({
        db,
        runs: { timerPollInterval: '1 hour' },
        plugins,
        use: session =>
          Effect.gen(function* () {
            const parked = yield* session.kernel.invoke(runsStart, { kind: 'fixture.sleep', input: { path: file, minutes: 5 }, runId: 'sleep-exact' })
            assert.strictEqual(parked.state, 'waiting')
            yield* TestClock.adjust('5 minutes')
            return yield* settled(session.kernel, 'sleep-exact')
          }),
      })
      assert.strictEqual(run.state, 'completed')
      assert.deepStrictEqual(run.output, { firedAt: 5 * 60_000 })
      assert.deepStrictEqual(yield* fileLines(file), ['sleep-exact/line:before\tbefore', 'sleep-exact/line:after\tafter'])
    }).pipe(Effect.provide(platform)),
  )

  it.effect('an event wait resumes from another process with the delivered data; a redelivery records nothing', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const parked = yield* restart({
        db,
        plugins,
        use: session => session.kernel.invoke(runsStart, { kind: 'fixture.event', input: { event: 'deploy.done' }, runId: 'event-1' }),
      })
      assert.deepInclude(parked, { state: 'waiting', pendingWait: { key: 'wait:signal', kind: 'event', until: null, event: 'deploy.done' } })

      const delivered = yield* restart({
        db,
        plugins,
        use: session =>
          Effect.gen(function* () {
            const other = yield* session.kernel.invoke(runsSignal, { event: 'other.event', data: 1 })
            assert.deepStrictEqual(other.delivered, [], 'a run waits only for its own event')
            const first = yield* session.kernel.invoke(runsSignal, { event: 'deploy.done', data: { url: 'https://example.test' } })
            const again = yield* session.kernel.invoke(runsSignal, { event: 'deploy.done', runId: 'event-1', data: 'late' })
            const run = yield* session.kernel.invoke(runsGet, { runId: 'event-1' })

            return { first, again, run }
          }),
      })
      assert.deepStrictEqual(delivered.first.delivered, [{ runId: 'event-1', key: 'wait:signal', recorded: true, state: 'completed' }])
      assert.deepStrictEqual(delivered.again.delivered, [], 'the settled wait no longer listens')
      assert.deepInclude(delivered.run.output, { _tag: 'Received', by: 'local', data: { url: 'https://example.test' } })
    }).pipe(Effect.provide(platform)),
  )

  it.effect('an event signalled to a run before it parks on it is latched: the wait takes it on park, once', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const run = yield* restart({
        db,
        runs: { timerPollInterval: '1 hour' },
        plugins,
        use: session =>
          Effect.gen(function* () {
            const parked = yield* session.kernel.invoke(runsStart, {
              kind: 'fixture.timerThenEvent',
              input: { event: 'release.signed', minutes: 5 },
              runId: 'early-1',
            })
            assert.deepInclude(parked, { state: 'waiting', pendingWait: { key: 'wait:1', kind: 'timer', until: 5 * 60_000, event: null } })
            const early = yield* session.kernel.invoke(runsSignal, { event: 'release.signed', runId: 'early-1', data: 'v1' })
            const again = yield* session.kernel.invoke(runsSignal, { event: 'release.signed', runId: 'early-1', data: 'v2' })
            const broadcast = yield* session.kernel.invoke(runsSignal, { event: 'release.signed', data: 'v3' })
            yield* TestClock.adjust('5 minutes')
            const done = yield* settled(session.kernel, 'early-1')

            return { early, again, broadcast, done }
          }),
      })
      assert.deepStrictEqual(run.early.delivered, [{ runId: 'early-1', key: 'latched:release.signed', recorded: true, state: 'waiting' }])
      assert.deepStrictEqual(
        run.again.delivered,
        [{ runId: 'early-1', key: 'latched:release.signed', recorded: false, state: 'waiting' }],
        'one latch per event',
      )
      assert.deepStrictEqual(run.broadcast.delivered, [], 'only a signal naming its run is latched')
      assert.strictEqual(run.done.state, 'completed')
      assert.deepInclude(run.done.output, { _tag: 'Received', by: 'local', data: 'v1' })
    }).pipe(Effect.provide(platform)),
  )

  // 2026-12-16 02:36: a `notre mcp serve` (no fleet, so another generation) delivered a warm session's background event to
  // a run `notre serve` pinned. The wake moved it to `running`, the drive then refused the pin, and the run sat `running`
  // with no lease for 8.5 h until a recovery failed it.
  const deliveredElsewhere = [
    {
      name: 'continues on its plugins when none it depends on is gone',
      start: () => ({ kind: 'fixture.event', input: { event: 'deploy.done' } }),
      elsewhere: 'completed',
    },
    {
      name: 'stays parked for a process that serves its pin when a plugin it depends on is gone',
      start: (file: string) => ({ kind: 'fixture.lineThenEvent', input: { path: file, event: 'deploy.done' } }),
      elsewhere: 'waiting',
    },
  ] as const
  for (const delivery of deliveredElsewhere)
    it.effect(`an event a process on other plugins delivers never strands the run: it ${delivery.name}`, () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        yield* restart({ db, plugins, use: session => session.kernel.invoke(runsStart, { ...delivery.start(file), runId: 'event-drift' }) })
        const elsewhere = yield* restart({
          db,
          version: '2.0.0',
          plugins,
          use: session =>
            Effect.gen(function* () {
              yield* Effect.exit(session.kernel.invoke(runsSignal, { event: 'deploy.done', data: 'early' }))

              return yield* session.kernel.invoke(runsGet, { runId: 'event-drift' })
            }),
        })
        assert.strictEqual(elsewhere.state, delivery.elsewhere)

        const pinned = yield* restart({
          db,
          plugins,
          use: session =>
            Effect.gen(function* () {
              yield* session.kernel.invoke(runsSignal, { event: 'deploy.done', data: 'late' })

              return yield* session.kernel.invoke(runsGet, { runId: 'event-drift' })
            }),
        })
        assert.strictEqual(pinned.state, 'completed', 'the run is never left running with no driver')
      }).pipe(Effect.provide(platform)),
    )

  // 2026-12-22: `notre runs stop` boots only the core profile, so a cancel on a turn `notre -p` parked drove it there,
  // refused its pin (PlanDrift) and left the cancel recorded but never applied.
  describe('a cancel from a process on other plugins', () => {
    const parkOnDependency = (db: string, file: string) =>
      restart({
        db,
        plugins,
        use: session => session.kernel.invoke(runsStart, { kind: 'fixture.lineThenEvent', input: { path: file, event: 'never' }, runId: 'stop-1' }),
      })

    it.effect('settles a parked run whose driver is gone without loading the plugins it was pinned on', () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        assert.strictEqual((yield* parkOnDependency(db, file)).state, 'waiting')
        const elsewhere = yield* restart({
          db,
          version: '2.0.0',
          plugins,
          use: session => Effect.andThen(session.kernel.invoke(runsCancel, { runId: 'stop-1' }), session.kernel.invoke(runsGet, { runId: 'stop-1' })),
        })
        assert.strictEqual(elsewhere.state, 'cancelled')
      }).pipe(Effect.provide(platform)),
    )

    it.effect('leaves a parked run another live process drives to that driver', () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        yield* parkOnDependency(db, file)
        yield* Effect.scoped(
          Effect.flatMap(Layer.build(SqlitePlatform.node({ filename: db })), context =>
            SqlClient.SqlClient.pipe(
              Effect.provideContext(context),
              Effect.flatMap(sql => sql`UPDATE runs SET owner = 'a-live-driver', lease_until = ${Number.MAX_SAFE_INTEGER} WHERE run_id = 'stop-1'`),
            ),
          ),
        )
        const elsewhere = yield* restart({
          db,
          version: '2.0.0',
          plugins,
          use: session =>
            Effect.andThen(Effect.exit(session.kernel.invoke(runsCancel, { runId: 'stop-1' })), session.kernel.invoke(runsGet, { runId: 'stop-1' })),
        })
        assert.strictEqual(elsewhere.state, 'waiting', 'the cancel is recorded for the live driver, not applied here')
      }).pipe(Effect.provide(platform)),
    )

    it.effect('keeps the cancel recorded when the run owes a compensation it cannot run, and a process on its plugins settles it', () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const start = { kind: 'fixture.undoableThenEvent', input: { path: file, event: 'never' }, runId: 'stop-2' }
        yield* restart({ db, plugins, use: session => session.kernel.invoke(runsStart, start) })
        const elsewhere = yield* restart({ db, version: '2.0.0', plugins, use: session => session.kernel.invoke(runsCancel, { runId: 'stop-2' }) })
        assert.strictEqual(elsewhere.run.state, 'waiting', 'never cancelled here and refused (PlanDrift) after')
        assert.include(elsewhere.run.reason ?? '', 'cancel recorded')
        assert.deepStrictEqual(
          (yield* fileLines(file)).map(line => line.split('\t')[1]),
          ['done'],
        )

        const pinned = yield* restart({ db, plugins, use: session => session.kernel.invoke(runsCancel, { runId: 'stop-2' }) })
        assert.strictEqual(pinned.run.state, 'cancelled')
        assert.deepStrictEqual(pinned.run.compensation, { state: 'done', error: null })
        assert.deepStrictEqual(
          (yield* fileLines(file)).map(line => line.split('\t')[1]),
          ['done', 'undo:done'],
          'compensated once',
        )
      }).pipe(Effect.provide(platform)),
    )
  })

  it.effect('an event wait with a timeout ends TimedOut when nothing arrives', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const run = yield* restart({
        db,
        plugins,
        use: session =>
          Effect.gen(function* () {
            const parked = yield* session.kernel.invoke(runsStart, { kind: 'fixture.event', input: { event: 'never', timeoutMinutes: 5 }, runId: 'timeout-1' })
            assert.strictEqual(parked.pendingWait?.until, 5 * 60_000)
            yield* TestClock.adjust('5 minutes')
            return yield* settled(session.kernel, 'timeout-1')
          }),
      })
      assert.deepStrictEqual(run.output, { _tag: 'TimedOut', at: 5 * 60_000 })
    }).pipe(Effect.provide(platform)),
  )

  it.effect('cancelling a waiting run settles it; its timer never fires', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const run = yield* restart({
        db,
        plugins,
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.sleep', input: { path: file, minutes: 1 }, runId: 'cancel-1' })
            const cancelled = yield* session.kernel.invoke(runsCancel, { runId: 'cancel-1' })
            yield* TestClock.adjust('2 minutes')
            const after = yield* session.kernel.invoke(runsSignal, { event: 'unused' })

            assert.deepStrictEqual(after.delivered, [])
            return { cancelled, appended: session.appended() }
          }),
      })
      assert.strictEqual(run.cancelled.run.state, 'cancelled')
      assert.deepStrictEqual(run.appended, ['before:appended'])
    }).pipe(Effect.provide(platform)),
  )

  // Dogfooding F10: after a plugin changed, every command printed `timer wait … failed to wake it … PlanDrift: at k (…)`.
  it.effect('a timer that cannot wake a drifted run reports it once to health, with the re-pin command', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        plugins,
        use: session => session.kernel.invoke(runsStart, { kind: 'fixture.sleep', input: { path: file, minutes: 1 }, runId: 'drift-1' }),
      })
      const reports = yield* Queue.unbounded<typeof HealthReport.Type>()
      const health = definePlugin({
        id: 'health-probe',
        version: '1.0.0',
        operations: [healthReport],
        setup: Effect.succeed([contribute(healthReport).impl({ name: 'queue', run: input => Effect.as(Queue.offer(reports, input), {}) })]),
      })
      const reported = yield* restart({
        db,
        version: '2.0.0',
        plugins: [...plugins, health],
        use: () =>
          Effect.gen(function* () {
            yield* TestClock.adjust('2 minutes')
            // The daily storage check reports here too; the timer's report is the one under test.
            for (;;) {
              const report = yield* Queue.take(reports)
              if (report.source === 'runs.timer') return report
            }
          }),
      })
      assert.strictEqual(reported.source, 'runs.timer')
      assert.include(reported.problem, 'run drift-1 waits on plugins that changed since it started (PlanDrift)')
      assert.include(reported.hint, '`notre runs resume drift-1 --re-pin`')
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a PlanDrift health report recovers once the run reaches a terminal state', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const reports = yield* Queue.unbounded<HealthReportType>()
      yield* restart({
        db,
        plugins: [...plugins, healthProbe(reports, [])],
        use: session => session.kernel.invoke(runsStart, { kind: 'fixture.sleep', input: { path: file, minutes: 1 }, runId: 'drift-recover' }),
      })
      const problem = 'run drift-recover waits on plugins that changed since it started (PlanDrift), so its timer cannot wake it'
      const recovered = yield* restart({
        db,
        version: '2.0.0',
        plugins: [...plugins, healthProbe(reports, [])],
        use: session =>
          Effect.gen(function* () {
            yield* TestClock.adjust('2 minutes')
            for (;;) {
              const report = yield* Queue.take(reports)
              if (report.source === 'runs.timer') {
                assert.strictEqual(report.status, 'failed')
                break
              }
            }
            yield* session.kernel.invoke(runsResume, { runId: 'drift-recover', rePin: true })
            yield* TestClock.adjust('1 minute')
            for (;;) {
              const report = yield* Queue.take(reports)
              if (report.source === 'runs.timer' && report.problem === problem && report.status === 'recovered') return report
            }
          }),
      })
      assert.strictEqual(recovered.status, 'recovered')
      assert.include(recovered.problem, 'run drift-recover waits on plugins that changed since it started (PlanDrift)')
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a stale PlanDrift health row for a completed run recovers at boot, while a running run keeps its failure', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        plugins,
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.sleep', input: { path: file, minutes: 5 }, runId: 'stale-done' })
            yield* session.kernel.invoke(runsCancel, { runId: 'stale-done' })
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.sleep', input: { path: file, minutes: 5 }, runId: 'still-running' })
          }),
      })
      const reports = yield* Queue.unbounded<HealthReportType>()
      const driftRow = (runId: string): HealthEntryType => ({
        source: 'runs.timer',
        problem: `run ${runId} waits on plugins that changed since it started (PlanDrift), so its timer cannot wake it`,
        state: 'failing',
      })
      const health = healthProbe(reports, [driftRow('stale-done'), driftRow('still-running')])
      const recovered = yield* restart({
        db,
        plugins: [...plugins, health],
        use: () =>
          Effect.gen(function* () {
            yield* TestClock.adjust('1 second')
            for (;;) {
              const report = yield* Queue.take(reports)
              if (report.source === 'runs.timer' && report.status === 'recovered') return report
            }
          }),
      })
      assert.include(recovered.problem, 'run stale-done waits on plugins that changed since it started (PlanDrift)')
      yield* TestClock.adjust('30 seconds')
      assert.strictEqual(yield* Queue.size(reports), 0)
    }).pipe(Effect.provide(platform)),
  )
})

const HealthReport = Schema.Struct({ source: Schema.String, problem: Schema.String, hint: Schema.String, status: Schema.String })
type HealthReportType = typeof HealthReport.Type
const HealthEntry = Schema.Struct({ source: Schema.String, problem: Schema.String, state: Schema.String })
type HealthEntryType = typeof HealthEntry.Type

/** The `health.report` contract by id, as the observability plugin defines it; the runs plugin calls it without depending on it. */
const healthReport = defineOperation({
  id: 'health.report',
  kind: 'mutation',
  description: 'Records a background failure.',
  input: HealthReport,
  output: Schema.Struct({}),
})

const healthList = defineOperation({
  id: 'health.list',
  kind: 'query',
  description: 'Lists background failures.',
  input: Schema.Struct({
    source: Schema.optionalKey(Schema.String),
    includeRecovered: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(Schema.Number),
  }),
  output: Schema.Struct({ entries: Schema.Array(HealthEntry) }),
})

const healthProbe = (reports: Queue.Queue<HealthReportType>, existing: ReadonlyArray<HealthEntryType>) =>
  definePlugin({
    id: 'health-probe',
    version: '1.0.0',
    operations: [healthReport, healthList],
    setup: Effect.succeed([
      contribute(healthReport).impl({ name: 'queue', run: input => Effect.as(Queue.offer(reports, input), {}) }),
      contribute(healthList).impl({
        name: 'list',
        run: filter => Effect.succeed({ entries: existing.filter(entry => filter.source === undefined || entry.source === filter.source) }),
      }),
    ]),
  })
