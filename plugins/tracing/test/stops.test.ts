import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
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
        [{ ms: 1_400, work: [{ name: 'op threads.list', caller: null, ms: 1_300 }] }],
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
