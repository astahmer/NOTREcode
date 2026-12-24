import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { invoke, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { activity, runKind } from '../src/authoring.ts'
import {
  runsDriving,
  runsGet,
  runsHandedOver,
  runsHandover,
  runsRecover,
  runsRested,
  runsResume,
  runsStart,
  runsTakeOver,
  runsWatch,
  RunStates,
} from '../src/index.ts'
import { fileLines, fixtureAppend, LinesInput, platform, restart, scratch } from './fixtures.ts'

/** The appended lines without the idempotency key each one carries. */
const written = (file: string) => Effect.map(fileLines(file), all => all.map(line => line.split('\t').at(-1) ?? ''))

const lines = (file: string, ...values: ReadonlyArray<string>) => ({ kind: 'fixture.lines', input: { path: file, lines: values }, runId: 'run-1' })

/** Holds the append of `line` open until released: the step a server is in when it hands its port over. */
const gate = (line: string, id = 'gate') =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()

    const plugin = definePlugin({
      id,
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(fixtureAppend).around({
          name: 'gate',
          band: 'outermost',
          wrap: next => input =>
            input.line === line ? Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release)), next(input)) : next(input),
        }),
      ]),
    })
    return { plugin, reached: Deferred.await(reached), release: Deferred.succeed(release, undefined) }
  })

/**
 * The same plugin as the next build ships it: same id and version, one more operation. Its plan identity differs, so a
 * run the previous build pinned names a generation this process never loaded (479686af → 63fd1e25 on 2026-12-15 added
 * `runs.driving` and nothing else).
 */
const nextBuildOf = <R>(plugin: Plugin<R>): Plugin<R> => ({
  ...plugin,
  operations: [
    ...(plugin.operations ?? []),
    defineOperation({
      id: `${plugin.id}.added`,
      kind: 'query',
      description: 'An operation the next build added. Read-only.',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
    }),
  ],
})

/**
 * A kind that declares `repinOnDrift`: like a background-task watcher, nothing it does depends on the plugins it pinned,
 * so recovery continues it on the current plugins even when one it pinned is gone.
 */
const repinningPlugin = definePlugin({
  id: 'fixture-repinning',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'fixture.repinning',
      description: 'Appends lines to a file; safe to continue on the current plugins.',
      input: LinesInput,
      output: Schema.Struct({}),
      startOperation: null,
      repinOnDrift: true,
      run: input =>
        Effect.forEach(
          input.lines,
          line =>
            activity(`line:${line}`, ({ idempotencyKey }) => invoke(fixtureAppend, { path: input.path, line, idempotencyKey }), {
              output: Schema.Struct({ idempotencyKey: Schema.String, outcome: Schema.String }),
            }),
          { discard: true },
        ).pipe(Effect.as({})),
    }),
  ),
})

/** What a server that takes runs says of itself: the plugins it loads and the kinds it re-pins. */
const takerOf = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const pin = yield* Effect.acquireRelease(kernel.pin, held => held.release)
    const { repins = [] } = yield* kernel.invoke(runsTakeOver, { runIds: [] })

    return { pid: 0, plugins: pin.plugins, repins }
  }).pipe(Effect.scoped)

/**
 * plans/03-harness.md, progressive takeover: a server handing its port over lets each run it drives finish the step it is
 * in, then stop at the next boundary with its lease released and its state still `running`, so the next server's
 * `runs.recover` continues it from the journal at once instead of the old server finishing the whole run.
 */
