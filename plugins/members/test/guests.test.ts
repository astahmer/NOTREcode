import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
// The real drafts plugin, by path: a package dependency would link the draft CRDT into members for one test.
import { draftsCreate, draftsCursor, draftsGet, draftsOpen, draftsWatch } from '../../drafts/src/contracts.ts'
import { makeDraftsPlugin } from '../../drafts/src/plugin.ts'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, messagesWatch, threadsCreate, threadsGet, threadsList, threadsTitles } from '@notrecode/threads/contracts'
import { Effect, Exit } from 'effect'
import { type Right, threadsShare, threadsUnshare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { carol, createThread, database, open, root, send } from './harness.ts'

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** The numbered browser sessions one invitation mints (`web.guestLogin`), and one from a longer invite id. */
const guest = as('guest:inv_a:1')
const anotherInvite = as('guest:inv_ab:1')

/** Threads, shared drafts and membership: the three plugins a co-editing invitation actually loads. */
const guestKernel = () => makeKernelWithBus([threadsPlugin, makeDraftsPlugin(), makeMembersPlugin({ owners: ['root'] })])

/** `threads.share` of one thread with an invitation's guest pattern, as `invites.create` does it. */
const share = (kernel: KernelShape, thread: string, rights: ReadonlyArray<Right>, with_ = 'guest:inv_a:*') =>
  kernel.invoke(threadsShare, { thread, with: with_, rights }).pipe(withInvocation(root))

/** The failure behind an `Exit`, for asserting the reason in its message. */
const refused = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? assert.fail('expected a refusal') : JSON.stringify(exit.cause))

const cursorOn = (kernel: KernelShape, draftId: string, who: Invocation) =>
  kernel.invoke(draftsCursor, { draftId, session: 'tab-1', anchor: null, head: null }).pipe(withInvocation(who))

