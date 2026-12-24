import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsList, runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Layer, Ref } from 'effect'
import { SqlClient } from 'effect/sql'
import { TurnRuns } from '../src/open-failures.ts'

const platform = Layer.merge(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' }))

/** A settled turn as the journal keeps it. */
const turn = (row: {
  readonly id: string
  readonly thread: string
  readonly state: 'failed' | 'completed'
  readonly created: number
  readonly updated: number
}) => ({
  run_id: row.id,
  kind: 'agent.turn',
  thread_id: row.thread,
  input: '{}',
  snapshot: JSON.stringify({ value: row.state, context: { runId: row.id, pendingApproval: null, approvalRequests: 0, reason: null } }),
  state: row.state,
  pin_identity: 'pin',
  pin_plugins: '[]',
  created_at: row.created,
  updated_at: row.updated,
  last_activity_at: row.updated,
})

describe('the newest turns of the threads that ever failed', () => {
  // 2026-12-24: 144 of a coordinator's 442 children had failed once, and each report read ten turns of every one of them.
  it.effect('are searched for only where the last failure may still be the newest turn', () =>
    Effect.gen(function* () {
      const searched = yield* Ref.make<ReadonlyArray<string>>([])
      const recorder = definePlugin({
        id: 'fixture-turn-reads',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsList).prepare({
            name: 'record-turn-reads',
            map: input => Effect.as((input.perThread ?? 0) > 1 ? Ref.update(searched, all => [...all, ...(input.threadIds ?? [])]) : Effect.void, input),
          }),
        ]),
      })
      const kernel = yield* makeKernel([runsPlugin(), recorder])
      const sql = yield* SqlClient.SqlClient
      yield* sql`INSERT INTO runs ${sql.insert([
        turn({ id: 'retried-1', thread: 'retried', state: 'failed', created: 1, updated: 1 }),
        turn({ id: 'retried-2', thread: 'retried', state: 'completed', created: 2, updated: 2 }),
        turn({ id: 'open-1', thread: 'open', state: 'completed', created: 1, updated: 1 }),
        turn({ id: 'open-2', thread: 'open', state: 'failed', created: 2, updated: 2 }),
        // Its first turn was written again after the second one failed.
        turn({ id: 'rewritten-1', thread: 'rewritten', state: 'completed', created: 1, updated: 9 }),
        turn({ id: 'rewritten-2', thread: 'rewritten', state: 'failed', created: 2, updated: 2 }),
        turn({ id: 'fine-1', thread: 'fine', state: 'completed', created: 1, updated: 1 }),
        turn({ id: 'asked-1', thread: 'asked', state: 'completed', created: 1, updated: 1 }),
      ])}`

      const latest = yield* TurnRuns.latestOfFailed({
        threads: ['retried', 'open', 'rewritten', 'fine', 'asked'],
        turnKinds: new Set(['agent.turn', 'agent.external.claude-code']),
        always: ['asked'],
      }).pipe(Effect.provideService(Kernel, kernel))

      assert.deepStrictEqual([...latest].map(([thread, run]) => [thread, run?.runId]).toSorted(), [
        ['asked', 'asked-1'],
        ['open', 'open-2'],
        ['rewritten', 'rewritten-2'],
      ])
      assert.deepStrictEqual((yield* Ref.get(searched)).toSorted(), ['asked', 'open', 'rewritten'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