describe('runs.handover: a draining server hands its runs over at the next step', () => {
  it.live('finishes the step in flight, stops before the next, and the next process completes the run with no step twice', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      yield* restart({
        db,
        plugins: [held.plugin],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, lines(file, 'A', 'B', 'C')))
            yield* held.reached
            assert.deepStrictEqual(yield* session.kernel.invoke(runsHandover, {}), { runIds: ['run-1'], staying: [] })
            yield* held.release
            const stopped = yield* Fiber.join(started)
            assert.strictEqual(stopped.state, 'running', 'the run stays running for the next server: nothing settled it')
            assert.deepStrictEqual(yield* written(file), ['A', 'B'], 'the step in flight finished, the next one did not start here')
            assert.deepStrictEqual(yield* session.kernel.invoke(runsDriving, {}), { runIds: [] }, 'its lease is released at once')
          }),
      })
      // The same plugins, so the run's pinned plan still matches; B already committed, so its gate is never reached again.
      yield* restart({
        db,
        plugins: [held.plugin],
        use: session =>
          Effect.gen(function* () {
            const report = yield* session.kernel.invoke(runsRecover, {})
            assert.deepStrictEqual(
              report.resumed.map(run => [run.runId, run.state]),
              [['run-1', 'completed']],
            )
            assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C'], 'the next process ran only the step that never ran')
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  /**
   * A handover is not a restart that failed to get past the same point: the old server released its lease at the step
   * boundary, so the next server takes the run over without spending its redrive budget.
   */
  it.live('two handovers of one run leave its redrive budget untouched, even with maxRedrives 1', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const heldB = yield* gate('B', 'gate-b')
      const heldD = yield* gate('D', 'gate-d')
      const plugins = [heldB.plugin, heldD.plugin]
      const runs = { maxRedrives: 1 }
      yield* restart({
        db,
        runs,
        plugins,
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, lines(file, 'A', 'B', 'C', 'D', 'E')))
            yield* heldB.reached
            assert.deepStrictEqual(yield* session.kernel.invoke(runsHandover, {}), { runIds: ['run-1'], staying: [] })
            yield* heldB.release
            const stopped = yield* Fiber.join(started)
            assert.strictEqual(stopped.state, 'running', 'the run stays running for the next server')
            assert.deepStrictEqual(yield* written(file), ['A', 'B'])
          }),
      })
      yield* restart({
        db,
        runs,
        plugins,
        use: session =>
          Effect.gen(function* () {
            const recovering = yield* Effect.forkChild(session.kernel.invoke(runsRecover, {}))
            yield* heldD.reached
            assert.deepStrictEqual(yield* session.kernel.invoke(runsHandover, {}), { runIds: ['run-1'], staying: [] })
            yield* heldD.release
            yield* Fiber.join(recovering)
            assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C', 'D'])
          }),
      })
      yield* restart({
        db,
        runs,
        plugins,
        use: session =>
          Effect.gen(function* () {
            const report = yield* session.kernel.invoke(runsRecover, {})
            assert.deepStrictEqual(report.failed, [])
            assert.deepStrictEqual(
              report.resumed.map(run => [run.runId, run.state]),
              [['run-1', 'completed']],
            )
            const run = yield* session.kernel.invoke(runsGet, { runId: 'run-1' })
            assert.strictEqual(run.redrives, 0, 'handovers spent no redrive budget')
            assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C', 'D', 'E'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  /**
   * 2026-12-15 17:17: a handover to a new build left an agent turn `running` with no owner for good. The successor's
   * `runs.recover` asked for the generation the run pinned, which no fresh process holds, got `PlanDrift` and only
   * reported it, so nothing ever drove the run again.
   */
  it.live('a successor on a newer build of the same plugins continues the handed-over run on its own plugins', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      yield* restart({
        db,
        plugins: [held.plugin],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, lines(file, 'A', 'B', 'C')))
            yield* held.reached
            yield* session.kernel.invoke(runsHandover, {})
            yield* held.release
            assert.strictEqual((yield* Fiber.join(started)).state, 'running')
          }),
      })
      yield* restart({
        db,
        plugins: [nextBuildOf(held.plugin)],
        use: session =>
          Effect.gen(function* () {
            const report = yield* session.kernel.invoke(runsRecover, {})
            assert.deepStrictEqual(report.drifted, [], 'a pin no process can load any more is not a reason to leave the run')
            assert.deepStrictEqual(
              report.resumed.map(run => [run.runId, run.state]),
              [['run-1', 'completed']],
            )
            assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  /**
   * The build 479686af handed its runs over without marking them (`handed_over` came with fe06d39456): the successor
   * finds a plain `running` row with no lease, on a pin it never loaded.
   */
  it.live('a run an older build handed over unmarked is continued by a successor on a newer build', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      yield* restart({
        db,
        plugins: [held.plugin],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, lines(file, 'A', 'B', 'C')))
            yield* held.reached
            yield* session.kernel.invoke(runsHandover, {})
            yield* held.release
            assert.strictEqual((yield* Fiber.join(started)).state, 'running')
          }),
      })
      const sql = SqlClient.SqlClient.pipe(Effect.provideContext(yield* Layer.build(SqlitePlatform.node({ filename: db }))))
      yield* Effect.flatMap(sql, client => client`UPDATE runs SET handed_over = 0 WHERE run_id = 'run-1'`)
      yield* restart({
        db,
        plugins: [nextBuildOf(held.plugin)],
        use: session =>
          Effect.gen(function* () {
            const report = yield* session.kernel.invoke(runsRecover, {})
            assert.deepStrictEqual(report.drifted, [])
            assert.deepStrictEqual(
              report.resumed.map(run => [run.runId, run.state]),
              [['run-1', 'completed']],
            )
            assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  /** When a plugin the run pinned is gone, no server can continue it on that code: it fails, saying how to run it again. */
  it.live('a successor without a plugin the run pinned fails it with the re-pin command instead of leaving it running', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      yield* restart({
        db,
        plugins: [held.plugin],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, lines(file, 'A', 'B', 'C')))
            yield* held.reached
            yield* session.kernel.invoke(runsHandover, {})
            yield* held.release
            assert.strictEqual((yield* Fiber.join(started)).state, 'running')
          }),
      })
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            const report = yield* session.kernel.invoke(runsRecover, {})
            assert.deepStrictEqual(report.drifted, [])
            assert.deepStrictEqual(
              report.failed.map(failure => failure.runId),
              ['run-1'],
            )
            const run = yield* session.kernel.invoke(runsGet, { runId: 'run-1' })
            assert.strictEqual(run.state, 'failed')
            assert.include(run.reason ?? '', 'gate@1.0.0')
            assert.include(run.reason ?? '', 'notre runs retry run-1 --re-pin')
            assert.deepStrictEqual(yield* written(file), ['A', 'B'], 'nothing ran on plugins the run did not pin')
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  /**
   * 2026-12-16: a restart onto a build without the sessions plugins failed 13 background-task watcher runs with the
   * re-pin command, and each completed at once when retried with `--re-pin`. A kind that declares it safe re-pins itself.
   */
  it.live('a successor without a plugin the run pinned continues a kind that declares repinOnDrift on its own plugins', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      yield* restart({
        db,
        plugins: [held.plugin, repinningPlugin],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(
              session.kernel.invoke(runsStart, { kind: 'fixture.repinning', input: { path: file, lines: ['A', 'B', 'C'] }, runId: 'run-1' }),
            )
            yield* held.reached
            yield* session.kernel.invoke(runsHandover, {})
            yield* held.release
            assert.strictEqual((yield* Fiber.join(started)).state, 'running')
          }),
      })
      yield* restart({
        db,
        plugins: [repinningPlugin],
        use: session =>
          Effect.gen(function* () {
            const report = yield* session.kernel.invoke(runsRecover, {})
            assert.deepStrictEqual(report.failed, [])
            assert.deepStrictEqual(
              report.resumed.map(run => [run.runId, run.state]),
              [['run-1', 'completed']],
            )
            assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('an explicit resume continues a kind that declares repinOnDrift when a plugin it depends on is gone', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      yield* restart({
        db,
        plugins: [held.plugin, repinningPlugin],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(
              session.kernel.invoke(runsStart, { kind: 'fixture.repinning', input: { path: file, lines: ['A', 'B', 'C'] }, runId: 'run-1' }),
            )
            yield* held.reached
            yield* session.kernel.invoke(runsHandover, {})
            yield* held.release
            assert.strictEqual((yield* Fiber.join(started)).state, 'running')
          }),
      })
      yield* restart({
        db,
        plugins: [repinningPlugin],
        use: session =>
          Effect.gen(function* () {
            const resumed = yield* session.kernel.invoke(runsResume, { runId: 'run-1' })
            assert.strictEqual(resumed.state, 'completed')
            assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

/** The run once this server settled it: `runs.takeOver` answers while the drive it started still runs. */
const settled = (session: { readonly kernel: KernelShape }, runId: string) =>
  Effect.gen(function* () {
    yield* session.kernel.stream(runsWatch, { runId }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
      Stream.runHead,
    )
    const run = yield* session.kernel.invoke(runsGet, { runId })
    assert.strictEqual(run.state, 'completed')

    return run
  })

/**
 * plans/03-harness.md, progressive takeover: an older shared server stays up for its terminals, so nothing restarts and no
 * `runs.recover` runs. It names each run it let go of, and the newer server drives exactly those while both live.
 */
describe('runs.takeOver: a newer server drives what an older one lets go of, while both run', () => {
  it.live('takes a run only once its step ended and its lease is free, and a second ask starts nothing', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      yield* restart({
        db,
        plugins: [held.plugin],
        use: older =>
          restart({
            db,
            plugins: [held.plugin],
            use: newer =>
              Effect.gen(function* () {
                const started = yield* Effect.forkChild(older.kernel.invoke(runsStart, lines(file, 'A', 'B', 'C')))
                yield* held.reached
                yield* older.kernel.invoke(runsHandover, {})
                assert.deepStrictEqual(yield* newer.kernel.invoke(runsTakeOver, { runIds: ['run-1'] }), { taken: [], leased: ['run-1'] })
                const named = yield* Effect.forkChild(older.kernel.invoke(runsHandedOver, { after: 0 }))
                yield* held.release
                assert.deepStrictEqual(yield* Fiber.join(named), { runIds: ['run-1'], next: 1 }, 'the held call answers when the step ended')
                assert.strictEqual((yield* Fiber.join(started)).state, 'running')
                assert.deepStrictEqual(yield* written(file), ['A', 'B'])
                assert.deepStrictEqual(yield* newer.kernel.invoke(runsTakeOver, { runIds: ['run-1', 'run-1', 'run-gone'] }), { taken: ['run-1'], leased: [] })
                assert.strictEqual((yield* settled(newer, 'run-1')).redrives, 0, 'a run handed over spent no redrive budget')
                assert.deepStrictEqual(yield* newer.kernel.invoke(runsTakeOver, { runIds: ['run-1'] }), { taken: [], leased: [] })
                assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C'], 'every step ran once')
              }),
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('tells whoever follows runs how a run it took over ended, since no call here carries that run', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      const told = yield* Deferred.make<readonly [string, string]>()
      const follower = definePlugin({
        id: 'follower',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsRested).observe({
            name: 'follower',
            tap: event => (event._tag === 'Succeeded' ? Deferred.succeed(told, [event.input.run.runId, event.input.run.state] as const) : Effect.void),
          }),
        ]),
      })
      yield* restart({
        db,
        plugins: [held.plugin],
        use: older =>
          restart({
            db,
            plugins: [held.plugin, follower],
            use: newer =>
              Effect.gen(function* () {
                const started = yield* Effect.forkChild(older.kernel.invoke(runsStart, lines(file, 'A', 'B', 'C')))
                yield* held.reached
                yield* older.kernel.invoke(runsHandover, {})
                yield* held.release
                yield* older.kernel.invoke(runsHandedOver, { after: 0 })
                yield* Fiber.join(started)
                assert.deepStrictEqual(yield* newer.kernel.invoke(runsTakeOver, { runIds: ['run-1'] }), { taken: ['run-1'], leased: [] })
                assert.deepStrictEqual(yield* Deferred.await(told), ['run-1', 'completed'])
              }),
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a run whose work goes on outside the process moves at once, without waiting for its step', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      yield* restart({
        db,
        plugins: [held.plugin],
        use: older =>
          restart({
            db,
            plugins: [held.plugin],
            use: newer =>
              Effect.gen(function* () {
                yield* Effect.forkChild(older.kernel.invoke(runsStart, lines(file, 'A', 'B', 'C')))
                yield* held.reached
                yield* older.kernel.invoke(runsHandover, { detached: ['run-1'] })
                assert.deepStrictEqual(yield* older.kernel.invoke(runsHandedOver, { after: 0 }), { runIds: ['run-1'], next: 1 })
                yield* held.release
                yield* newer.kernel.invoke(runsTakeOver, { runIds: ['run-1'] })
                yield* settled(newer, 'run-1')
                assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C'], 'the step that was cut ran once, in the newer server')
              }),
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a run told to stop stays with its server until its work there has ended', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const reached = yield* Deferred.make<void>()
      const closing = yield* Deferred.make<void>()
      const closed = yield* Deferred.make<void>()
      // Line B never ends by itself, and takes its time to close once it is cut.
      const slowToClose = definePlugin({
        id: 'gate',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(fixtureAppend).around({
            name: 'gate',
            band: 'outermost',
            wrap: next => input =>
              input.line === 'B'
                ? Effect.andThen(Deferred.succeed(reached, undefined), Effect.never).pipe(
                    Effect.onInterrupt(() => Effect.andThen(Deferred.succeed(closing, undefined), Deferred.await(closed))),
                  )
                : next(input),
          }),
        ]),
      })
      // The run pinned the plugin, so the newer server has it too; there it holds no line of this run.
      const through = yield* gate('no such line')
      yield* restart({
        db,
        plugins: [slowToClose],
        use: older =>
          restart({
            db,
            plugins: [through.plugin],
            use: newer =>
              Effect.gen(function* () {
                const started = yield* Effect.forkChild(older.kernel.invoke(runsStart, lines(file, 'A', 'B', 'C')))
                yield* Deferred.await(reached)
                yield* older.kernel.invoke(runsHandover, { detached: ['run-1'] })
                yield* Deferred.await(closing)
                // Several turns of the scheduler: a drive that did not wait would have given its lease up by now.
                yield* Effect.forEach(Array.from({ length: 50 }), () => older.kernel.invoke(runsGet, { runId: 'run-1' }), { discard: true })
                assert.deepStrictEqual(yield* newer.kernel.invoke(runsTakeOver, { runIds: ['run-1'] }), { taken: [], leased: ['run-1'] })
                yield* Deferred.succeed(closed, undefined)
                assert.deepStrictEqual(yield* older.kernel.invoke(runsHandedOver, { after: 0 }), { runIds: ['run-1'], next: 1 })
                yield* Fiber.join(started)
                assert.deepStrictEqual(yield* newer.kernel.invoke(runsTakeOver, { runIds: ['run-1'] }), { taken: ['run-1'], leased: [] })
                yield* settled(newer, 'run-1')
                assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C'])
              }),
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a run let go of just as the server takes its runs back is still named, so it is driven again', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      yield* restart({
        db,
        plugins: [held.plugin],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, lines(file, 'A', 'B', 'C')))
            yield* held.reached
            // Told to stop while handing over; the hand-over is off again before that drive ended.
            yield* session.kernel.invoke(runsHandover, { detached: ['run-1'] })
            yield* session.kernel.invoke(runsHandover, { takeBack: true })
            assert.deepStrictEqual(yield* session.kernel.invoke(runsHandedOver, { after: 0 }), { runIds: ['run-1'], next: 1 })
            assert.strictEqual((yield* Fiber.join(started)).state, 'running')
            yield* held.release
            assert.deepStrictEqual(yield* session.kernel.invoke(runsTakeOver, { runIds: ['run-1'] }), { taken: ['run-1'], leased: [] })
            yield* settled(session, 'run-1')
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a server that takes its runs back drives them again, and stops handing over', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      yield* restart({
        db,
        plugins: [held.plugin],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(session.kernel.invoke(runsStart, lines(file, 'A', 'B', 'C')))
            yield* held.reached
            yield* session.kernel.invoke(runsHandover, {})
            yield* held.release
            yield* Fiber.join(started)
            yield* session.kernel.invoke(runsHandover, { takeBack: true })
            assert.deepStrictEqual(yield* session.kernel.invoke(runsTakeOver, { runIds: ['run-1'] }), { taken: ['run-1'], leased: [] })
            yield* settled(session, 'run-1')
            const next = yield* session.kernel.invoke(runsStart, { ...lines(file, 'D', 'E'), runId: 'run-2' })
            assert.strictEqual(next.state, 'completed', 'a run started after it was taken back runs to its end here')
            assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C', 'D', 'E'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

const fixtureStamp = defineOperation({
  id: 'fixture.stamp',
  kind: 'mutation',
  description: 'Stamps nothing; a step of fixture.owned calls it. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
})

/** Plugin R: owns the operation one of the run's steps calls. */
const stampPlugin = definePlugin({
  id: 'stamp',
  version: '1.0.0',
  operations: [fixtureStamp],
  setup: Effect.succeed([contribute(fixtureStamp).impl({ name: 'stamp', run: () => Effect.succeed({}) })]),
})

/** Plugin P: registers kind `fixture.owned`, which stamps once, then appends its lines. */
const ownerPlugin = definePlugin({
  id: 'owner',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'fixture.owned',
      description: 'Stamps, then appends lines to a file.',
      input: LinesInput,
      output: Schema.Struct({}),
      startOperation: null,
      run: input =>
        Effect.andThen(
          activity('stamp', () => invoke(fixtureStamp, {}), { output: Schema.Struct({}) }),
          Effect.forEach(
            input.lines,
            line =>
              activity(`line:${line}`, ({ idempotencyKey }) => invoke(fixtureAppend, { path: input.path, line, idempotencyKey }), {
                output: Schema.Struct({ idempotencyKey: Schema.String, outcome: Schema.String }),
              }),
            { discard: true },
          ),
        ).pipe(Effect.as({})),
    }),
  ),
})

/** Plugin Q: loaded beside the run, and nothing the run does calls it. */
const unrelatedPlugin = definePlugin({
  id: 'unrelated',
  version: '1.0.0',
  operations: [
    defineOperation({ id: 'unrelated.ping', kind: 'query', description: 'Answers nothing. Read-only.', input: Schema.Struct({}), output: Schema.Struct({}) }),
  ],
  setup: Effect.succeed([]),
})

/**
 * 2026-12-16: turning the builtin `sessions` plugin off failed 13 runs at the next handover, although none of them called
 * it: recovery failed a run on any plugin it pinned that was gone. Only the plugins a run depends on count now.
 */
describe('runs.recover: a removed plugin fails only the runs that depend on it', () => {
  /** Starts a `fixture.owned` run on `plugins` with the gate, and hands it over at line B. */
  const handedOver = (plugins: ReadonlyArray<Plugin<never>>) =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      yield* restart({
        db,
        plugins: [held.plugin, ...plugins],
        use: session =>
          Effect.gen(function* () {
            const started = yield* Effect.forkChild(
              session.kernel.invoke(runsStart, { kind: 'fixture.owned', input: { path: file, lines: ['A', 'B', 'C'] }, runId: 'run-1' }),
            )
            yield* held.reached
            yield* session.kernel.invoke(runsHandover, {})
            yield* held.release
            assert.strictEqual((yield* Fiber.join(started)).state, 'running')
          }),
      })

      return { db, file, gate: held.plugin }
    })

  /** The same rule on the side that hands over: the newer server would fail such a run, so the older one keeps it. */
  it.live('a run that depends on a plugin the newer server does not load stays and ends here; the others move', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const project = `${file}.project`
      const heldB = yield* gate('B', 'gate-b')
      const heldE = yield* gate('E', 'gate-e')
      const shared = [heldB.plugin, heldE.plugin, ownerPlugin]
      yield* restart({
        db,
        plugins: [...shared, stampPlugin],
        use: older =>
          restart({
            db,
            plugins: shared,
            use: newer =>
              Effect.gen(function* () {
                const kept = yield* Effect.forkChild(
                  older.kernel.invoke(runsStart, { kind: 'fixture.owned', input: { path: project, lines: ['A', 'B', 'C'] }, runId: 'run-1' }),
                )
                const moved = yield* Effect.forkChild(older.kernel.invoke(runsStart, { ...lines(file, 'D', 'E', 'F'), runId: 'run-2' }))
                yield* heldB.reached
                yield* heldE.reached
                const taker = yield* takerOf(newer.kernel)
                // Named as detached: a run that stays is not cut either.
                assert.deepStrictEqual(yield* older.kernel.invoke(runsHandover, { taker, detached: ['run-1'] }), {
                  runIds: ['run-2'],
                  staying: ['run-1'],
                })
                yield* heldB.release
                yield* heldE.release
                assert.strictEqual((yield* Fiber.join(kept)).state, 'completed', 'it went on to its end where its plugin is')
                assert.strictEqual((yield* Fiber.join(moved)).state, 'running')
                assert.deepStrictEqual(yield* older.kernel.invoke(runsHandedOver, { after: 0 }), { runIds: ['run-2'], next: 1 })
                assert.deepStrictEqual(yield* newer.kernel.invoke(runsTakeOver, { runIds: ['run-2'] }), { taken: ['run-2'], leased: [] })
                yield* settled(newer, 'run-2')
                assert.deepStrictEqual(yield* written(project), ['A', 'B', 'C'])
                assert.deepStrictEqual(yield* written(file), ['D', 'E', 'F'])
              }),
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  /** Whether a kind re-pins is the newer server's to say: a kind only a project's plugin registers is unknown there. */
  it.live('a kind that re-pins stays when the newer server does not know it, and moves when it does', () =>
    Effect.gen(function* () {
      /** One hand-over at line B. The newer server never loads the gate, a plugin the run depends on. */
      const handOverTo = (newerPlugins: ReadonlyArray<Plugin<never>>) =>
        Effect.gen(function* () {
          const { db, file } = yield* scratch
          const held = yield* gate('B')
          return yield* restart({
            db,
            plugins: [held.plugin, repinningPlugin],
            use: older =>
              restart({
                db,
                plugins: newerPlugins,
                use: newer =>
                  Effect.gen(function* () {
                    const started = yield* Effect.forkChild(
                      older.kernel.invoke(runsStart, { kind: 'fixture.repinning', input: { path: file, lines: ['A', 'B', 'C'] }, runId: 'run-1' }),
                    )
                    yield* held.reached
                    const handed = yield* older.kernel.invoke(runsHandover, { taker: yield* takerOf(newer.kernel) })
                    yield* held.release
                    const { state } = yield* Fiber.join(started)
                    if (handed.runIds.length > 0) yield* newer.kernel.invoke(runsTakeOver, handed)
                    yield* settled(newer, 'run-1')

                    return { handed, state, lines: yield* written(file) }
                  }),
              }),
          })
        })
      assert.deepStrictEqual(yield* handOverTo([]), {
        handed: { runIds: [], staying: ['run-1'] },
        state: 'completed',
        lines: ['A', 'B', 'C'],
      })
      assert.deepStrictEqual(yield* handOverTo([repinningPlugin]), {
        handed: { runIds: ['run-1'], staying: [] },
        state: 'running',
        lines: ['A', 'B', 'C'],
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a run continues when a pinned plugin it never called is removed', () =>
    Effect.gen(function* () {
      const { db, file, gate: held } = yield* handedOver([ownerPlugin, stampPlugin, unrelatedPlugin])
      yield* restart({
        db,
        plugins: [held, ownerPlugin, stampPlugin],
        use: session =>
          Effect.gen(function* () {
            const report = yield* session.kernel.invoke(runsRecover, {})
            assert.deepStrictEqual(report.failed, [])
            assert.deepStrictEqual(
              report.resumed.map(run => [run.runId, run.state]),
              [['run-1', 'completed']],
            )
            assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a run fails with the re-pin command when the plugin that registers its kind is removed', () =>
    Effect.gen(function* () {
      const { db, file, gate: held } = yield* handedOver([ownerPlugin, stampPlugin, unrelatedPlugin])
      yield* restart({
        db,
        plugins: [held, stampPlugin, unrelatedPlugin],
        use: session =>
          Effect.gen(function* () {
            const report = yield* session.kernel.invoke(runsRecover, {})
            assert.deepStrictEqual(
              report.failed.map(failure => failure.runId),
              ['run-1'],
            )
            const run = yield* session.kernel.invoke(runsGet, { runId: 'run-1' })
            assert.strictEqual(run.state, 'failed')
            assert.include(run.reason ?? '', 'owner@1.0.0')
            assert.include(run.reason ?? '', 'notre runs retry run-1 --re-pin')
            assert.deepStrictEqual(yield* written(file), ['A', 'B'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a run fails with the re-pin command when the plugin a journaled step called is removed', () =>
    Effect.gen(function* () {
      const { db, file, gate: held } = yield* handedOver([ownerPlugin, stampPlugin, unrelatedPlugin])
      yield* restart({
        db,
        plugins: [held, ownerPlugin, unrelatedPlugin],
        use: session =>
          Effect.gen(function* () {
            const report = yield* session.kernel.invoke(runsRecover, {})
            assert.deepStrictEqual(
              report.failed.map(failure => failure.runId),
              ['run-1'],
            )
            const run = yield* session.kernel.invoke(runsGet, { runId: 'run-1' })
            assert.strictEqual(run.state, 'failed')
            assert.include(run.reason ?? '', 'stamp@1.0.0')
            assert.notInclude(run.reason ?? '', 'unrelated@1.0.0')
            assert.include(run.reason ?? '', 'notre runs retry run-1 --re-pin')
            assert.deepStrictEqual(yield* written(file), ['A', 'B'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('an explicit resume continues a run when a pinned plugin it never called is removed', () =>
    Effect.gen(function* () {
      const { db, file, gate: held } = yield* handedOver([ownerPlugin, stampPlugin, unrelatedPlugin])
      yield* restart({
        db,
        plugins: [held, ownerPlugin, stampPlugin],
        use: session =>
          Effect.gen(function* () {
            const resumed = yield* session.kernel.invoke(runsResume, { runId: 'run-1' })
            assert.strictEqual(resumed.state, 'completed')
            assert.deepStrictEqual(yield* written(file), ['A', 'B', 'C'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('an explicit resume refuses with PlanDrift when a plugin the run depends on is removed', () =>
    Effect.gen(function* () {
      const { db, file, gate: held } = yield* handedOver([ownerPlugin, stampPlugin, unrelatedPlugin])
      yield* restart({
        db,
        plugins: [held, ownerPlugin, unrelatedPlugin],
        use: session =>
          Effect.gen(function* () {
            const refused = yield* Effect.flip(session.kernel.invoke(runsResume, { runId: 'run-1' }))
            assert.strictEqual(refused._tag, 'PlanDrift')
            assert.strictEqual((yield* session.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'running', 'a refused resume changes nothing')
            assert.deepStrictEqual(yield* written(file), ['A', 'B'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a run from before dependencies were recorded still fails on any pinned plugin removed', () =>
    Effect.gen(function* () {
      const { db, file, gate: held } = yield* handedOver([ownerPlugin, stampPlugin, unrelatedPlugin])
      const sql = SqlClient.SqlClient.pipe(Effect.provideContext(yield* Layer.build(SqlitePlatform.node({ filename: db }))))
      yield* Effect.flatMap(sql, client => client`UPDATE runs SET depends_on = NULL WHERE run_id = 'run-1'`)
      yield* restart({
        db,
        plugins: [held, ownerPlugin, stampPlugin],
        use: session =>
          Effect.gen(function* () {
            const report = yield* session.kernel.invoke(runsRecover, {})
            assert.deepStrictEqual(
              report.failed.map(failure => failure.runId),
              ['run-1'],
            )
            const run = yield* session.kernel.invoke(runsGet, { runId: 'run-1' })
            assert.include(run.reason ?? '', 'unrelated@1.0.0')
            assert.deepStrictEqual(yield* written(file), ['A', 'B'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
