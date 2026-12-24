import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { SqlClient } from 'effect/sql'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Option, Queue, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { awaitTimer, runKind } from '../src/authoring.ts'
import { runsList, runsPrune, runsStart, runsStorage } from '../src/index.ts'
import { platform, restart, scratch } from './fixtures.ts'

/** `fixture.sleep` parks in `waiting` on a durable timer far in the future. */
const sleepPlugin = definePlugin({
  id: 'fixture-sleep',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'fixture.sleep',
      description: 'Parks on a one-year timer.',
      input: Schema.Struct({}),
      output: Schema.Struct({ firedAt: Schema.Number }),
      run: () => awaitTimer({ duration: '365 days' }),
    }),
  ),
})

/** Each finished `runs.prune` (the retention sweep's, here) lands in `sweeps`: the test waits on it instead of on time. */
const observePrunes = (sweeps: Queue.Queue<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fixture-prunes',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(runsPrune).observe({
        name: 'record',
        tap: event => (event._tag === 'Succeeded' ? Effect.asVoid(Queue.offer(sweeps, event.output.pruned)) : Effect.void),
      }),
    ]),
  })

const day = '1 day'

describe('runs.storage', () => {
  it('names the pruning operation in backticks, so `notre runs storage --help` reads as prose', () => {
    // Without them the description read "settled runs runs.prune could delete": the operation id ran into the sentence.
    assert.include(runsStorage.description, 'settled runs that `runs.prune` could delete')
  })
})

describe('runs.retention', () => {
  it.effect('prunes settled runs past olderThanDays once a day, keeps the keepLatest newest, never a live or parked run', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const sweeps = yield* Queue.unbounded<ReadonlyArray<string>>()
      yield* restart({
        db,
        runs: { retention: { olderThanDays: 7, keepLatest: 1 }, storageWarning: false, timerPollInterval: '1 day' },
        plugins: [sleepPlugin, observePrunes(sweeps)],
        use: session =>
          Effect.gen(function* () {
            const start = (runId: string, lines: ReadonlyArray<string>) =>
              session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines }, runId })
            assert.strictEqual((yield* start('old-a', ['a'])).state, 'completed')
            yield* TestClock.adjust('1 second')
            assert.strictEqual((yield* start('old-b', ['b'])).state, 'completed')
            assert.strictEqual((yield* start('parked', ['deploy'])).state, 'waitingApproval')
            assert.strictEqual((yield* session.kernel.invoke(runsStart, { kind: 'fixture.sleep', input: {}, runId: 'sleeping' })).state, 'waiting')

            // The first sweep runs a minute after boot; nothing is a week old yet.
            yield* TestClock.adjust('1 minute')
            assert.deepStrictEqual(yield* Queue.take(sweeps), [])
            // Days 1 to 6 after boot: still nothing older than 7 days.
            for (let sweep = 1; sweep <= 6; sweep++) {
              yield* TestClock.adjust(day)
              assert.deepStrictEqual(yield* Queue.take(sweeps), [], `sweep on day ${sweep}`)
            }
            // Day 7 + 1 minute: both completed runs are past 7 days; keepLatest keeps old-b, the newest settled one.
            yield* TestClock.adjust(day)
            assert.deepStrictEqual(yield* Queue.take(sweeps), ['old-a'])
            yield* TestClock.adjust(day)
            assert.deepStrictEqual(yield* Queue.take(sweeps), [], 'the kept run survives the next sweeps')

            const left = (yield* session.kernel.invoke(runsList, {})).map(run => [run.runId, run.state])
            assert.sameDeepMembers(left, [
              ['old-b', 'completed'],
              ['parked', 'waitingApproval'],
              ['sleeping', 'waiting'],
            ])
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a plugin rebuilt during the day does not sweep again before the day is over', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const sweeps = yield* Queue.unbounded<ReadonlyArray<string>>()
      const runs = { retention: { olderThanDays: 7 }, storageWarning: false, timerPollInterval: '1 day' } as const
      const stored = Effect.flatMap(SqlClient.SqlClient, sql => sql`SELECT name FROM _passes WHERE name = 'runs:retention'`).pipe(
        Effect.tap(Effect.yieldNow),
        Effect.repeat({ until: rows => rows.length === 1 }),
        Effect.provide(SqlitePlatform.node({ filename: db })),
      )
      yield* restart({
        db,
        runs,
        plugins: [observePrunes(sweeps)],
        use: () => Effect.andThen(TestClock.adjust('1 minute'), Effect.andThen(Queue.take(sweeps), stored)),
      })
      yield* restart({
        db,
        runs,
        plugins: [observePrunes(sweeps)],
        use: () =>
          Effect.gen(function* () {
            yield* TestClock.adjust('23 hours')
            assert.isTrue(Option.isNone(yield* Queue.poll(sweeps)))
            yield* TestClock.adjust('1 hour')
            assert.deepStrictEqual(yield* Queue.take(sweeps), [])
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.effect('without runs.retention nothing is pruned, however old the runs get', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const sweeps = yield* Queue.unbounded<ReadonlyArray<string>>()
      yield* restart({
        db,
        // A daily journal poll keeps the 400-day jump to 400 timer wake-ups.
        runs: { storageWarning: false, timerPollInterval: '1 day' },
        plugins: [observePrunes(sweeps)],
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['a'] }, runId: 'old-a' })
            yield* TestClock.adjust('400 days')
            assert.isTrue(Option.isNone(yield* Queue.poll(sweeps)))
            assert.deepStrictEqual(
              (yield* session.kernel.invoke(runsList, {})).map(run => run.runId),
              ['old-a'],
            )
          }),
      })
    }).pipe(Effect.provide(platform)),
  )
})
