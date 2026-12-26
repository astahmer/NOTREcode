import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { ProposedChange } from '@notrecode/kernel/errors'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Deferred, Effect, Fiber, Layer, Ref, Schema, Stream } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { approvalDigest } from '../src/approval-digest.ts'
import { awaitApproval, runKind } from '../src/authoring.ts'
import { runsApprove, runsGet, runsHandedOver, runsHandover, runsList, runsRecover, runsReject, runsStart, runsTakeOver, runsWatch } from '../src/index.ts'
import { platform, restart, scratch } from './fixtures.ts'

/**
 * A live approval (`awaitApproval(…, { live: true })`, an agent CLI's permission request mid-turn): the run shows the ordinary approval card while its body
 * keeps running and holding what asked, the answer is handed to that same body, and nothing drives the run a second time.
 */

const request = { tool: 'Bash', input: { command: 'rm -rf build' }, cwd: '/work/app', agent: 'claude-code' }

/** A body that counts how often it was entered and answered, asks once, and answers with the decision it got. */
const livePlugin = (entered: Ref.Ref<number>, answers?: Ref.Ref<number>, change?: ProposedChange) =>
  definePlugin({
    id: 'fixture-live',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: 'fixture.live',
        description: 'Asks one live approval and returns the decision.',
        input: Schema.Struct({}),
        output: Schema.Struct({ decision: Schema.String }),
        run: () =>
          Effect.gen(function* () {
            yield* Ref.update(entered, count => count + 1)
            const decision = yield* awaitApproval('the agent wants to run Bash', { key: 'call-1', request: { ...request, change }, live: true })
            if (answers !== undefined) yield* Ref.update(answers, count => count + 1)

            return { decision: decision._tag }
          }),
      }),
    ]),
  })

/** Waits on the run's own journal until it asks, instead of sleeping. */
const asked = (kernel: Parameters<Parameters<typeof restart>[0]['use']>[0]['kernel'], runId: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waitingApproval'),
    Stream.take(1),
    Stream.runDrain,
  )

/**
 * Holds each of `runIds`' claims until a second one for the same run is about to be made. Two servers that found a run
 * without a driver then always compete for it, instead of one being done before the other looks.
 */
const claimsMeet = (runIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const meetings = new Map<string, { claims: number; readonly met: Deferred.Deferred<void> }>()
    yield* Effect.forEach(runIds, runId => Effect.map(Deferred.make<void>(), met => meetings.set(runId, { claims: 0, met })), { discard: true })
    const transformer: Statement.Transformer = statement =>
      Effect.gen(function* () {
        const [text, params] = statement.compile()
        const runId = text.startsWith('UPDATE runs SET epoch = epoch + 1') ? runIds.find(id => params.includes(id)) : undefined
        const meeting = runId === undefined ? undefined : meetings.get(runId)
        if (meeting === undefined) return statement
        meeting.claims++
        if (meeting.claims >= 2) yield* Deferred.succeed(meeting.met, undefined)
        yield* Deferred.await(meeting.met)

        return statement
      })

    return transformer
  })

