import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runKind, runsList, runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { threadsPlacementFacts } from '@notrecode/threads/facts'
import { Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { delegationThreadSubagents } from '../src/contracts.ts'
import { delegationPlugin } from '../src/plugin.ts'

/**
 * A coordinator's list is asked for again each time one child moves. It read the run of every child it ever had, 281,477
 * runs in the first half hour of one server (2026-12-25), though a run that completed or was cancelled never goes on.
 */

const parent = 'coordinator'

const withKernel = <A, E>(use: (kernel: KernelShape, asked: Array<string>, working: Set<string>) => Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const asked: Array<string> = []
    const working = new Set<string>()
    const fixture = definePlugin({
      id: 'fixture-runs',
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
        contribute(runsList).around({
          name: 'count-ids',
          band: 'outermost',
          wrap: next => input =>
            Effect.andThen(
              Effect.sync(() => asked.push(...(input.runIds ?? []))),
              next(input),
            ),
        }),
        // The agent loop says which threads work; here the test does.
        contribute(threadsPlacementFacts).finalize({
          name: 'working-threads',
          band: 'resilience',
          map: read =>
            Effect.succeed({
              facts: read.facts.map(facts => (working.has(facts.thread) ? { ...facts, state: 'working' as const, startedAt: 1_000, endedAt: null } : facts)),
            }),
        }),
      ]),
    })
    const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), fixture, delegationPlugin({ stalledMinutes: 0, limitResume: { enabled: false } })])

    return yield* use(kernel, asked, working)
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)))

const insertRun = (input: { readonly runId: string; readonly thread: string; readonly state: string; readonly at: number }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const context = { runId: input.runId, pendingApproval: null, approvalRequests: 0, reason: input.state === 'failed' ? 'it broke' : null }
    yield* sql`INSERT INTO runs ${sql.insert({
      run_id: input.runId,
      kind: 'agent.turn',
      thread_id: input.thread,
      input: '{}',
      snapshot: JSON.stringify({ value: input.state, context }),
      state: input.state,
      pin_identity: 'pin',
      pin_plugins: '[]',
      created_at: input.at,
      updated_at: input.at,
      last_activity_at: input.at,
    })}`
  })

/** `count` children of the coordinator, each with a thread and one ended run. */
const children = (input: { readonly kernel: KernelShape; readonly state: string; readonly count: number }) =>
  Effect.forEach(
    Array.from({ length: input.count }, (_, index) => index),
    index =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const thread = yield* input.kernel.invoke(threadsCreate, { title: `${input.state} ${index}` })
        const runId = `${input.state}-${index}`
        yield* insertRun({ runId, thread: thread.id, state: input.state, at: 10 + index })
        const row = { child_thread: thread.id, parent_thread: parent, run_id: runId, agent: 'worker', title: runId, task: 'a task' }
        yield* sql`INSERT INTO delegations ${sql.insert({ ...row, depth: 1, created_at: 1, reported_at: 1 })}`

        return { runId, thread: thread.id }
      }),
  )

describe('the runs a subagent list reads', () => {
  it.effect('reads the runs that ended for good once, and shows at once what goes on again', () =>
    withKernel((kernel, asked, working) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const completed = yield* children({ kernel, state: 'completed', count: 40 })
        const cancelled = yield* children({ kernel, state: 'cancelled', count: 5 })
        const failed = yield* children({ kernel, state: 'failed', count: 3 })
        const look = Effect.gen(function* () {
          asked.length = 0
          const answer = yield* kernel.invoke(delegationThreadSubagents, { threadId: parent })

          return { answer, read: asked.toSorted() }
        })
        const first = yield* look
        assert.lengthOf(first.read, 25, 'the runs of the live children and the newest settled page only')
        const second = yield* look
        assert.deepStrictEqual(second.answer, first.answer, 'the same list')
        assert.deepStrictEqual(
          second.read,
          failed.map(child => child.runId),
        )

        // One that completed long ago, too old to be listed, and one that was cancelled each get a new turn.
        const [oldest] = completed
        const [stopped] = cancelled
        assert.isDefined(oldest)
        assert.isDefined(stopped)
        assert.notInclude(
          first.answer.rows.map(row => row.id),
          oldest.runId,
        )
        working.add(oldest.thread).add(stopped.thread)
        // Their turns go again, and a retry takes the same failed run back to running.
        const going = [oldest.runId, stopped.runId, 'failed-0']
        const snapshotOf = (runId: string) => JSON.stringify({ value: 'running', context: { runId, pendingApproval: null, approvalRequests: 0, reason: null } })
        yield* Effect.forEach(going, runId => sql`UPDATE runs SET state = 'running', snapshot = ${snapshotOf(runId)} WHERE run_id = ${runId}`)
        const later = yield* look
        assert.sameMembers(
          later.answer.rows.filter(row => row.state === 'running').map(row => row.id),
          [oldest.runId, stopped.runId, 'failed-0'],
        )

        // A child that is gone from the coordinator leaves the list, whatever is remembered of its run.
        yield* sql`DELETE FROM delegations WHERE run_id = 'completed-39'`
        const left = yield* look
        assert.notInclude(
          left.answer.rows.map(row => row.id),
          'completed-39',
        )
      }),
    ),
  )

  it.effect('forgets a coordinator nobody looked at for ten minutes', () =>
    withKernel((kernel, asked, working) =>
      Effect.gen(function* () {
        const completed = yield* children({ kernel, state: 'completed', count: 5 })
        const read = Effect.gen(function* () {
          asked.length = 0
          yield* kernel.invoke(delegationThreadSubagents, { threadId: parent })

          return asked.length
        })
        assert.strictEqual(yield* read, 5)
        assert.strictEqual(yield* read, 0)
        // Its thread moves again: the finished row kept no longer holds, and the ended run it remembers is not read again.
        const [moved] = completed
        assert.isDefined(moved)
        working.add(moved.thread)
        assert.strictEqual(yield* read, 0)
        yield* TestClock.adjust('9 minutes')
        assert.strictEqual(yield* read, 0)
        yield* TestClock.adjust('9 minutes')
        assert.strictEqual(yield* read, 0, 'each look counts from its own time')
        yield* TestClock.adjust('11 minutes')
        assert.strictEqual(yield* read, 1, 'once forgotten, the moved child’s run is read again')
      }),
    ),
  )
})
