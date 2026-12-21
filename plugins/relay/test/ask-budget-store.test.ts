import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Duration, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { relayCryptoLayer } from '../src/channel.ts'
import { makeDeviceStore, migrations } from '../src/store.ts'

const database = SqlitePlatform.node({ filename: ':memory:' })
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))

/**
 * M68 (D163): a thread's requests nobody let in are kept while its link is open, as what that opening spent. Only the
 * current opening's: a manager opening the link again starts a new budget, so the earlier opening's rows are swept after
 * their hour like any other, never kept for as long as the link stays open.
 */
describe('a thread link’s request budget, in the store', () => {
  it.effect('keeps the current opening’s refused requests past their hour, and sweeps an earlier opening’s', () =>
    Effect.gen(function* () {
      yield* migrate({ plugin: 'relay', migrations })
      const sql = yield* SqlClient.SqlClient
      const store = makeDeviceStore(sql)
      const asked = (did: string) =>
        Effect.gen(function* () {
          const parked = yield* store.createAsk({ thread: 'thread-1', role: 'viewer', did, name: did, code: `${did} words`, ttlMs: 60_000 })
          if (parked._tag !== 'Parked') throw new Error(`the request was not parked: ${parked._tag}`)
          yield* store.endAsk(parked.ask.id, 'gone')

          return parked.ask.id
        })
      const kept = Effect.map(Effect.flatMap(sql`SELECT id FROM relay_asks`, decodeIds), rows => rows.map(row => row.id))

      yield* TestClock.adjust(Duration.minutes(1))
      yield* store.setAskThread({ thread: 'thread-1', by: 'root', open: true })
      const earlier = yield* asked('did:key:one')
      yield* TestClock.adjust(Duration.minutes(1))
      // Opened again: the request above belongs to the opening before.
      yield* store.setAskThread({ thread: 'thread-1', by: 'root', open: true })
      yield* TestClock.adjust(Duration.minutes(1))
      const current = yield* asked('did:key:two')

      yield* TestClock.adjust(Duration.hours(2))
      yield* asked('did:key:three')
      const rows = yield* kept
      assert.include(rows, current, 'this opening’s refused request still counts')
      assert.notInclude(rows, earlier, 'the earlier opening’s request is swept after its hour')
    }).pipe(Effect.provide(database), Effect.provide(relayCryptoLayer)),
  )
})
