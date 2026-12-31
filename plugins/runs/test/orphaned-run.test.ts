import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { fileLines, fixtureAppend, linesPlugin, platform, scratch, type Services } from './fixtures.ts'
import { runsStop, runsGet, runsList, runsPlugin, type RunsOptions, runsRecover, runsStart, runsWatch } from '../src/index.ts'

/**
 * A plugin that pauses the run before line `B` while armed, and lets the same plugin object (the run's pin) continue
 * once disarmed: the serving lifetime loads the identical plugin set, so recovery continues the run on its own plan.
 * Line `hold` never passes, armed or not: a drive that reaches it rides for ever, like a CLI turn that works for hours.
 */
const pauseAtB = Effect.gen(function* () {
  const paused = yield* Deferred.make<void>()
  const held = yield* Deferred.make<void>()
  const state = { armed: true }
  const plugin = definePlugin({
    id: 'fixture-pause',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(fixtureAppend).around({
        name: 'pause',
        band: 'outermost',
        wrap: next => input =>
          Effect.gen(function* () {
            if (input.line === 'hold') {
              yield* Deferred.succeed(held, undefined)
              return yield* Effect.never
            }
            if (state.armed && input.line === 'B') {
              yield* Deferred.succeed(paused, undefined)
              return yield* Effect.never
            }
            return yield* next(input)
          }),
      }),
    ]),
  })

  return { plugin, state, paused: Deferred.await(paused), held: Deferred.await(held) }
})

/** One process lifetime on the shared journal, loading the plugins a run's pin names. */
const lifetime = (options: { readonly db: string; readonly runs?: RunsOptions; readonly plugins: ReadonlyArray<Plugin<Services>> }) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(SqlitePlatform.node({ filename: options.db }))
    const pluginSet: ReadonlyArray<Plugin<Services>> = [runsPlugin(options.runs), linesPlugin(), ...options.plugins]
    const kernel = yield* makeKernel(pluginSet).pipe(Effect.provideContext(context))

    const sql = SqlClient.SqlClient.pipe(Effect.provideContext(context))
    return { kernel, sql }
  })

/** Waits for the run to settle, either way. */
const settled = (kernel: KernelShape) =>
  Effect.forkChild(
    kernel.stream(runsWatch, { runId: 'run-1' }).pipe(
      Stream.filter(entry => entry.event._tag === 'Lifecycle' && (entry.event.state === 'completed' || entry.event.state === 'failed')),
      Stream.runHead,
    ),
  )

/** Writes one row as another process left it, on a short-lived connection of its own. */
const markLapsedLease = (db: string) =>
  Effect.scoped(
    Effect.flatMap(Layer.build(SqlitePlatform.node({ filename: db })), context =>
      SqlClient.SqlClient.pipe(
        Effect.provideContext(context),
        Effect.flatMap(sql => sql`UPDATE runs SET owner = 'a-process-that-died', lease_until = 500 WHERE run_id = 'run-1'`),
      ),
    ),
  )

/** The old server marked the run handed over (`runs.handover`) before it died without reaching the step boundary. */
const markHandedOver = (db: string) =>
  Effect.scoped(
    Effect.flatMap(Layer.build(SqlitePlatform.node({ filename: db })), context =>
      SqlClient.SqlClient.pipe(
        Effect.provideContext(context),
        Effect.flatMap(sql => sql`UPDATE runs SET handed_over = 1 WHERE run_id = 'run-1'`),
      ),
    ),
  )

/** The run row as the dead process left it, read on a short-lived connection of its own. */
const ownerLeaseOf = (db: string) =>
  Effect.scoped(
    Effect.flatMap(Layer.build(SqlitePlatform.node({ filename: db })), context =>
      SqlClient.SqlClient.pipe(
        Effect.provideContext(context),
        Effect.flatMap(sql => sql`SELECT owner, lease_until, state FROM runs WHERE run_id = 'run-1'`),
        Effect.map(rows => rows[0]),
      ),
    ),
  )