describe('guests', () => {
  it.effect('a guest reaches only the thread its invitation granted, with no organization', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      const other = yield* createThread(kernel, root, 'Elsewhere')
      yield* send(kernel, invited.id, root, 'the plan')
      yield* send(kernel, other.id, root, 'a secret')
      yield* share(kernel, invited.id, ['read', 'queue'])

      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsList, {}).pipe(withInvocation(guest))).threads.map(thread => thread.id),
        [invited.id],
        'the list shows only the granted thread',
      )
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: invited.id }).pipe(withInvocation(guest))).id, invited.id)
      assert.lengthOf((yield* kernel.invoke(messagesList, { thread: invited.id }).pipe(withInvocation(guest))).messages, 1)
      yield* send(kernel, invited.id, guest, 'hello')
      assert.include(refused(yield* Effect.exit(send(kernel, other.id, guest, 'let me in'))), 'OperationDenied')
      assert.include(refused(yield* Effect.exit(kernel.invoke(messagesList, { thread: other.id }).pipe(withInvocation(guest)))), 'OperationDenied')
      assert.include(refused(yield* Effect.exit(kernel.invoke(threadsGet, { thread: other.id }).pipe(withInvocation(guest)))), 'OperationDenied')
    }).pipe(Effect.provide(database)),
  )

  it.effect("a guest cannot use another invitation's grant", () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      yield* share(kernel, invited.id, ['read', 'queue'])
      assert.lengthOf((yield* kernel.invoke(threadsList, {}).pipe(withInvocation(anotherInvite))).threads, 0)
      assert.include(refused(yield* Effect.exit(kernel.invoke(threadsGet, { thread: invited.id }).pipe(withInvocation(anotherInvite)))), 'OperationDenied')
    }).pipe(Effect.provide(database)),
  )

  it.effect("a guest's batched title read names its one thread, never another, by id or by prefix", () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      const other = yield* createThread(kernel, root, 'Elsewhere')
      yield* send(kernel, other.id, root, 'a secret')
      yield* share(kernel, invited.id, ['read', 'queue'])

      // `threads.titles` is in the guest audience (upstream 3633d39e1c): the page names its thread chips with it, so it
      // must drop every thread the invitation does not grant, as `threads.list` does.
      const titles = (yield* kernel.invoke(threadsTitles, { threads: [invited.id, other.id, other.id.slice(0, 8)] }).pipe(withInvocation(guest))).threads
      assert.deepStrictEqual(
        titles.map(row => row.id),
        [invited.id],
      )
      assert.lengthOf((yield* kernel.invoke(threadsTitles, { threads: [invited.id] }).pipe(withInvocation(anotherInvite))).threads, 0)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a guest call without a thread is refused', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const denied = yield* Effect.exit(kernel.invoke(threadsCreate, { title: 'Mine now' }).pipe(withInvocation(guest)))
      assert.include(refused(denied), 'a guest acts only on the thread it was invited to')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a non-guest with no organization keeps today’s behaviour', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const first = yield* createThread(kernel, carol, 'Carols')
      const second = yield* createThread(kernel, carol, 'Also carols')
      yield* send(kernel, first.id, carol)
      yield* send(kernel, second.id, carol)
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsList, {}).pipe(withInvocation(carol))).threads.map(thread => thread.id).sort(),
        [first.id, second.id].sort(),
      )
      yield* send(kernel, second.id, carol, 'still allowed')
    }).pipe(Effect.provide(database)),
  )

  it.effect("a guest opens and edits only its thread's composer draft", () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      const other = yield* createThread(kernel, root, 'Elsewhere')
      yield* share(kernel, invited.id, ['read', 'queue'])
      const composer = yield* kernel.invoke(draftsOpen, { thread: invited.id, purpose: 'composer' }).pipe(withInvocation(guest))
      assert.strictEqual((yield* kernel.invoke(draftsGet, { draftId: composer.draft.id }).pipe(withInvocation(guest))).draft.id, composer.draft.id)
      assert.include(
        refused(yield* Effect.exit(kernel.invoke(draftsOpen, { thread: other.id, purpose: 'composer' }).pipe(withInvocation(guest)))),
        'OperationDenied',
      )
      // A cursor is decided by the read right on the draft's thread.
      yield* cursorOn(kernel, composer.draft.id, guest)
      const otherDraft = yield* kernel.invoke(draftsOpen, { thread: other.id, purpose: 'composer' }).pipe(withInvocation(root))
      assert.include(refused(yield* Effect.exit(cursorOn(kernel, otherDraft.draft.id, guest))), 'OperationDenied')
      // A draft linked to no thread gives a guest nothing to decide on.
      const loose = yield* kernel.invoke(draftsCreate, { title: 'Loose' }).pipe(withInvocation(root))
      assert.include(refused(yield* Effect.exit(kernel.invoke(draftsGet, { draftId: loose.draft.id }).pipe(withInvocation(guest)))), 'OperationDenied')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a viewer grant reads a draft but never opens one', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      yield* share(kernel, invited.id, ['read'])
      const composer = yield* kernel.invoke(draftsOpen, { thread: invited.id, purpose: 'composer' }).pipe(withInvocation(root))
      yield* kernel.invoke(draftsGet, { draftId: composer.draft.id }).pipe(withInvocation(guest))
      assert.include(
        refused(yield* Effect.exit(kernel.invoke(draftsOpen, { thread: invited.id, purpose: 'composer' }).pipe(withInvocation(guest)))),
        'OperationDenied',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('unsharing the invitation pattern ends the guest’s open watch streams', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const invited = yield* createThread(kernel, root, 'Invited')
      yield* send(kernel, invited.id, root, 'the plan')
      yield* share(kernel, invited.id, ['read', 'queue'])
      const composer = yield* kernel.invoke(draftsOpen, { thread: invited.id, purpose: 'composer' }).pipe(withInvocation(root))
      const messages = yield* open(kernel.stream(messagesWatch, { thread: invited.id }), guest)
      const draft = yield* open(kernel.stream(draftsWatch, { draftId: composer.draft.id }), guest)
      assert.strictEqual((yield* messages.take)._tag, 'Snapshot')
      assert.strictEqual((yield* draft.take)._tag, 'Snapshot')
      yield* kernel.invoke(threadsUnshare, { thread: invited.id, with: 'guest:inv_a:*' }).pipe(withInvocation(root))
      assert.include(refused(yield* Effect.exit(messages.take)), 'OperationDenied')
      assert.include(refused(yield* Effect.exit(draft.take)), 'OperationDenied')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('only an invitation’s guest pattern may end in *', () =>
    Effect.gen(function* () {
      const kernel = yield* guestKernel()
      const thread = yield* createThread(kernel, root, 'Invited')
      for (const wildcard of ['everyone:*', 'guest:*', 'guest:INV_A:*', 'guest:inv_a:1:*']) {
        const denied = yield* Effect.flip(kernel.invoke(threadsShare, { thread: thread.id, with: wildcard, rights: ['read'] }).pipe(withInvocation(root)))
        assert.strictEqual(denied._tag, 'MembersFailure', wildcard)
        if (denied._tag === 'MembersFailure') {
          assert.strictEqual(denied.reason, 'invalid', wildcard)
          assert.include(denied.hint, 'only an invitation')
        }
      }
      const shared = yield* share(kernel, thread.id, ['read'])
      assert.deepStrictEqual(
        shared.grants.map(entry => entry.participant),
        ['guest:inv_a:*'],
      )
    }).pipe(Effect.provide(database)),
  )
})
