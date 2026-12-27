import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Layer, Option, PubSub } from 'effect'
import { SqlClient } from 'effect/sql'
import type { AccountChange } from '../src/contracts.ts'
import { makeStore, migrations } from '../src/store.ts'

/** Two changes made a migration numbered 018 (`maximums`, `mistral-lanes`): one database takes both, in either history. */

const lanes = '018-ai-accounts-mistral-lanes'
const names = migrations.map(migration => migration.id)
const before = migrations.filter(migration => migration.id !== lanes)

const onDatabase = <A, E>(use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(SqlitePlatform.node({ filename: ':memory:' }).pipe(Layer.provideMerge(NodeServices.layer)))

      return yield* Effect.flatMap(SqlClient.SqlClient, use).pipe(Effect.provide(services))
    }),
  )

const addKey = (sql: SqlClient.SqlClient) =>
  sql`INSERT INTO ai_accounts (id, kind, display_name, host, profile_owned, secret, provider, enabled, priority, labels, allow_extra_usage, created_at, spend_credit) VALUES ('mistral-key', 'api', 'Mistral', 'local', 0, 'secret:MISTRAL_KEY', 'mistral', 1, 0, '[]', 0, 1, 1)`

const read = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const store = makeStore({ sql, changed: yield* PubSub.unbounded<AccountChange>() })

    return { store, account: Effect.map(store.get('mistral-key'), found => Option.getOrThrow(found).account) }
  })

describe('both 018 migrations on one database', () => {
  it.effect('a new database takes every migration once', () =>
    onDatabase(sql =>
      Effect.gen(function* () {
        assert.strictEqual(new Set(names).size, names.length, 'no id is used twice, or the second would be taken for applied')
        assert.deepStrictEqual(yield* migrate({ plugin: 'ai-accounts', migrations }), names)
        assert.deepStrictEqual(yield* migrate({ plugin: 'ai-accounts', migrations }), [])
        yield* addKey(sql)
        assert.deepInclude(yield* (yield* read(sql)).account, { runVibe: true, cards: 'one', spendCredit: true })
      }),
    ),
  )

  it.effect('a database that already has the maximum and the reset setting takes only the lanes and keeps what it held', () =>
    onDatabase(sql =>
      Effect.gen(function* () {
        yield* migrate({ plugin: 'ai-accounts', migrations: before })
        yield* addKey(sql)
        yield* sql`UPDATE ai_accounts SET maximums = '{"weekly":40}'`
        assert.deepStrictEqual(yield* migrate({ plugin: 'ai-accounts', migrations }), [lanes])

        const { store, account } = yield* read(sql)
        const held = { maximums: { weekly: 40 }, spendCredit: true }
        assert.deepInclude(yield* account, { ...held, runVibe: true, cards: 'one' })

        const change = {
          useFullyBeforeAnnouncedReset: undefined,
          maximumWindow: undefined,
          maximumPercent: undefined,
          displayName: 'Mistral',
          allowExtraUsage: false,
          spendCredit: true,
          models: null,
          labels: [],
        }
        yield* store.update('mistral-key', { ...change, runVibe: false, cards: 'two' })
        assert.deepInclude(yield* account, { ...held, runVibe: false, cards: 'two' }, 'the lanes leave the maximum')
        yield* store.update('mistral-key', { ...change, runVibe: false, cards: 'two', maximumWindow: 'weekly', maximumPercent: 60 })
        assert.deepInclude(yield* account, { maximums: { weekly: 60 }, runVibe: false, cards: 'two' }, 'the maximum leaves the lanes')
      }),
    ),
  )
})