/** The run's process ends at `B`: the drive is gone, the row still says `running`. */
const orphan = (
  db: string,
  file: string,
  pause: { readonly plugin: Plugin<Services>; readonly state: { armed: boolean }; readonly paused: Effect.Effect<void>; readonly held: Effect.Effect<void> },
) =>
  Effect.gen(function* () {
    const first = yield* lifetime({ db, plugins: [pause.plugin] })
    const fiber = yield* Effect.forkChild(first.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A', 'B'] }, runId: 'run-1' }))
    yield* pause.paused
    yield* Fiber.interrupt(fiber)
    pause.state.armed = false
    assert.strictEqual((yield* first.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'running')
  })

describe('a running run whose process ended', () => {
  it.live('runs.stop settles it: the row is cancelled and runs.list stops reporting it as running', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const pause = yield* pauseAtB
      yield* orphan(db, file, pause)
      // The server that is still up: it did not start the run and never drove it.
      const server = yield* lifetime({ db, plugins: [pause.plugin] })
      yield* server.kernel.invoke(runsStop, { runId: 'run-1' })
      assert.strictEqual((yield* server.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'cancelled')
      const running = yield* server.kernel.invoke(runsList, { states: ['running'] })
      assert.deepStrictEqual(
        running.map(run => run.runId),
        [],
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('a lease that lapses while the server runs resumes the run instead of failing it', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const pause = yield* pauseAtB
      yield* Effect.scoped(orphan(db, file, pause))
      // Another process held it and died after this server booted: its lease lapses half a second from now.
      yield* markLapsedLease(db)
      const server = yield* lifetime({ db, runs: { timerPollInterval: '1 second' }, plugins: [pause.plugin] })
      const done = yield* settled(server.kernel)
      yield* TestClock.adjust('2 seconds')
      yield* Fiber.join(done)
      const run = yield* server.kernel.invoke(runsGet, { runId: 'run-1' })
      assert.strictEqual(run.state, 'completed', run.reason ?? 'the resumed run completed without a reason')
      assert.isNull(run.reason)
      assert.deepStrictEqual(yield* fileLines(file), ['run-1/line:A\tA', 'run-1/line:B\tB'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('a lease a recovery pass left to its recheck resumes once its deadline passes', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const pause = yield* pauseAtB
      // Its own scope: the lifetime that drove the run must be gone, or its own lapse sweep settles the run instead.
      yield* Effect.scoped(orphan(db, file, pause))
      yield* markLapsedLease(db)
      const server = yield* lifetime({ db, runs: { timerPollInterval: '1 second' }, plugins: [pause.plugin] })
      // The boot pass finds the live lease and leaves the run to its recheck; that watch then stops (a later pass
      // failed), so nothing but the lapse sweep comes back for it.
      const report = yield* server.kernel.invoke(runsRecover, {})
      assert.deepStrictEqual(
        report.leased.map(lease => lease.runId),
        ['run-1'],
      )
      const done = yield* settled(server.kernel)
      yield* TestClock.adjust('1 minute')
      yield* Fiber.join(done)
      const run = yield* server.kernel.invoke(runsGet, { runId: 'run-1' })
      assert.strictEqual(run.state, 'completed', run.reason ?? 'the resumed run completed without a reason')
      assert.deepStrictEqual(yield* fileLines(file), ['run-1/line:A\tA', 'run-1/line:B\tB'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('a lease that lapses while a recovery pass still rides a run it adopted resumes without waiting for the pass', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const pause = yield* pauseAtB
      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* lifetime({ db, plugins: [pause.plugin] })
          const fiber = yield* Effect.forkChild(
            first.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['hold'] }, runId: 'run-2' }),
          )
          yield* pause.held
          yield* Fiber.interrupt(fiber)
        }),
      )
      yield* Effect.scoped(orphan(db, file, pause))
      yield* markLapsedLease(db)
      const server = yield* lifetime({ db, runs: { timerPollInterval: '1 second' }, plugins: [pause.plugin] })
      // The pass adopts run-2 and rides it for ever, so it never reports; run-1's lease is still live when it reads it.
      yield* Effect.forkChild(server.kernel.invoke(runsRecover, {}))
      const done = yield* settled(server.kernel)
      yield* TestClock.adjust('1 minute')
      yield* Fiber.join(done)
      const run = yield* server.kernel.invoke(runsGet, { runId: 'run-1' })
      assert.strictEqual(run.state, 'completed', run.reason ?? 'the resumed run completed without a reason')
      assert.strictEqual((yield* server.kernel.invoke(runsGet, { runId: 'run-2' })).state, 'running')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect(
    'a handed-over run whose lease lapses resumes even while the recovery pass is full of runs it rides',
    () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const pause = yield* pauseAtB
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* lifetime({ db, plugins: [pause.plugin] })
            const fiber = yield* Effect.forkChild(
              first.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['hold'] }, runId: 'run-0' }),
            )
            yield* pause.held
            yield* Fiber.interrupt(fiber)
          }),
        )
        yield* Effect.scoped(orphan(db, file, pause))
        yield* markLapsedLease(db)
        yield* markHandedOver(db)
        const server = yield* lifetime({ db, runs: { timerPollInterval: '1 second' }, plugins: [pause.plugin] })
        // run-0 lists first and takes the pass's only slot for good: the pass never reaches run-1, so only the lapse sweep can.
        yield* Effect.forkChild(server.kernel.invoke(runsRecover, { concurrency: 1 }))
        const done = yield* settled(server.kernel)
        yield* TestClock.adjust('1 minute')
        yield* Fiber.join(done)
        const run = yield* server.kernel.invoke(runsGet, { runId: 'run-1' })
        assert.strictEqual(run.state, 'completed', run.reason ?? 'the resumed run completed without a reason')
        assert.strictEqual((yield* server.kernel.invoke(runsGet, { runId: 'run-0' })).state, 'running')
      }).pipe(Effect.scoped, Effect.provide(platform)),

    20_000,
  )

  it.effect('a run left running with its lease released (owner NULL) is resumed by the serving process', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const pause = yield* pauseAtB
      yield* Effect.scoped(orphan(db, file, pause))
      assert.deepStrictEqual(
        yield* ownerLeaseOf(db),
        { owner: null, lease_until: null, state: 'running' },
        'the drive released its lease as it stopped, without settling the run',
      )
      const server = yield* lifetime({ db, runs: { timerPollInterval: '1 second' }, plugins: [pause.plugin] })
      const done = yield* settled(server.kernel)
      yield* TestClock.adjust('2 seconds')
      yield* Fiber.join(done)
      const run = yield* server.kernel.invoke(runsGet, { runId: 'run-1' })
      assert.strictEqual(run.state, 'completed', run.reason ?? 'the resumed run completed without a reason')
      assert.deepStrictEqual(yield* fileLines(file), ['run-1/line:A\tA', 'run-1/line:B\tB'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('a run its starter wrote down and never drove is run by the serving process, once its starter had a lease time for it', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const pause = yield* pauseAtB
      pause.state.armed = false
      const server = yield* lifetime({ db, runs: { timerPollInterval: '1 second' }, plugins: [pause.plugin] })
      const input = { kind: 'fixture.lines', input: { path: file, lines: ['A', 'B'] }, exclusiveKey: 'turn:thread', deferDrive: true }
      // The other process ends between `runs.start` with `deferDrive` and its own drive of the row.
      yield* Effect.scoped(Effect.flatMap(lifetime({ db, plugins: [pause.plugin] }), starter => starter.kernel.invoke(runsStart, { ...input, runId: 'run-1' })))
      yield* TestClock.adjust('14 seconds')
      assert.strictEqual((yield* server.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'queued', 'its starter still has time to drive it')
      const done = yield* settled(server.kernel)
      yield* TestClock.adjust('3 seconds')
      yield* Fiber.join(done)
      const run = yield* server.kernel.invoke(runsGet, { runId: 'run-1' })
      assert.strictEqual(run.state, 'completed', run.reason ?? 'the run completed without a reason')
      assert.deepStrictEqual(yield* fileLines(file), ['run-1/line:A\tA', 'run-1/line:B\tB'])
      const next = yield* server.kernel.invoke(runsStart, { ...input, runId: 'run-2' })
      assert.strictEqual(next.runId, 'run-2', 'the key is free again')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
