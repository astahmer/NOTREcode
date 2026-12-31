import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet } from '@notrecode/runs'
import { Effect, type Scope } from 'effect'
import { reviewsAccept, reviewsList } from '../src/index.ts'
import { scratch, session, startThread, untilState } from './harness.ts'

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)))

describe('batch review accept', () => {
  live('accepts several reviews in one call, one outcome per id in order', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'human' },
          turns: [
            { toolCalls: [{ name: 'fs_write', params: { path: 'one.txt', content: 'one\n' } }] },
            { text: ['wrote one.txt'] },
            { toolCalls: [{ name: 'fs_write', params: { path: 'two.txt', content: 'two\n' } }] },
            { text: ['wrote two.txt'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const firstThread = yield* startThread('write one.txt')
          const first = yield* kernel.invoke(agentRun, { threadId: firstThread, wait: true })
          yield* untilState(first.runId, 'waiting')
          const secondThread = yield* startThread('write two.txt')
          const second = yield* kernel.invoke(agentRun, { threadId: secondThread, wait: true })
          yield* untilState(second.runId, 'waiting')
          const [reviewOne] = yield* kernel.invoke(reviewsList, { threadId: firstThread, status: 'pending' })
          const [reviewTwo] = yield* kernel.invoke(reviewsList, { threadId: secondThread, status: 'pending' })
          if (reviewOne === undefined || reviewTwo === undefined) return yield* Effect.die('expected two pending reviews')

          const { outcomes } = yield* kernel.invoke(reviewsAccept, { reviewIds: [reviewOne.id, 'missing-review', reviewTwo.id] })
          assert.lengthOf(outcomes, 3, 'one outcome per id, in the order given')
          const [acceptedOne, refused, acceptedTwo] = outcomes
          assert.strictEqual(acceptedOne?._tag, 'Accepted')
          if (acceptedOne?._tag !== 'Accepted') return yield* Effect.die('expected the first review accepted')
          assert.strictEqual(acceptedOne.review.id, reviewOne.id)
          assert.strictEqual(acceptedOne.review.status, 'accepted')
          assert.strictEqual(acceptedOne.review.decidedBy, 'local')
          assert.strictEqual(refused?._tag, 'Refused')
          if (refused?._tag !== 'Refused') return yield* Effect.die('expected the missing review refused')
          assert.strictEqual(refused.reviewId, 'missing-review')
          assert.strictEqual(refused.tag, 'ReviewNotFound')
          assert.strictEqual(acceptedTwo?._tag, 'Accepted')
          if (acceptedTwo?._tag !== 'Accepted') return yield* Effect.die('expected the second review accepted')
          assert.strictEqual(acceptedTwo.review.id, reviewTwo.id)

          yield* untilState(first.runId, 'completed')
          yield* untilState(second.runId, 'completed')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: first.runId })).state, 'completed')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: second.runId })).state, 'completed')
        }),
      )
    }),
  )
})