describe('a live approval', () => {
  it.effect('shows the approval card, hands the answer to the same body, and journals it', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const entered = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [livePlugin(entered)],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, { kind: 'fixture.live', input: {}, runId: 'live' }))
            yield* asked(session.kernel, 'live')
            const parked = yield* session.kernel.invoke(runsGet, { runId: 'live' })
            assert.strictEqual(parked.state, 'waitingApproval')
            assert.deepStrictEqual(parked.pendingApproval?.request, {
              tool: 'Bash',
              agent: 'claude-code',
              cwd: '/work/app',
              account: null,
              digest: approvalDigest(request),
            })
            // The inbox and the card read the same pending list a native approval is in.
            assert.include(
              (yield* session.kernel.invoke(runsList, { states: ['parked'] })).map(run => run.runId),
              'live',
            )
            const approved = yield* session.kernel.invoke(runsApprove, { runId: 'live' }).pipe(withInvocation(human('bea')))
            assert.isTrue(approved.recorded)
            yield* Fiber.join(started)
            const done = yield* session.kernel.invoke(runsGet, { runId: 'live' })
            assert.strictEqual(done.state, 'completed')
            assert.deepStrictEqual(done.output, { decision: 'Approved' })
            assert.strictEqual(yield* Ref.get(entered), 1, 'the body that asked got the answer; no second body ran')
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.effect('returns a rejection to the body instead of failing the run', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const entered = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [livePlugin(entered)],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, { kind: 'fixture.live', input: {}, runId: 'denied' }))
            yield* asked(session.kernel, 'denied')
            yield* session.kernel.invoke(runsReject, { runId: 'denied', reason: 'not that one' }).pipe(withInvocation(human('bea')))
            yield* Fiber.join(started)
            const done = yield* session.kernel.invoke(runsGet, { runId: 'denied' })
            assert.strictEqual(done.state, 'completed')
            assert.deepStrictEqual(done.output, { decision: 'Rejected' })
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.effect('ends a request for a change by itself after 24 hours, as nobody’s no', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const entered = yield* Ref.make(0)
      const change = { title: 'Turn the dial', target: 'dial', stamp: '1>2', rows: [], notes: [] }
      yield* restart({
        db,
        // A day of the default polls is tens of thousands of reads.
        runs: { pollInterval: '30 minutes' },
        plugins: [livePlugin(entered, undefined, change)],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, { kind: 'fixture.live', input: {}, runId: 'lapses' }))
            yield* asked(session.kernel, 'lapses')
            yield* TestClock.adjust('23 hours')
            assert.strictEqual((yield* session.kernel.invoke(runsGet, { runId: 'lapses' })).state, 'waitingApproval')
            yield* TestClock.adjust('61 minutes')
            yield* Fiber.join(started)
            assert.deepStrictEqual((yield* session.kernel.invoke(runsGet, { runId: 'lapses' })).output, { decision: 'Rejected' })
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.effect('keeps its lease while it waits: recovery and a second answer never start another body', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const entered = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [livePlugin(entered)],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, { kind: 'fixture.live', input: {}, runId: 'held' }))
            yield* asked(session.kernel, 'held')
            const recovered = yield* session.kernel.invoke(runsRecover, {})
            assert.notInclude(
              recovered.resumed.map(run => run.runId),
              'held',
            )
            assert.notInclude(
              recovered.failed.map(failure => failure.runId),
              'held',
              'a wait whose drive is alive is not abandoned',
            )
            assert.strictEqual(yield* Ref.get(entered), 1)
            yield* session.kernel.invoke(runsApprove, { runId: 'held' }).pipe(withInvocation(human('bea')))
            yield* Fiber.join(started)
            // A late second answer is idempotent and drives nothing.
            yield* session.kernel.invoke(runsApprove, { runId: 'held' }).pipe(withInvocation(human('bea')))
            assert.strictEqual(yield* Ref.get(entered), 1)
            assert.strictEqual((yield* session.kernel.invoke(runsGet, { runId: 'held' })).state, 'completed')
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  // Real time: the asking kernel reads another process's answer at its poll, which TestClock would never reach.
  it.live('an answer from another process reaches the body that asked and never drives a second one', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const entered = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [livePlugin(entered)],
        use: asking =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(asking.kernel.invoke(runsStart, { kind: 'fixture.live', input: {}, runId: 'remote' }))
            yield* asked(asking.kernel, 'remote')
            // `notre runs approve` in a terminal: another kernel on the same journal, while the asking drive holds the lease.
            yield* restart({
              db,
              plugins: [livePlugin(entered)],
              use: terminal => Effect.asVoid(terminal.kernel.invoke(runsApprove, { runId: 'remote' }).pipe(withInvocation(human('bea')))),
            })
            yield* Fiber.join(started)
            assert.deepStrictEqual((yield* asking.kernel.invoke(runsGet, { runId: 'remote' })).output, { decision: 'Approved' })
            assert.strictEqual(yield* Ref.get(entered), 1, 'the terminal handed the answer over instead of driving the run itself')
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  /** A restart while a CLI asked: its keeper outlives the server, so the next server's drive must ask it again. */
  it.effect('a wait whose process ended is asked again by the next drive, and the answer reaches that drive', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const entered = yield* Ref.make(0)
      // The first process asks, then shuts down before anyone answers.
      yield* restart({
        db,
        plugins: [livePlugin(entered)],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, { kind: 'fixture.live', input: {}, runId: 'orphan' }))
            yield* asked(session.kernel, 'orphan')
            yield* Fiber.interrupt(started)
          }),
      })
      yield* restart({
        db,
        plugins: [livePlugin(entered)],
        use: session =>
          Effect.gen(function* () {
            const recovering = yield* Effect.forkChild(session.kernel.invoke(runsRecover, {}))
            // The journal holds the first ask too: the second one is the new drive's.
            yield* session.kernel.stream(runsWatch, { runId: 'orphan' }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waitingApproval'),
              Stream.take(2),
              Stream.runDrain,
            )
            assert.strictEqual(yield* Ref.get(entered), 2, 'the next drive asked again')
            yield* session.kernel.invoke(runsApprove, { runId: 'orphan' }).pipe(withInvocation(human('bea')))
            yield* Fiber.join(recovering)
            const done = yield* session.kernel.invoke(runsGet, { runId: 'orphan' })
            assert.strictEqual(done.state, 'completed')
            assert.deepStrictEqual(done.output, { decision: 'Approved' })
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  // Real time: both servers live on one journal, as when a newer shared server starts beside an older one.
  it.live('a wait an older server hands over is asked again by the newer one, and the answer reaches that drive', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const entered = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [livePlugin(entered)],
        use: older =>
          restart({
            db,
            plugins: [livePlugin(entered)],
            use: newer =>
              Effect.gen(function* () {
                const started = yield* Effect.forkChild(older.kernel.invoke(runsStart, { kind: 'fixture.live', input: {}, runId: 'moved' }))
                yield* asked(older.kernel, 'moved')
                assert.deepStrictEqual(yield* newer.kernel.invoke(runsTakeOver, { runIds: ['moved'] }), { taken: [], leased: ['moved'] })
                yield* older.kernel.invoke(runsHandover, { detached: ['moved'] })
                assert.deepStrictEqual((yield* older.kernel.invoke(runsHandedOver, { after: 0 })).runIds, ['moved'])
                yield* Fiber.join(started)
                assert.deepStrictEqual(yield* newer.kernel.invoke(runsTakeOver, { runIds: ['moved'] }), { taken: ['moved'], leased: [] })
                // The journal holds the older server's ask too: the second one is the newer server's.
                yield* newer.kernel.stream(runsWatch, { runId: 'moved' }).pipe(
                  Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waitingApproval'),
                  Stream.take(2),
                  Stream.runDrain,
                )
                yield* newer.kernel.invoke(runsApprove, { runId: 'moved' }).pipe(withInvocation(human('bea')))
                yield* newer.kernel.stream(runsWatch, { runId: 'moved' }).pipe(
                  Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
                  Stream.take(1),
                  Stream.runDrain,
                )
                const done = yield* newer.kernel.invoke(runsGet, { runId: 'moved' })
                assert.deepStrictEqual(done.output, { decision: 'Approved' })
                assert.strictEqual(done.redrives, 0, 'moving a wait spends no redrive budget')
                assert.strictEqual(yield* Ref.get(entered), 2, 'one body per server, and none after the answer')
              }),
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a wait whose driver died, let go of it or handed it over to nobody is asked again once while the server runs', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const entered = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [livePlugin(entered)],
        use: session =>
          Effect.forEach(
            ['died', 'handed-over', 'let-go'],
            runId =>
              Effect.gen(function* () {
                const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, { kind: 'fixture.live', input: {}, runId }))
                yield* asked(session.kernel, runId)
                yield* Fiber.interrupt(started)
              }),
            { discard: true },
          ),
      })
      // As another process left them: one killed while it held the lease, one that handed its run over; the third let go of it when its server stopped.
      const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(yield* Layer.build(SqlitePlatform.node({ filename: db }))))
      yield* sql`UPDATE runs SET owner = 'a-process-that-died', lease_until = 500 WHERE run_id = 'died'`
      yield* sql`UPDATE runs SET owner = NULL, lease_until = NULL, handed_over = 1 WHERE run_id = 'handed-over'`
      yield* restart({
        db,
        runs: { timerPollInterval: '1 second' },
        plugins: [livePlugin(entered)],
        use: session =>
          Effect.gen(function* () {
            const reasked = yield* Effect.forkChild(
              Effect.forEach(
                ['died', 'handed-over', 'let-go'],
                runId =>
                  // The journal holds the first ask too: the second one is this server's.
                  session.kernel.stream(runsWatch, { runId }).pipe(
                    Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waitingApproval'),
                    Stream.take(2),
                    Stream.runDrain,
                  ),
                { discard: true },
              ),
            )
            yield* TestClock.adjust('2 seconds')
            yield* Fiber.join(reasked)
            assert.strictEqual(yield* Ref.get(entered), 6, 'each asked again, once')
            yield* session.kernel.invoke(runsApprove, { runId: 'died' }).pipe(withInvocation(human('bea')))
            yield* session.kernel.stream(runsWatch, { runId: 'died' }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
              Stream.runHead,
            )
            assert.deepStrictEqual((yield* session.kernel.invoke(runsGet, { runId: 'died' })).output, { decision: 'Approved' })
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('two servers that both sweep the waits of a driver that died ask each of them again once, and each gets its answer once', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const entered = yield* Ref.make(0)
      const answers = yield* Ref.make(0)
      const left = ['died-1', 'died-2', 'died-3', 'let-go-1', 'let-go-2', 'let-go-3']
      yield* restart({
        db,
        plugins: [livePlugin(entered, answers)],
        use: session =>
          Effect.forEach(
            left,
            runId =>
              Effect.gen(function* () {
                const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, { kind: 'fixture.live', input: {}, runId }))
                yield* asked(session.kernel, runId)
                yield* Fiber.interrupt(started)
              }),
            { discard: true },
          ),
      })
      const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(yield* Layer.build(SqlitePlatform.node({ filename: db }))))
      yield* sql`UPDATE runs SET owner = 'a-process-that-died', lease_until = 500 WHERE run_id LIKE 'died-%'`
      yield* sql`UPDATE runs SET owner = NULL, lease_until = NULL, handed_over = 1 WHERE run_id LIKE 'let-go-%'`
      const transformer = yield* claimsMeet(left)
      yield* restart({
        db,
        runs: { timerPollInterval: '1 second', lease: 3_600_000 },
        plugins: [livePlugin(entered, answers)],
        use: one =>
          restart({
            db,
            runs: { timerPollInterval: '1 second', lease: 3_600_000 },
            plugins: [livePlugin(entered, answers)],
            use: () =>
              Effect.gen(function* () {
                const seen = (state: string, times: number) =>
                  Effect.forEach(
                    left,
                    runId =>
                      one.kernel.stream(runsWatch, { runId }).pipe(
                        Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === state),
                        Stream.take(times),
                        Stream.runDrain,
                      ),
                    { concurrency: 'unbounded', discard: true },
                  )
                // Either server may win a run, so its events and the answer can cross servers: both are read at a poll, which needs the clock.
                const whileTimePasses = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.raceFirst(effect, Effect.forever(TestClock.adjust('1 second')))
                yield* whileTimePasses(seen('waitingApproval', 2))
                yield* TestClock.adjust('5 seconds')
                assert.strictEqual(yield* Ref.get(entered), left.length * 2, 'one body before, and one after, for each wait')
                const claims = yield* sql`SELECT DISTINCT epoch FROM runs`
                assert.deepStrictEqual(claims, [{ epoch: 2 }], 'the first drive, and one of the two servers that competed for the run')
                yield* Effect.forEach(left, runId => one.kernel.invoke(runsApprove, { runId }).pipe(withInvocation(human('bea'))), { discard: true })
                yield* whileTimePasses(seen('completed', 1))
                yield* TestClock.adjust('5 seconds')
                assert.strictEqual(yield* Ref.get(answers), left.length, 'each answer reached one body')
                assert.strictEqual(yield* Ref.get(entered), left.length * 2, 'and no answer started another body')
              }),
          }),
      }).pipe(Effect.provideService(Statement.CurrentTransformer, transformer))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('an answer given while no drive holds the wait is applied before the next drive, which reads it without asking', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const entered = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [livePlugin(entered)],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, { kind: 'fixture.live', input: {}, runId: 'answered' }))
            yield* asked(session.kernel, 'answered')
            yield* Fiber.interrupt(started)
          }),
      })
      yield* restart({
        db,
        plugins: [livePlugin(entered)],
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsApprove, { runId: 'answered' }).pipe(withInvocation(human('bea')))
            const done = yield* session.kernel.invoke(runsGet, { runId: 'answered' })
            assert.strictEqual(done.state, 'completed')
            assert.deepStrictEqual(done.output, { decision: 'Approved' })
            assert.strictEqual(yield* Ref.get(entered), 2)
          }),
      })
    }).pipe(Effect.provide(platform)),
  )
})
