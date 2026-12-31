import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Deferred, Effect, Layer, Option, Queue, Ref, Schedule, Schema, Stream, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { type SourceEvent, triggersCreate, triggersHistory, triggerSource } from '../src/index.ts'
import { as, boot, type Recorded, scratch, supervise } from './harness.ts'

/**
 * A source that watches every run's events (`goal.turns`) sends one checkpoint per event, and each one was a commit: three
 * goals made 806 commits a minute on the owner's server (2026-12-24) to say that nothing had to fire.
 */

const checkpoint = (after: number): SourceEvent => ({ key: null, subject: null, summary: '', data: null, cursor: { after }, checkpoint: true })

/** Twenty checkpoints at once, then whatever the test offers. */
const positions = (later: Queue.Queue<SourceEvent>, handled: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-positions',
    version: '1.0.0',
    setup: Effect.succeed(
      triggerSource({
        type: 'fixture.positions',
        description: 'Twenty positions that fire nothing.',
        config: Schema.Struct({}),
        describe: () => ({ summary: 'positions' }),
        events: () =>
          Stream.fromIterable(Array.from({ length: 20 }, (_, index) => checkpoint(index + 1))).pipe(
            Stream.concat(Stream.fromEffectDrain(Deferred.succeed(handled, undefined))),
            Stream.concat(Stream.fromQueue(later)),
          ),
      }),
    ),
  })

