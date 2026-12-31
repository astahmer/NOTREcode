import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsStop, runsGet } from '@notrecode/runs'
import { Effect, Option, type Scope } from 'effect'
import { reviewsGet, reviewsList } from '../src/index.ts'
import { scratch, session, startThread, untilState } from './harness.ts'

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>, timeout?: number) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), timeout)

describe('cancelling a run closes its review', () => {
  live(
    'runs.stop on a run waiting on review rejects the pending review',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            reviews: { mode: 'human' },
            turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'c.txt', content: 'one\n' } }] }, { text: ['wrote c.txt'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('write c.txt')
            const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
            yield* untilState(held.runId, 'waiting')
            const [review] = yield* kernel.invoke(reviewsList, { runId: held.runId, status: 'pending' })
            if (review === undefined) return yield* Effect.die('expected a pending review')

            yield* kernel.invoke(runsStop, { runId: held.runId, reason: 'stopped by a person' })
            const reached = yield* untilState(held.runId, 'cancelled').pipe(Effect.timeoutOption('5 seconds'))
            assert.isTrue(Option.isSome(reached), 'the run is cancelled')
            assert.strictEqual((yield* kernel.invoke(runsGet, { runId: held.runId })).state, 'cancelled')

            const closed = yield* kernel.invoke(reviewsGet, { reviewId: review.id })
            assert.strictEqual(closed.status, 'rejected', 'the pending review is closed with the cancelled run')
            assert.isNumber(closed.decidedAt)
            assert.isNotNull(closed.decidedBy)
            assert.include(closed.note ?? '', 'cancelled')
            assert.include(closed.note ?? '', 'stopped by a person')
            assert.deepStrictEqual(yield* kernel.invoke(reviewsList, { runId: held.runId, status: 'pending' }), [])
          }),
        )
      }),
    30_000,
  )
})
