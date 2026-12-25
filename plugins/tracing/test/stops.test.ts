import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, Layer, Schema, Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { StatementCounts } from '@notrecode/storage/statement-counts'
import { Host, type ProcessUse } from '@notrecode/host'
import { causeOf } from '../src/stop-causes.ts'
import { makeStops, type StopsOptions } from '../src/stops.ts'
import { exportingTracer } from '../src/tracer-exporter.ts'
import { spanContribution } from '../src/tracing.ts'

const notesSearch = defineOperation({ id: 'notes.search', kind: 'query', input: Schema.Struct({}), output: Schema.Void })

const services = () => Layer.mergeAll(SqliteClient.layer({ filename: ':memory:' }), NodeServices.layer)

/** A recorder on a clock the test moves: `hold` is work that keeps the thread that long. */
const recorder = (options: StopsOptions = {}) =>
  Effect.gen(function* () {
    let time = 0
    yield* TestClock.adjust('1 day')
    const stops = yield* makeStops({ ...options, now: () => time })
    const tracer = exportingTracer({ export: () => undefined }, stops.context)
    const hold = (ms: number) => Effect.sync(() => void (time += ms))
    const traced = <A, E, R>(name: string, work: Effect.Effect<A, E, R>) => work.pipe(Effect.withSpan(name), Effect.withTracer(tracer))

    return { ...stops, hold, traced }
  })