/** Every position the supervisor saves, in order: a SQL trigger records it whichever connection writes. */
const watchSaves = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE saved_positions (id INTEGER PRIMARY KEY, cursor TEXT)`
  yield* sql`CREATE TRIGGER record_position AFTER UPDATE OF cursor ON triggers BEGIN INSERT INTO saved_positions (cursor) VALUES (NEW.cursor); END`

  return Effect.map(sql<{ readonly cursor: string }>`SELECT cursor FROM saved_positions ORDER BY id`, rows => rows.map(row => row.cursor))
})

const started = (checkpointInterval: '1 hour' | '100 millis') =>
  Effect.gen(function* () {
    const { db } = yield* scratch
    const later = yield* Queue.unbounded<SourceEvent>()
    const handled = yield* Deferred.make<void>()
    const kernel = yield* boot({
      db,
      calls: yield* Ref.make<ReadonlyArray<Recorded>>([]),
      triggers: { checkpointInterval },
      plugins: [positions(later, handled)],
    })
    // Its own connection, open until the test ends: `saved` still reads through it after this returns.
    const connection = yield* Layer.build(SqlitePlatform.node({ filename: db }))
    const saved = yield* Effect.provideContext(watchSaves, connection)
    yield* as(
      kernel.invoke(triggersCreate, {
        name: 'positions',
        source: { type: 'fixture.positions', config: {} },
        action: { _tag: 'Invoke', operation: 'fixture.record', input: { note: '{{event.key}}' } },
      }),
    )
    const { next } = yield* supervise(kernel)
    yield* Deferred.await(handled)

    return { later, next, saved }
  })

const decodePosition = Schema.decodeUnknownOption(Schema.Struct({ after: Schema.Int }))

/** A source that goes on from its saved position: 21 fires, the other 24 only move the position. `starts` records where each start began. */
const resuming = (options: { readonly starts: Ref.Ref<ReadonlyArray<number>>; readonly handled: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'fixture-resuming',
    version: '1.0.0',
    setup: Effect.succeed(
      triggerSource({
        type: 'fixture.resuming',
        description: 'Goes on from its saved position; 21 fires.',
        config: Schema.Struct({}),
        describe: () => ({ summary: 'resuming' }),
        events: (_config, context) => {
          const after = Option.match(decodePosition(context.cursor), { onNone: () => 0, onSome: cursor => cursor.after })
          const left = Array.from({ length: 25 }, (_, index) => index + 1).filter(position => position > after)

          return Stream.fromEffectDrain(Ref.update(options.starts, starts => [...starts, after])).pipe(
            Stream.concat(
              Stream.fromIterable(left.map(position => (position === 21 ? { ...checkpoint(21), key: 'fired', checkpoint: false } : checkpoint(position)))),
            ),
            Stream.concat(Stream.fromEffectDrain(Deferred.succeed(options.handled, undefined))),
            Stream.concat(Stream.never),
          )
        },
      }),
    ),
  })

const until = (read: Effect.Effect<ReadonlyArray<string>, unknown>, last: string) =>
  read.pipe(Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: rows => rows.at(-1) === last }))

describe('the positions a source reports', () => {
  it.live('are saved once per interval while nothing fires, and at once with a fire', () =>
    Effect.gen(function* () {
      const { later, next, saved } = yield* started('1 hour')
      assert.deepStrictEqual(yield* saved, ['{"after":1}'], 'twenty positions in one interval are one save')

      yield* Queue.offer(later, { key: 'fired', subject: null, summary: 'fired', data: null, cursor: { after: 21 } })
      assert.strictEqual((yield* next).outcome, 'fired')
      assert.deepStrictEqual(yield* until(saved, '{"after":21}'), ['{"after":1}', '{"after":21}'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // 2026-12-24: `goal.turns` started 7,772 `trigger fire` spans in 15 minutes for positions that fire nothing.
  it.live('leave no fire span, while a fire still has one', () =>
    Effect.gen(function* () {
      const spans: Array<string> = []
      const recording = Tracer.make({
        span: options => {
          spans.push(options.name)
          return new Tracer.NativeSpan(options)
        },
      })
      const { later, next } = yield* started('1 hour').pipe(Effect.withTracer(recording))
      assert.notInclude(spans, 'trigger fire', 'twenty positions start no fire span')

      yield* Queue.offer(later, { key: 'fired', subject: null, summary: 'fired', data: null, cursor: { after: 21 } })
      assert.strictEqual((yield* next).outcome, 'fired')
      assert.strictEqual(spans.filter(name => name === 'trigger fire').length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('end with the newest one saved, even when the source then goes quiet', () =>
    Effect.gen(function* () {
      const { saved } = yield* started('100 millis')
      assert.isBelow((yield* until(saved, '{"after":20}')).length, 20)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('lose only the positions of the last interval in a crash, never a fire', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const starts = yield* Ref.make<ReadonlyArray<number>>([])
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const lifetime = (filename: string) =>
        Effect.gen(function* () {
          const handled = yield* Deferred.make<void>()
          const kernel = yield* boot({ db: filename, calls, triggers: { checkpointInterval: '1 hour' }, plugins: [resuming({ starts, handled })] })

          return { kernel, handled }
        })
      const first = yield* lifetime(db)
      const trigger = yield* as(
        first.kernel.invoke(triggersCreate, {
          name: 'resuming',
          source: { type: 'fixture.resuming', config: {} },
          action: { _tag: 'Invoke', operation: 'fixture.record', input: { note: '{{event.key}}' } },
        }),
      )
      yield* supervise(first.kernel)
      yield* Deferred.await(first.handled)
      // What a crash leaves: the committed rows, copied while the server still runs and still holds positions 22 to 25.
      const crashed = file('crashed.sqlite')
      yield* Effect.provide(
        Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`VACUUM INTO ${crashed}`),
        SqlitePlatform.node({ filename: db }),
      )

      const second = yield* lifetime(crashed)
      yield* supervise(second.kernel)
      yield* Deferred.await(second.handled)
      assert.deepStrictEqual(yield* Ref.get(starts), [0, 21], 'the next server goes on right after the fire')
      assert.strictEqual((yield* Ref.get(calls)).length, 1, 'the fire is not repeated')
      const fires = yield* as(second.kernel.invoke(triggersHistory, { id: trigger.id }))
      assert.deepStrictEqual(
        fires.map(fire => fire.outcome),
        ['fired'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
