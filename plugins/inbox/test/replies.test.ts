import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { human } from '@notrecode/kernel-test/invocation'
import { runsPlugin } from '@notrecode/runs'
import type { MentionObserver } from '@notrecode/runtime-contracts/notifications'
import { type ParticipantRef, threadsGet } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Queue, Schema } from 'effect'
import { notificationsDeliver } from '../src/contracts.ts'
import { makeInboxPlugin } from '../src/index.ts'
import { alice, aliceRef, bob, bobRef, countsInbox, createThread, database, listInbox, takeUntil } from './harness.ts'

/**
 * Replies in a discussion (multiplayer M27): a writer hands the inbox the people already in the discussion with its text,
 * and each of them who may still read the thread gets a `replied` row that opens where the discussion hangs.
 */

const carolRef: ParticipantRef = { id: 'carol', kind: 'human', installation: null }

/** A reply as a fixture writes it: Alice answers in a discussion Carol started and Bob joined. */
const fixtureReply = defineOperation({
  id: 'fixture.reply',
  kind: 'mutation',
  description: 'A fixture reply in a discussion. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.String, thread: Schema.String, text: Schema.String }),
  output: Schema.Struct({ id: Schema.String, thread: Schema.String, text: Schema.String }),
})

const writer = definePlugin({
  id: 'fixture-replies',
  version: '1.0.0',
  operations: [fixtureReply],
  setup: Effect.succeed([
    contribute(fixtureReply).impl({ name: 'fixture', run: input => Effect.succeed(input) }),
    // Carol's access to the thread was revoked after she started the discussion.
    contribute(threadsGet).admit({
      name: 'revoked',
      match: { participant: { id: 'carol' } },
      guard: () => Effect.succeed(Verdict.deny('carol no longer reads it')),
    }),
  ]),
})

const observer: MentionObserver = record =>
  whenLoaded(
    contribute(fixtureReply).observe({
      name: 'fixture-replies',
      tap: event =>
        event._tag === 'Succeeded'
          ? record({
              ...event.output,
              author: aliceRef,
              onBehalfOf: null,
              title: 'alice mentioned you in a comment',
              anchor: { kind: 'toolCall', id: 'call-1' },
              discussion: [
                { participant: carolRef, title: 'alice replied to your comment' },
                { participant: bobRef, title: 'alice replied in a discussion you are in' },
                { participant: aliceRef, title: 'never: alice wrote it' },
              ],
            })
          : Effect.void,
    }),
  )

describe('reply rows', () => {
  it.live('reach each person in the discussion who still reads the thread, under the Replies category, never the replier', () =>
    Effect.gen(function* () {
      const delivered = yield* Queue.unbounded<typeof notificationsDeliver.input.Type>()
      // Inline, so the deliveries arrive in the order the inbox makes them.
      const capture = definePlugin({
        id: 'capture-delivery',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(notificationsDeliver).around({ name: 'capture', wrap: next => input => Effect.andThen(Queue.offer(delivered, input), next(input)) }),
        ]),
      })
      const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), makeInboxPlugin({ mentionObservers: [observer] }), writer, capture])
      const thread = yield* createThread(kernel)
      yield* kernel.invoke(fixtureReply, { id: 'c-2', thread: thread.id, text: 'a lock blocks the loop' }).pipe(withInvocation(alice))

      const seen: Array<string> = []
      const bobs = yield* takeUntil(
        Effect.tap(Queue.take(delivered), input => Effect.sync(() => seen.push(input.item.participant.id))),
        input => input.item.participant.id === 'bob',
      ).pipe(Effect.timeout('3 seconds'))
      assert.deepStrictEqual(seen, ['bob'], 'Carol can no longer read the thread, and Alice wrote the reply')
      assert.deepInclude(bobs.item, {
        kind: 'replied',
        needsYou: false,
        title: 'alice replied in a discussion you are in',
        anchor: { kind: 'toolCall', id: 'call-1' },
      })
      assert.strictEqual(bobs.route.category, 'reply', 'replies are a category of their own, muted apart from mentions')
      assert.deepStrictEqual(
        (yield* listInbox(kernel, {}, bob)).items.map(item => [item.kind, item.anchor, item.from]),
        [['replied', { kind: 'toolCall', id: 'call-1' }, aliceRef]],
        'the row keeps where it opens, and who replied, whose picture it shows (M37)',
      )
      // A reply is addressed to Bob like a mention: For you, never a decision in Needs action.
      const kindsIn = (view: 'for-you' | 'needs-action' | 'agents') => Effect.map(listInbox(kernel, { view }, bob), page => page.items.map(item => item.kind))
      assert.deepStrictEqual(yield* kindsIn('for-you'), ['replied'])
      assert.deepStrictEqual(yield* kindsIn('needs-action'), [])
      assert.deepStrictEqual(yield* kindsIn('agents'), [])
      assert.deepInclude(yield* countsInbox(kernel, bob), { unread: 1, needsYou: 0, forYou: 1, needsAction: 0, agents: 0 })
      assert.deepStrictEqual((yield* listInbox(kernel, {}, human('carol'))).items, [])
    }).pipe(Effect.provide(database)),
  )
})
