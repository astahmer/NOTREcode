import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsGet, runsTimeline, runsWatch } from '@notrecode/runs'
import { Effect, Fiber, type Scope, Stream } from 'effect'
import { reviewsAccept, reviewsGet, reviewsList } from '../src/index.ts'
import { lastUserText, scratch, session, startThread, untilState } from './harness.ts'

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>, timeout?: number) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), timeout)

/** A parked turn, a reviewer agent and its own run do not fit the default 10s budget. */
const slow = 40_000

const reviewer = { agents: [{ id: 'reviewer', model: 'scripted/default', tools: ['reviews.submit', 'fs.read'], systemPrompt: 'Review.' }] }

const reviewIdOf = (request: ModelRequest) => /reviewId "([^"]+)"/.exec(lastUserText(request))?.[1] ?? 'missing'

const isReviewerPrompt = (request: ModelRequest) => lastUserText(request).startsWith('Review the work agent')

/**
 * Every run in these sessions but the reviewed one is a reviewer's, so its completion means the reviewer's
 * `reviews.submit` call returned. Subscribed before the turn starts: the journal replay a late watch does races the
 * writes of a live run.
 */
const reviewerRunsCompleted = (count: number) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, {}).pipe(
      Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
      Stream.take(count),
      Stream.runCollect,
      Effect.map(events => [...events]),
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

/** The review a run opened for `round`: `reviewing` in the agent modes, so a `pending` filter would miss it. */
const reviewOfRun = (runId: string, round: number) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const [summary] = (yield* kernel.invoke(reviewsList, { runId })).filter(review => review.round === round)
    if (summary === undefined) return yield* Effect.die(`no review for round ${round} of run ${runId}`)
    return yield* kernel.invoke(reviewsGet, { reviewId: summary.id })
  })

describe('agent-then-human reviews', () => {
  live(
    "a reviewer's accept waits for a person, and their accept resumes the parked turn",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            reviews: { mode: 'agent-then-human' },
            agentLoop: reviewer,
            turns: [
              { toolCalls: [{ name: 'fs_write', params: { path: 'c.txt', content: 'alpha beta\n' } }] },
              { text: ['wrote c.txt'] },
              request => ({
                toolCalls: [{ name: 'reviews_submit', params: { reviewId: reviewIdOf(request), decision: 'accept', summary: 'fine' } }],
              }),
              { text: ['submitted'] },
              { text: ['thanks for the review'] },
              { text: ['nothing to add'] },
            ],
          },
          Effect.scoped(
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const reviewerDone = yield* reviewerRunsCompleted(1)
              const threadId = yield* startThread('write c.txt')
              const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
              assert.strictEqual(held.state, 'waiting', 'the gated turn is held before the reviewer sees it')
              yield* untilState(held.runId, 'waiting')
              assert.strictEqual((yield* reviewOfRun(held.runId, 1)).status, 'reviewing', 'a reviewer, not a person, reads it first')

              yield* Fiber.join(reviewerDone)
              const waited = yield* reviewOfRun(held.runId, 1)
              assert.strictEqual(waited.mode, 'agent-then-human')
              assert.strictEqual(waited.agentVerdict?.decision, 'accept')
              assert.strictEqual(waited.agentVerdict?.by, 'agent:reviewer')
              assert.strictEqual(waited.status, 'pending', "the reviewer's accept is recorded, not decided: a person has the last word in this mode")
              assert.isNull(waited.decidedBy, 'nothing decided the review yet')
              assert.strictEqual((yield* kernel.invoke(runsGet, { runId: held.runId })).state, 'waiting', 'the verdict alone does not release the turn')

              const accepted = (yield* kernel.invoke(reviewsAccept, { reviewIds: [waited.id] })).outcomes[0]
              assert.strictEqual(accepted?._tag, 'Accepted')
              if (accepted?._tag !== 'Accepted') return yield* Effect.die('expected the review to be accepted')
              assert.strictEqual(accepted.review.status, 'accepted')
              assert.strictEqual(accepted.review.decidedBy, 'local')
              assert.strictEqual(accepted.review.agentVerdict?.decision, 'accept', "the reviewer's verdict stays on the record")

              yield* untilStateAfter(held.runId, 'waiting', 'running')
              const timeline = yield* kernel.invoke(runsTimeline, { runId: held.runId })
              assert.include(
                timeline.entries.map(entry => entry.name),
                'step:2:review:2:decision',
                'the resumed turn reads the stored decision instead of waiting again',
              )
              // The notice the reviewer's own thread posts is input the turn answers, and that stop changes nothing:
              // the accepted round settles the run instead of opening an empty round 2.
              yield* untilState(held.runId, 'completed')
              assert.deepStrictEqual(
                (yield* kernel.invoke(reviewsList, { runId: held.runId })).map(review => [review.round, review.status]),
                [[1, 'accepted']],
              )
            }),
          ),
        )
      }),
    slow,
  )

  live(
    "a reviewer's request for changes goes straight back to the turn",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const resumed: Array<ModelRequest> = []
        // Whichever run calls next, the request says who is asking: the reviewer is never handed the work again.
        const answer = (request: ModelRequest): ScriptedTurn => {
          if (isReviewerPrompt(request)) return { text: ['submitted'] }
          resumed.push(request)
          return { text: ['v2'] }
        }
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            reviews: { mode: 'agent-then-human' },
            agentLoop: reviewer,
            turns: [
              { toolCalls: [{ name: 'fs_write', params: { path: 'd.txt', content: 'one\n' } }] },
              { text: ['v1'] },
              request => ({
                toolCalls: [
                  {
                    name: 'reviews_submit',
                    params: { reviewId: reviewIdOf(request), decision: 'request-changes', summary: 'add a header' },
                  },
                ],
              }),
              answer,
              answer,
              answer,
              answer,
            ],
          },
          Effect.scoped(
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const reviewerDone = yield* reviewerRunsCompleted(2)
              const threadId = yield* startThread('write d.txt')
              const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
              assert.strictEqual(held.state, 'waiting')
              yield* untilState(held.runId, 'waiting')

              // The reviewer's own run, then round 2's reviewer, which only starts once the turn resumed and stopped.
              yield* Fiber.join(reviewerDone)
              const first = yield* reviewOfRun(held.runId, 1)
              assert.strictEqual(first.status, 'changes-requested', "the reviewer's request decides the first round")
              assert.strictEqual(first.decidedBy, 'agent:reviewer')
              assert.strictEqual(first.note, 'add a header')

              assert.deepStrictEqual(
                (yield* kernel.invoke(reviewsList, { runId: held.runId })).map(review => [review.round, review.status]),
                [
                  [2, 'reviewing'],
                  [1, 'changes-requested'],
                ],
                'the turn resumed and stopped again, which opens round 2',
              )
              assert.strictEqual(yield* dirs.read('d.txt'), 'one\n', 'the turn resumes on the same workspace')
              assert.isAtLeast(resumed.length, 1)
              assert.include(lastUserText(resumed[0] ?? { model: '', messages: [] }), 'add a header', 'the request reached the agent as its next prompt')
            }),
          ),
        )
      }),
    slow,
  )
})
