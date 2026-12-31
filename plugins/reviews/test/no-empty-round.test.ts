import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet } from '@notrecode/runs'
import { messagesSend } from '@notrecode/threads/contracts'
import { Effect, Option, type Scope } from 'effect'
import { reviewsAccept, reviewsList } from '../src/index.ts'
import { scratch, session, startThread, untilState } from './harness.ts'

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)))

describe('a decided review does not open an empty round', () => {
  live('accepting a review and processing a pending message that changes nothing opens no r2', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'human' },
          turns: [
            { toolCalls: [{ name: 'fs_write', params: { path: 'n.txt', content: 'one\n' } }] },
            { text: ['v1'] },
            { text: ['Accepted, ending'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write n.txt')
          const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
          yield* untilState(held.runId, 'waiting')
          const [review] = yield* kernel.invoke(reviewsList, { runId: held.runId, status: 'pending' })
          if (review === undefined) return yield* Effect.die('expected a pending review')
          // A message posted while the run waits is answered on wake, and that following stop changes nothing.
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'ping' }] })
          yield* kernel.invoke(reviewsAccept, { reviewIds: [review.id] })
          const completed = yield* untilState(held.runId, 'completed').pipe(Effect.timeoutOption('5 seconds'))
          assert.isTrue(Option.isSome(completed), 'the accepted run completes instead of parking in a new round')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: held.runId })).state, 'completed')
          const reviews = yield* kernel.invoke(reviewsList, { runId: held.runId })
          assert.deepStrictEqual(
            reviews.map(entry => [entry.round, entry.status]),
            [[1, 'accepted']],
            'no second round opens when the following stop changes nothing',
          )
        }),
      )
    }),
  )
})
