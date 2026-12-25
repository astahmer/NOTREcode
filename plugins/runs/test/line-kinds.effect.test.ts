import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { runKind, runsKinds, runsList, runsPlugin } from '../src/index.ts'

/**
 * A list with one waiting run asked for every run kind, to say its place in a line nobody stood in: 19,572 of the 33,945
 * `runs.kinds` calls of one hour (2026-12-25).
 */
describe('the line for a slot, as a list of runs says it', () => {
  it.effect('asks for the run kinds only while a turn stands in line', () =>
    Effect.gen(function* () {
      let asked = 0
      const fixture = definePlugin({
        id: 'fixture-turn',
        version: '1.0.0',
        setup: Effect.succeed([
          ...runKind({
            kind: 'fixture.turn',
            description: 'A turn.',
            input: Schema.Json,
            output: Schema.Json,
            startOperation: 'agent.run',
            run: input => Effect.succeed(input),
          }),
          contribute(runsKinds).finalize({ name: 'count', band: 'outermost', map: kinds => Effect.sync(() => ((asked += 1), kinds)) }),
        ]),
      })
      const kernel = yield* makeKernelWithBus([runsPlugin({ maxRunningTurns: 1 }), fixture])
      const sql = yield* SqlClient.SqlClient
      const insert = (runId: string, state: string) => {
        const context = { runId, pendingApproval: null, approvalRequests: 0, reason: null }
        return sql`INSERT INTO runs ${sql.insert({
          run_id: runId,
          kind: 'fixture.turn',
          input: '{}',
          snapshot: JSON.stringify({ value: state, context }),
          state,
          pin_identity: 'pin',
          pin_plugins: '[]',
          created_at: 1,
          updated_at: 1,
          last_activity_at: 1,
        })}`
      }
      yield* insert('parked', 'waiting')
      yield* insert('next', 'queued')
      asked = 0
      const places = Effect.map(kernel.invoke(runsList, {}), runs => new Map(runs.map(run => [run.runId, run.place?.at])))
      assert.deepStrictEqual(
        yield* places,
        new Map([
          ['parked', undefined],
          ['next', undefined],
        ]),
      )
      assert.strictEqual(asked, 0, 'nobody stands in line')

      yield* sql`INSERT INTO run_line ${sql.insert({ run_id: 'next', goes_first: 0, created_at: 1, until: 60_000 })}`
      assert.strictEqual((yield* places).get('next'), 1, 'its place is said at once')
      assert.strictEqual(asked, 1)
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer))),
  )
})
