import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Layer, Ref, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { type Trigger, triggersCreate, triggersList } from '../src/contracts.ts'
import { makeStore, migrations } from '../src/store.ts'
import { as, boot, type Recorded, scratch } from './harness.ts'

const trigger = (id: string, createdAt: number, state: { readonly once: boolean; readonly enabled: boolean; readonly threadId?: string }): Trigger => ({
  id,
  name: id,
  source: { type: 'timer', config: { every: '30m' } },
  where: [],
  action: { _tag: 'Wake', threadId: state.threadId ?? 'thread-1' },
  dedupKey: null,
  rateLimit: { max: 60, perSeconds: 60 },
  onMissed: 'latest',
  once: state.once,
  enabled: state.enabled,
  origin: 'api',
  file: null,
  createdBy: 'test',
  createdAt,
  updatedAt: createdAt,
  summary: 'timer · every 30 minutes',
  fires: 0,
  lastFiredAt: null,
})

const inMemory = <A, E>(body: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  body.pipe(Effect.provide(Layer.fresh(SqlitePlatform.node({ filename: ':memory:' }))), Effect.scoped)

const idsOf = (rows: ReadonlyArray<{ readonly trigger: Trigger }>) => rows.map(row => row.trigger.id)

describe('what the list of triggers holds', () => {
  // 2026-12-25: one list read 1,000 whole triggers and held the server for 649 ms; nearly all were wakes that had fired.
  it.effect('is every trigger on or repeating, whatever its age, and only the newest one-shots that are off', () =>
    inMemory(
      Effect.gen(function* () {
        yield* migrate({ plugin: 'triggers', migrations })
        const store = yield* makeStore
        yield* store.put(trigger('old-on', 1, { once: false, enabled: true }))
        yield* store.put(trigger('old-paused', 2, { once: false, enabled: false }))
        yield* store.put(trigger('old-wake', 3, { once: true, enabled: true, threadId: 'thread-2' }))
        for (let index = 0; index < 5; index++) yield* store.put(trigger(`spent-${index}`, 10 + index, { once: true, enabled: false }))
        yield* store.put(trigger('spent-other', 9, { once: true, enabled: false, threadId: 'thread-2' }))

        assert.deepStrictEqual(idsOf(yield* store.listed({ spentLimit: 2 })), ['spent-4', 'spent-3', 'old-wake', 'old-paused', 'old-on'])
        assert.deepStrictEqual(idsOf(yield* store.listed({ enabled: true, spentLimit: 2 })), ['old-wake', 'old-on'])
        assert.deepStrictEqual(idsOf(yield* store.listed({ enabled: false, spentLimit: 1 })), ['spent-4', 'old-paused'])
        assert.deepStrictEqual(idsOf(yield* store.listed({ threadId: 'thread-2', spentLimit: 2 })), ['spent-other', 'old-wake'])
      }),
    ),
  )

  it.live('is 100 spent one-shots unless the caller asks for another number', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const kernel = yield* boot({ db: dirs.db, calls: yield* Ref.make<ReadonlyArray<Recorded>>([]) })
      const thread = yield* as(kernel.invoke(threadsCreate, { title: 'Deploy' }))
      const create = (name: string, once: boolean) =>
        as(
          kernel.invoke(triggersCreate, {
            id: name,
            name,
            source: { type: 'timer', config: { every: '1d' } },
            action: { _tag: 'Wake', threadId: thread.id },
            once,
            enabled: false,
          }),
        )
      yield* create('repeating', false)
      yield* Effect.forEach(
        Array.from({ length: 101 }, (_, index) => `spent-${index}`),
        name => create(name, true),
        { discard: true },
      )

      const listed = yield* as(kernel.invoke(triggersList, {}))
      assert.lengthOf(listed, 101)
      assert.isTrue(
        listed.some(trigger => trigger.id === 'repeating'),
        'the oldest one still repeats',
      )
      assert.lengthOf(yield* as(kernel.invoke(triggersList, { spentLimit: 1_000 })), 102)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('finds them by index, never by reading or sorting every wake that fired', () =>
    inMemory(
      Effect.gen(function* () {
        yield* migrate({ plugin: 'triggers', migrations })
        const store = yield* makeStore
        const sql = yield* SqlClient.SqlClient
        const statements: Array<string> = []
        const recording = Tracer.make({
          span: options => {
            const span = new Tracer.NativeSpan(options)
            const attribute = span.attribute.bind(span)
            span.attribute = (key, value) => {
              if (key === 'db.query.text' && typeof value === 'string') statements.push(value)
              attribute(key, value)
            }
            return span
          },
        })
        yield* store.listed({ spentLimit: 2 }).pipe(Effect.provideService(Tracer.Tracer, recording))
        yield* store.listed({ threadId: 'thread-1', spentLimit: 2 }).pipe(Effect.provideService(Tracer.Tracer, recording))
        const planOf = (statement: string | undefined, values: ReadonlyArray<unknown>) =>
          Effect.map(sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement ?? ''}`, values), steps => steps.map(step => step.detail))
        const reads = (details: ReadonlyArray<string>) => details.filter(detail => / triggers /.test(`${detail} `))

        const all = yield* planOf(statements[0], [2])
        assert.deepStrictEqual(reads(all), [
          'SEARCH triggers USING INTEGER PRIMARY KEY (rowid=?)',
          'SEARCH triggers USING COVERING INDEX triggers_enabled (enabled=?)',
          'SCAN triggers USING COVERING INDEX triggers_off_repeating',
          'SEARCH triggers USING INDEX triggers_enabled (enabled=?)',
        ])
        // Only the rows of the answer are sorted: the newest that are off come out of the index in order, up to the limit.
        assert.lengthOf(
          all.filter(detail => detail.includes('TEMP B-TREE')),
          1,
          all.join('\n'),
        )

        assert.deepStrictEqual(reads(yield* planOf(statements[1], ['thread-1', 'thread-1', 'thread-1', 2])), [
          'SEARCH triggers USING INTEGER PRIMARY KEY (rowid=?)',
          'SEARCH triggers USING INDEX triggers_wake_thread (wake_thread=?)',
          'SEARCH triggers USING INDEX triggers_wake_thread (wake_thread=?)',
          'SEARCH triggers USING INDEX triggers_wake_thread (wake_thread=?)',
        ])
      }),
    ),
  )
})
