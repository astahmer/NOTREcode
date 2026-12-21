import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Deferred, Effect, Fiber, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { activity, RunScope, runKind } from '../src/authoring.ts'
import { recoverRuns, runsGet, runsHandover, runsPlugin, runsStart } from '../src/index.ts'
import { platform, scratch } from './fixtures.ts'

const hungKind = 'fixture.hung-tool'

/**
 * An external CLI turn hung on one tool call: each drive reports the call it re-reads from the CLI's lines, then waits
 * in the turn's one activity for a result that never comes (2026-12-19, run 6f515acc hung 24h on a Bash call).
 */
const hungPlugin = (reached: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-hung-tool',
    version: '1.0.0',
    setup: Effect.succeed(
      runKind({
        kind: hungKind,
        description: 'Reports one tool call and never gets its result.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        startOperation: null,
        run: () =>
          Effect.gen(function* () {
            const scope = yield* RunScope
            yield* scope.progress({ key: 'call-1', label: 'Bash', phase: 'started' })
            yield* activity('external', Effect.andThen(Deferred.succeed(reached, undefined), Effect.never), { output: Schema.Struct({}) })

            return {}
          }),
      }),
    ),
  })

/** One server lifetime on `db`: its own kernel and connection on the shared journal, as after a deploy. */
const lifetime = (db: string) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>()
    const context = yield* Layer.build(SqlitePlatform.node({ filename: db }))
    const kernel = yield* makeKernel([runsPlugin({ maxRedrives: 1 }), hungPlugin(reached)]).pipe(Effect.provideContext(context))

    return { kernel, reached: Deferred.await(reached), sql: Effect.provideContext(Effect.service(SqlClient.SqlClient), context) }
  })

/** A deploy: the server hands its runs over while the turn waits on its hung call, then its process goes away. */
const deploy = (kernel: KernelShape, drive: Effect.Effect<unknown, unknown>, reached: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.result(drive))
    yield* reached
    yield* kernel.invoke(runsHandover, {})
    yield* Fiber.interrupt(fiber)
  })

const recover = (kernel: KernelShape) => recoverRuns().pipe(Effect.provideService(Kernel, kernel))

describe('a run hung across deploys', () => {
  it.live('records its hung call once, counts each drive as an attempt, and stops at the redrive cap', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const first = yield* lifetime(db)
      yield* deploy(first.kernel, first.kernel.invoke(runsStart, { kind: hungKind, input: {}, runId: 'run-1' }), first.reached)
      for (const _ of [1, 2]) {
        const next = yield* lifetime(db)
        yield* deploy(next.kernel, recover(next.kernel), next.reached)
      }
      const last = yield* lifetime(db)
      const report = yield* Effect.raceFirst(recover(last.kernel), Effect.as(last.reached, 'driven again' as const))
      assert.notStrictEqual(report, 'driven again', 'a handover that got nowhere spends a redrive, so the cap trips')
      const run = yield* last.kernel.invoke(runsGet, { runId: 'run-1' })
      assert.strictEqual(run.state, 'failed')
      assert.include(run.reason ?? '', 'maxRedrives')

      const sql = yield* last.sql
      const bodies = (yield* sql<{ readonly body: string }>`SELECT body FROM run_events WHERE run_id = 'run-1' ORDER BY seq`).map(row => row.body)
      const progress = bodies.filter(body => body.includes('"_tag":"Progress"'))
      assert.strictEqual(progress.length, 1, 'the call each drive reports again is recorded once')
      const attempts = bodies.filter(body => body.includes('"_tag":"Activity"') && body.includes('"started"')).map(body => JSON.parse(body).attempt)
      assert.deepStrictEqual(attempts, [1, 2, 3], 'each drive of the hung activity is its next attempt')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
