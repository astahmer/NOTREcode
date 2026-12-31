import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsGet, runsTimeline, runsWatch } from '@notrecode/runs'
import { messagesList } from '@notrecode/threads/contracts'
import { Effect, Fiber, Option, type Scope, Stream } from 'effect'
import { reviewsAccept, reviewsGet, reviewsList } from '../src/index.ts'
import { lastUserText, scratch, session, startThread, untilState } from './harness.ts'

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>, timeout?: number) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), timeout)

/** Two runtime boots on one home plus two bounded waits: the default 10s budget does not fit, and the waits say why. */
const slow = 40_000

const reviewIdOf = (request: ModelRequest) => /reviewId "([^"]+)"/.exec(lastUserText(request))?.[1] ?? 'missing'

/**
 * The reviewer's own run completing means its `reviews.submit` call returned: every run in this session but the
 * reviewed one is a reviewer's. Subscribed before the turn starts, so no replay races a live run's writes.
 */
const reviewerRunCompleted = () =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, {}).pipe(
      Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkScoped,
    ),
  )

/** The first lifecycle state of the run that is `want` and comes after it reached `after`; the journal replays first. */
const untilStateAfter = (runId: string, after: 'waiting' | 'running', want: 'waiting' | 'running') =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, { runId }).pipe(
      Stream.map(entry => entry.event),
      Stream.filter(event => event._tag === 'Lifecycle'),
      Stream.map(event => (event._tag === 'Lifecycle' ? event.state : undefined)),
      Stream.dropWhile(state => state !== after),
      Stream.drop(1),
      Stream.filter(state => state === want),
      Stream.runHead,
    ),
  )

describe('a review an agent read, held across a restart', () => {
  const restart = () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const common = {
        home: dirs.home,
        workspace: dirs.workspace,
        reviews: { mode: 'agent-then-human' as const },
        agentLoop: { agents: [{ id: 'reviewer', model: 'scripted/default', tools: ['reviews.submit'], systemPrompt: 'Review.' }] },
      }
      const held = yield* session(
        {
          ...common,
          turns: [
            { toolCalls: [{ name: 'fs_write', params: { path: 'e.txt', content: 'alpha beta\n' } }] },
            { text: ['wrote e.txt'] },
            request => ({
              toolCalls: [{ name: 'reviews_submit', params: { reviewId: reviewIdOf(request), decision: 'accept', summary: 'fine' } }],
            }),
            { text: ['submitted'] },
          ],
        },
        Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const reviewerDone = yield* reviewerRunCompleted()
            const threadId = yield* startThread('write e.txt')
            const run = yield* kernel.invoke(agentRun, { threadId, wait: true }).pipe(Effect.timeoutOption('10 seconds'))
            assert.isTrue(Option.isSome(run), 'the gated turn parks in a journaled wait instead of holding the process')
            const runId = Option.getOrThrow(run).runId
            yield* untilState(runId, 'waiting')
            yield* Fiber.join(reviewerDone)
            const [summary] = yield* kernel.invoke(reviewsList, { runId })
            if (summary === undefined) return yield* Effect.die('no review for the held run')
            const review = yield* kernel.invoke(reviewsGet, { reviewId: summary.id })

            assert.strictEqual(review.status, 'pending', "the reviewer's accept waits for a person")
            assert.strictEqual(review.agentVerdict?.decision, 'accept')
            assert.isNull(review.decidedBy)
            return { threadId, runId, reviewId: review.id }
          }),
        ),
      )

      // The process died with the reviewer's accept recorded and no person to decide it: the script has only the
      // closing answer left, so a replay that called the model again would fail instead of resuming.
      yield* session(
        { ...common, turns: [{ text: ['after your review'] }] },
        Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* Kernel
            assert.strictEqual((yield* kernel.invoke(runsGet, { runId: held.runId })).state, 'waiting', 'the restart finds the run parked')
            const before = yield* kernel.invoke(reviewsGet, { reviewId: held.reviewId })
            assert.strictEqual(before.status, 'pending', "the reviewer's accept still waits for a person, undecided")
            assert.strictEqual(before.agentVerdict?.by, 'agent:reviewer', 'the verdict survived the restart')

            const accepted = (yield* kernel.invoke(reviewsAccept, { reviewIds: [held.reviewId] })).outcomes[0]
            assert.strictEqual(accepted?._tag, 'Accepted')
            if (accepted?._tag !== 'Accepted') return yield* Effect.die('expected the review to be accepted')
            assert.strictEqual(accepted.review.status, 'accepted')
            assert.strictEqual(accepted.review.decidedBy, 'local')
            yield* untilStateAfter(held.runId, 'waiting', 'running')

            const timeline = yield* kernel.invoke(runsTimeline, { runId: held.runId })
            assert.include(
              timeline.entries.map(entry => entry.name),
              'step:2:review:2:decision',
              'the resumed turn reads the stored decision',
            )
            const model = timeline.entries.filter(entry => entry.kind === 'activity' && entry.name === 'step:2:model')
            assert.deepStrictEqual(
              model.map(entry => entry.attempts),
              [1],
              'the model call the review held is replayed from the journal, never made again',
            )
            const texts = (yield* kernel.invoke(messagesList, { thread: held.threadId, limit: 500 })).messages.flatMap(message =>
              message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])),
            )
            assert.deepStrictEqual(
              texts.filter(text => text === 'wrote e.txt'),
              ['wrote e.txt'],
              'the work the review held on lands once',
            )
            assert.strictEqual(yield* dirs.read('e.txt'), 'alpha beta\n')
          }),
        ),
      )
    })

  live('a reviewer-accepted review still waits for a person after a restart, and their accept resumes the turn', restart, slow)
})
