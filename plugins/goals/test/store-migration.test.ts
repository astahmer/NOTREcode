import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { Effect, Option } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeStore, migrations } from '../src/store.ts'

/**
 * Goals stored before `002-goal-done-when` (the live installation's) keep decoding as prose goals: the new columns are
 * nullable, and a goal without conditions has no `doneWhen`, `node` or `verdict` key at all.
 */
describe('the done-when migration', () => {
  it.effect('a goal row written before it decodes unchanged, and a goal with conditions round-trips', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'goals', migrations: migrations.slice(0, 1) })
      yield* sql`INSERT INTO goals (id, thread_id, objective, phase, revision, rounds, max_rounds, idle_rounds, block_reports,
          reason_code, reason_message, evidence, trigger_id, budget_id, owner, created_by, created_at, updated_at,
          last_run_id, round_run_id, fingerprint, block_round)
        VALUES ('legacy', 'thread', 'Ship the web sync engine.', 'active', 3, 0, 30, 0, 0, NULL, NULL, NULL, 'goal-legacy', NULL,
          'local', 'local', 1, 2, NULL, NULL, NULL, NULL)`
      yield* migrate({ plugin: 'goals', migrations })
      const store = makeStore(sql)

      const legacy = Option.getOrThrow(yield* store.byId('legacy'))
      assert.deepStrictEqual(
        Object.keys(legacy.goal).filter(key => ['doneWhen', 'node', 'verdict'].includes(key)),
        [],
      )
      assert.deepStrictEqual([legacy.goal.phase, legacy.goal.maxRounds, legacy.judgeMemo, legacy.claimRound], ['active', 30, null, null])

      const conditioned = {
        ...legacy,
        goal: {
          ...legacy.goal,
          id: 'conditioned',
          doneWhen: [
            { _tag: 'Checks' as const, checks: ['test'] },
            { _tag: 'Judge' as const, criteria: 'The sync engine passes its review.' },
          ],
          node: 'item-1',
          verdict: { status: 'unmet' as const, residual: 'check test failed', receiptId: 'r1', flaky: [], at: 5 },
        },
        judgeMemo: { key: 'k', verdict: 'fail' as const, reason: 'not reviewed yet' },
        claimRound: 2,
      }
      yield* store.save(conditioned, { at: 5, kind: 'created', by: 'local', detail: 'x' })
      assert.deepStrictEqual(Option.getOrThrow(yield* store.byId('conditioned')), conditioned)
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )
})
