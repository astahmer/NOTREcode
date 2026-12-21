import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { commentsPlugin } from '@notrecode/comments'
import { commentsAdd, commentsList, commentsWatch } from '@notrecode/comments/contracts'
import { commentMentions } from '@notrecode/comments/mentions'
import { makeInboxPlugin } from '@notrecode/inbox'
import { notificationsDeliver } from '@notrecode/inbox/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Option, Queue } from 'effect'
import { membersAdd, membersRemove, orgsCreate, threadsShare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { alice, bob, carol, createThread, database, root, send } from './harness.ts'

/**
 * Reply notifications (multiplayer M27, D82–D83) under the real membership rule: the inbox tells the people of a
 * discussion as each of them, so the members guard, not the replier, decides who still reads the thread.
 */

/** An invitation's commenter on its phone: it calls through the `@guest` family only, and has no inbox. */
const guest: Invocation = { participant: { id: 'guest:inv_c:1', kind: 'human' }, scope: {}, correlationId: 'corr-guest' }
const guestGrant = Effect.provideService(CallerGrant, new Set([commentsAdd.id, commentsList.id, commentsWatch.id, 'messages.list']))

describe('reply notifications under membership (M27)', () => {
  it.live('reach only the people of the discussion who still read the thread: never a removed member, a guest, or the replier', () =>
    Effect.gen(function* () {
      const delivered = yield* Queue.unbounded<typeof notificationsDeliver.input.Type>()
      const capture = definePlugin({
        id: 'capture-delivery',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(notificationsDeliver).around({ name: 'capture', wrap: next => input => Effect.andThen(Queue.offer(delivered, input), next(input)) }),
        ]),
      })
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        commentsPlugin(),
        makeMembersPlugin({ owners: ['root'] }),
        // Carol is in the directory, so `@carol` resolves although she never wrote a message.
        makeInboxPlugin({ mentionObservers: [commentMentions], directory: [{ id: 'carol', kind: 'human' }] }),
        capture,
      ])
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      for (const participant of ['alice', 'bob', 'carol'])
        yield* kernel.invoke(membersAdd, { org: 'acme', participant, role: 'member' }).pipe(withInvocation(root))
      const thread = (yield* createThread(kernel, root, 'Review')).id
      yield* kernel.invoke(threadsShare, { thread, with: 'guest:inv_c:*', rights: ['read', 'comment'] }).pipe(withInvocation(root))
      const message = (yield* send(kernel, thread, root, 'Use a queue for the retries')).id
      const add = (who: Invocation, text: string, replyTo?: string) =>
        kernel.invoke(commentsAdd, replyTo === undefined ? { thread, message, text } : { thread, message, text, replyTo }).pipe(withInvocation(who))

      // The inbox records a reply from an observer of `comments.add`, after the write answers: each step waits for the
      // rows of the one before, so Carol is still a member when the replies to her comment are recorded.
      const next = Effect.map(Queue.take(delivered), input => `${input.item.participant.id} ${input.item.kind}: ${input.item.title}`).pipe(
        Effect.timeout('5 seconds'),
      )
      const seen: Array<string> = []
      const opened = yield* add(carol, 'why not a lock?')
      yield* add(guest, 'a lock blocks the loop', opened.id).pipe(guestGrant)
      seen.push(yield* next)
      yield* add(bob, 'agreed', opened.id)
      seen.push(yield* next)
      // Carol leaves the organization: the thread is no longer hers to read.
      yield* kernel.invoke(membersRemove, { org: 'acme', participant: 'carol', confirm: true }).pipe(withInvocation(root))
      yield* add(alice, '@carol shall we close this?', opened.id)
      seen.push(yield* next)
      assert.deepStrictEqual(seen, [
        'carol replied: guest:inv_c:1 replied to your comment',
        'carol replied: bob replied to your comment',
        'bob replied: alice replied in a discussion you are in',
      ])
      // Nothing else arrives: no row for Carol after she left, for the guest, or for the replier.
      assert.isTrue(Option.isNone(yield* Effect.timeoutOption(Queue.take(delivered), '300 millis')))
    }).pipe(Effect.provide(database)),
  )
})
