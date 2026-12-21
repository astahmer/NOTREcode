import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '../../storage-sqlite/src/index.ts'
import type { Trigger } from '../src/contracts.ts'
import { makeStore, migrations } from '../src/store.ts'

/**
 * The list a screen and `notre triggers list` draw: newest first, and two triggers created in the same millisecond ordered
 * by insertion, not by their random id (rule 20). A tie-break by id made the same test pass on one host and fail on
 * another, because the ids are minted, not ordered.
 */

const trigger = (id: string, name: string, createdAt: number): Trigger => ({
  id,
  name,
  source: { type: 'timer', config: { every: '30m' } },
  where: [],
  action: { _tag: 'Wake', threadId: 'thread-1' },
  dedupKey: null,
  rateLimit: { max: 60, perSeconds: 60 },
  onMissed: 'latest',
  once: false,
  enabled: true,
  origin: 'api',
  file: null,
  createdBy: 'test',
  createdAt,
  updatedAt: createdAt,
  summary: 'timer · every 30 minutes',
  fires: 0,
  lastFiredAt: null,
})

describe('the trigger list order', () => {
  it.effect('puts two triggers created in the same millisecond newest first, by insertion', () =>
    Effect.gen(function* () {
      const sqlite = yield* Layer.build(SqlitePlatform.node({ filename: ':memory:' }))
      yield* Effect.gen(function* () {
        yield* migrate({ plugin: 'triggers', migrations })
        const store = yield* makeStore
        // The ids sort the wrong way on purpose: a tie-break by id would put `zzz` first, insertion puts it last.
        yield* store.put(trigger('zzz-first', 'digest', 1_000))
        yield* store.put(trigger('aaa-second', 'tick', 1_000))

        const listed = yield* store.list({})
        assert.deepStrictEqual(
          listed.map(stored => stored.trigger.name),
          ['tick', 'digest'],
          'the trigger inserted last is the newest, whatever its id sorts like',
        )
        // A later millisecond still wins: the list is newest first, not last written first.
        yield* store.put(trigger('mmm-third', 'hourly', 2_000))
        assert.deepStrictEqual(
          (yield* store.list({})).map(stored => stored.trigger.name),
          ['hourly', 'tick', 'digest'],
        )
      }).pipe(Effect.provide(sqlite))
    }),
  )
})

/**
 * Owner, 2026-12-21: two goal triggers were stored as `goal: … ` (the objective clipped on a space), and every
 * `triggers.list` failed on the name's trimmed check, which broke the Triggers page. The names already stored are trimmed.
 */
describe('a trigger name stored with surrounding whitespace', () => {
  it.effect('is trimmed by the migration, so the list reads it', () =>
    Effect.gen(function* () {
      const sqlite = yield* Layer.build(SqlitePlatform.node({ filename: ':memory:' }))
      yield* Effect.gen(function* () {
        yield* migrate({ plugin: 'triggers', migrations: migrations.filter(migration => migration.id !== '005-trigger-names-trimmed') })
        const store = yield* makeStore
        yield* store.put(trigger('goal-1', 'goal: Finish the web sync engine ', 1_000))
        yield* migrate({ plugin: 'triggers', migrations })
        assert.deepStrictEqual(
          (yield* store.list({})).map(stored => stored.trigger.name),
          ['goal: Finish the web sync engine'],
        )
      }).pipe(Effect.provide(sqlite))
    }),
  )
})
