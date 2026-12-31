import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { callersBesides } from '@notrecode/kernel-test/invocation'
import { Effect } from 'effect'
import { inboxAct, inboxList } from '@notrecode/inbox/contracts'
import { envelopesCreate, envelopesRevoke, reviewsAccept, reviewsComment, reviewsGet, reviewsList, reviewsReject, reviewsRequestChanges } from '../src/index.ts'
import { scratch, session, startThread, untilState } from './harness.ts'

/** What a call answered, in the words of its refusal. */
const answered = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
  call.pipe(
    Effect.as('allowed'),
    Effect.catch(error => Effect.succeed('reason' in error ? String(error.reason) : String(error._tag))),
  )

describe('a review decision and an approval in advance are a person’s', () => {
  it.live(
    'every other caller is refused and told to ask; the click of a person on the inbox card decides',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            reviews: { mode: 'human' },
            turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'a.txt', content: 'one\n' } }] }, { text: ['wrote a.txt'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('write a.txt')
            const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
            yield* untilState(held.runId, 'waiting')
            const [summary] = yield* kernel.invoke(reviewsList, { threadId })
            const reviewId = summary?.id ?? ''
            const envelope = yield* kernel.invoke(envelopesCreate, { threadId, scope: { operations: ['fs.write'] } })

            for (const participant of callersBesides('local')) {
              const calls = {
                accept: answered(kernel.invoke(reviewsAccept, { reviewIds: [reviewId] })),
                reject: answered(kernel.invoke(reviewsReject, { reviewId })),
                requestChanges: answered(kernel.invoke(reviewsRequestChanges, { reviewId, text: 'again' })),
                comment: answered(kernel.invoke(reviewsComment, { reviewId, file: 'a.txt', line: 1, body: 'why?' })),
                create: answered(kernel.invoke(envelopesCreate, { threadId, scope: { operations: ['fs.*'] } })),
                revoke: answered(kernel.invoke(envelopesRevoke, { envelopeId: envelope.id })),
              }
              for (const [name, call] of Object.entries(calls)) {
                const refused = yield* call.pipe(withInvocation({ participant, scope: { thread: threadId }, correlationId: 'not-a-person' }))
                assert.match(refused, /ask the (user|person)/iu, `${participant.id} ${name}`)
              }
            }
            assert.strictEqual((yield* kernel.invoke(reviewsGet, { reviewId })).status, 'pending', 'a refused call changed nothing')
            yield* kernel.invoke(reviewsComment, { reviewId, file: 'a.txt', line: 1, body: 'fine' })
            yield* kernel.invoke(envelopesRevoke, { envelopeId: envelope.id })

            const rows = yield* kernel.invoke(inboxList, { status: 'all' })
            const card = rows.items.find(row => row.notification?.kind === 'reviews.requested')
            if (card?.notification === undefined || card.notification === null) return assert.fail('the review has its card')
            yield* kernel.invoke(inboxAct, { id: card.id, eventId: card.notification.eventId, action: 'accept' })
            const decided = yield* kernel.invoke(reviewsGet, { reviewId })
            assert.deepStrictEqual([decided.status, decided.decidedBy], ['accepted', 'local'])
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, agent loop, inbox) and runs a turn to its review.
    20_000,
  )
})
