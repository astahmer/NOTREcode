import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { delegationPlugin } from '../src/index.ts'

/**
 * `delegation.lineage` (M38) and every child's run step find a delegation by its run (`WHERE run_id IN …`): presence
 * asks it for each run a follower sees, so a server with many delegations must not scan the table to answer (M43).
 */

describe('delegations by run (M43)', () => {
  it.effect('a delegation is found by its run through an index, not a scan of every delegation', () =>
    Effect.gen(function* () {
      yield* makeKernel([delegationPlugin()])
      const sql = yield* SqlClient.SqlClient
      const plan = yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN SELECT * FROM delegations WHERE run_id IN (${'r1'}, ${'r2'})`
      assert.isTrue(
        plan.some(step => step.detail.includes('USING INDEX delegations_run')),
        plan.map(step => step.detail).join('; '),
      )
    }).pipe(Effect.scoped, Effect.provide(temporaryDatabase('delegation.db'))),
  )
})