describe('server stops', () => {
  it.effect('names the work that held the thread, not the work that waited for it', () =>
    Effect.gen(function* () {
      const stops = yield* recorder()
      const done = yield* Deferred.make<void>()
      const waits = yield* Effect.forkChild(stops.traced('op accounts.list', Deferred.await(done)), { startImmediately: true })
      yield* stops.traced('op threads.list', stops.hold(1_300))
      yield* stops.hold(200)
      yield* stops.look
      yield* Deferred.succeed(done, undefined)
      yield* Fiber.join(waits)

      const answer = yield* stops.read({})
      assert.deepStrictEqual(
        answer.stops.map(stop => ({ ms: stop.ms, work: stop.work })),
        [{ ms: 1_400, work: [{ name: 'op threads.list', caller: null, ms: 1_300, times: 1, longestMs: 1_300 }] }],
      )
      assert.include(answer, { count: 1, totalMs: 1_400, longestMs: 1_400, unnamedMs: 100 })
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.effect('names a database statement by its text and its sender, never its values', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* TestClock.adjust('1 day')
      // Each look at the clock is 400 ms later, so every piece of work takes long enough to be kept.
      let time = 0
      const stops = yield* makeStops({ now: () => (time += 400) })
      const notes = definePlugin({
        id: 'notes',
        version: '1.0.0',
        operations: [notesSearch],
        setup: Effect.succeed([contribute(notesSearch).impl({ name: 'sql', run: () => Effect.asVoid(Effect.orDie(sql`SELECT ${'private words'} AS words`)) })]),
      })
      const tracing = definePlugin({
        id: 'spans',
        version: '1.0.0',
        setup: Effect.succeed([spanContribution(exportingTracer({ export: () => undefined }, stops.context), [], true)]),
      })
      yield* (yield* makeKernel([tracing, notes])).invoke(notesSearch, {})
      yield* stops.look

      const answer = yield* stops.read({})
      const statement = answer.work.find(work => work.name.startsWith('SELECT'))
      assert.deepInclude(statement, { name: 'SELECT ? AS words', caller: 'op notes.search' })
      assert.notInclude(JSON.stringify(answer), 'private words')
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.effect('names a statement of work that started before tracing was there', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* StatementCounts.start(sql)
      const stops = yield* recorder()
      const slow = sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300000) SELECT max(i) AS top FROM n`
      yield* slow.pipe(Effect.withSpan('write log copy'))
      yield* stops.traced('op notes.search', Effect.andThen(slow, stops.hold(900)))
      yield* stops.look

      const { work } = yield* stops.read({})
      const statements = work.filter(piece => piece.name.startsWith('WITH RECURSIVE'))
      // The traced one took no time on the recorder's own clock; it must not be counted a second time.
      assert.deepStrictEqual(
        statements.map(piece => piece.caller),
        ['write log copy'],
      )
      assert.include(
        work.map(piece => piece.name),
        'op notes.search',
      )
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer))),
  )

  it.effect('says how many of one name there were, and how long the longest took', () =>
    Effect.gen(function* () {
      const stops = yield* recorder()
      for (const ms of [300, 700, 200]) yield* stops.traced('op runs.list', stops.hold(ms))
      yield* stops.look

      const answer = yield* stops.read({})
      assert.deepStrictEqual(
        answer.stops.map(stop => stop.work),
        [[{ name: 'op runs.list', caller: null, ms: 1_200, times: 3, longestMs: 700 }]],
      )
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.effect('reads a stop that an older server, still running, wrote after the table was brought up to date', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const stops = yield* recorder()
      const work = { name: 'op threads.list', caller: null, ms: 300 }
      yield* stops.traced('op runs.list', stops.hold(1_100))
      yield* stops.look
      yield* sql`INSERT INTO server_stops (at_ms, ms, work, used) VALUES (1000, 400, ${JSON.stringify([work])}, ${JSON.stringify({ cpuMs: 390 })})`

      const answer = yield* stops.read({ since: 0 })
      assert.deepStrictEqual(
        answer.stops.map(stop => ({ ms: stop.ms, work: stop.work })),
        [
          { ms: 1_000, work: [{ name: 'op runs.list', caller: null, ms: 1_100, times: 1, longestMs: 1_100 }] },
          { ms: 400, work: [{ ...work, times: null, longestMs: null }] },
        ],
      )
      assert.deepInclude(answer.stops[1], { cause: null, used: null })
      assert.include(answer, { count: 2, totalMs: 1_400, unreadable: 0 })
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.effect('opens a database that a removed step already rewrote, and lists its stops', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* recorder()
      const work = [{ name: 'op threads.list', caller: null, ms: 300, times: null, longestMs: null }]
      yield* sql`INSERT INTO _migrations (plugin, id, applied_at) VALUES ('observability-stops', '003_how_many_and_the_longest', 1000)`
      yield* sql`INSERT INTO server_stops (at_ms, ms, work) VALUES (1000, 400, ${JSON.stringify(work)})`

      const reopened = yield* recorder()
      yield* reopened.traced('op runs.list', reopened.hold(1_100))
      yield* reopened.look
      const answer = yield* reopened.read({ since: 0, sort: 'newest' })
      assert.deepStrictEqual(
        answer.stops.map(stop => stop.work),
        [[{ name: 'op runs.list', caller: null, ms: 1_100, times: 1, longestMs: 1_100 }], work],
      )
      assert.strictEqual(answer.unreadable, 0)
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.effect('answers the other stops when one cannot be read, and says how many it left out', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const stops = yield* recorder()
      yield* sql`INSERT INTO server_stops (at_ms, ms, work) VALUES (1000, 400, '[]')`
      yield* sql`INSERT INTO server_stops (at_ms, ms, work) VALUES (2000, 9000, 'cut o')`
      yield* sql`INSERT INTO server_stops (at_ms, ms, work) VALUES (3000, 8000, '[{"title":"op threads.list"}]')`
      yield* sql`INSERT INTO server_stops (at_ms, ms, work) VALUES (4000, 500, '[]')`

      const answer = yield* stops.read({ since: 0, sort: 'newest' })
      assert.deepStrictEqual(
        answer.stops.map(stop => stop.ms),
        [500, 400],
      )
      assert.include(answer, { count: 2, totalMs: 900, longestMs: 500, unnamedMs: 900, unreadable: 2 })
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.effect('leaves out ordinary work, and does not count it for the next stop', () =>
    Effect.gen(function* () {
      const stops = yield* recorder()
      yield* stops.traced('op short.work', stops.hold(120))
      yield* stops.look
      yield* stops.traced('op long.work', stops.hold(900))
      yield* stops.look

      const answer = yield* stops.read({})
      assert.deepStrictEqual(
        answer.stops.map(stop => stop.work.map(work => work.name)),
        [['op long.work']],
      )
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.effect.each(['a newer one replaces it', 'its plugin closes'] as const)('keeps nothing more of the work that goes on once %s', how =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const replaced = yield* Deferred.make<void>()
      const stops = yield* recorder()
      yield* stops.watch({ retired: Deferred.await(replaced) }).pipe(Scope.provide(scope))
      // A loop or a board that was open before the settings changed: its calls go on under the tracer they began with.
      const change = yield* Deferred.make<void>()
      const ended = yield* Deferred.make<void>()
      const goesOn = Effect.andThen(Deferred.await(change), stops.hold(900).pipe(Effect.withSpan('op board.read')))
      const loop = yield* Effect.forkChild(stops.traced('trigger loop', Effect.andThen(goesOn, Deferred.succeed(ended, undefined))), { startImmediately: true })

      yield* how === 'its plugin closes' ? Scope.close(scope, Exit.void) : Deferred.succeed(replaced, undefined)
      // The replaced recorder's own loop hears of it in its next step.
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }))
      yield* Deferred.succeed(change, undefined)
      yield* Deferred.await(ended)
      yield* Fiber.join(loop)
      yield* stops.look

      const answer = yield* stops.read({})
      assert.deepStrictEqual(
        answer.stops.map(stop => stop.work),
        [[]],
      )
      yield* Scope.close(scope, Exit.void)
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.effect('reads what the process did in a stop, without the ordinary work before it', () =>
    Effect.gen(function* () {
      const host = yield* Host
      let use: ProcessUse = { cpuMs: 5_000, systemMs: 400, waits: 9_000, takenOff: 70, diskReads: 0, pageFaults: 3 }
      let hear: (collection: { readonly startMs: number; readonly ms: number }) => void = () => undefined
      const machine = { ...host, processUse: Effect.sync(() => use), onCollection: (heard: typeof hear) => Effect.sync(() => void (hear = heard)) }
      const stops = yield* recorder().pipe(Effect.provideService(Host, machine))
      // Ordinary work: much of everything, and a collection of its own.
      yield* stops.hold(100)
      use = { ...use, cpuMs: 5_090, waits: 9_800 }
      yield* stops.look
      yield* stops.hold(900)
      use = { cpuMs: 5_150, systemMs: 420, waits: 10_600, takenOff: 75, diskReads: 0, pageFaults: 3 }
      yield* stops.look
      // Heard of only after the look that saw the stop: one before it, one across its beginning.
      hear({ startMs: 10, ms: 40 })
      hear({ startMs: 90, ms: 30 })

      const answer = yield* stops.read({})
      const used = { cpuMs: 60, systemMs: 20, collectMs: 20, waits: 800, takenOff: 5, diskReads: 0, pageFaults: 0 }
      assert.deepStrictEqual(
        answer.stops.map(stop => ({ ms: stop.ms, cause: stop.cause, used: stop.used })),
        [{ ms: 800, cause: 'disk', used }],
      )
      assert.deepStrictEqual(answer.causes, [{ cause: 'disk', totalMs: 800, stops: 1 }])
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.effect('keeps the disk reads unknown where the system does not count them', () =>
    Effect.gen(function* () {
      const host = yield* Host
      let use: ProcessUse = { cpuMs: 0, systemMs: 0, waits: 0, takenOff: 0, diskReads: null, pageFaults: 0 }
      const stops = yield* recorder().pipe(Effect.provideService(Host, { ...host, processUse: Effect.sync(() => use) }))
      yield* stops.hold(900)
      use = { ...use, waits: 1_300 }
      yield* stops.look

      const answer = yield* stops.read({})
      assert.deepStrictEqual(
        answer.stops.map(stop => ({ cause: stop.cause, diskReads: stop.used?.diskReads })),
        [{ cause: 'disk', diskReads: null }],
      )
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.effect('has no cause for a stop recorded before the process was read', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const stops = yield* recorder()
      yield* sql`INSERT INTO server_stops (at_ms, ms, load, pid, work) VALUES (1000, 400, NULL, NULL, '[]')`

      const answer = yield* stops.read({ since: 0 })
      assert.deepStrictEqual(
        answer.stops.map(stop => ({ cause: stop.cause, used: stop.used })),
        [{ cause: null, used: null }],
      )
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  // Readings of made-up stops of each kind on macOS and Linux, 2026-12-25.
  it.each([
    ['computing', { ms: 500, cpuMs: 485, collectMs: 0, waits: 0, takenOff: 2_837, diskReads: 0 }],
    ['computing', { ms: 500, cpuMs: 461, collectMs: 1, waits: 8, takenOff: 112, diskReads: 0 }],
    ['disk', { ms: 249, cpuMs: 26, collectMs: 0, waits: 2_369, takenOff: 107, diskReads: 0 }],
    ['disk', { ms: 249, cpuMs: 26, collectMs: 0, waits: 2_369, takenOff: 107, diskReads: null }],
    ['disk', { ms: 1_588, cpuMs: 33, collectMs: 0, waits: 649, takenOff: 12, diskReads: 5_024 }],
    ['memory', { ms: 555, cpuMs: 541, collectMs: 296, waits: 0, takenOff: 580, diskReads: 0 }],
    ['waiting', { ms: 505, cpuMs: 0, collectMs: 0, waits: 0, takenOff: 1, diskReads: 0 }],
  ] as const)('reads %s from %o', (cause, { ms, ...used }) => {
    assert.strictEqual(causeOf({ ms, used: { ...used, systemMs: 0, pageFaults: 0 } }), cause)
  })

  it.effect('keeps a stop in the database, the oldest going first', () =>
    Effect.gen(function* () {
      const stops = yield* recorder({ maxStops: 2 })
      for (const ms of [1_100, 2_100, 3_100]) {
        yield* stops.hold(ms)
        yield* stops.look
      }
      yield* stops.read({})

      const restarted = yield* recorder({ maxStops: 2 })
      const answer = yield* restarted.read({ since: 0, sort: 'newest' })
      assert.deepStrictEqual(
        answer.stops.map(stop => stop.ms),
        [3_000, 2_000],
      )
    }).pipe(Effect.scoped, Effect.provide(services())),
  )
})
