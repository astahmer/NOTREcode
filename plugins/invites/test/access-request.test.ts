import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { messagesList, threadsGet } from '@notrecode/threads/contracts'
import { webAccessRequests, webApproveAccess, webRequestAccess, webRequestStatus } from '@notrecode/web-auth/contracts'
import { Effect, Exit } from 'effect'
import { invitesList } from '../src/index.ts'
import {
  alice,
  as,
  createThread,
  database,
  failureText,
  guestSessions,
  invitesKernel,
  invitesKernelWithoutMembers,
  revokeInvite,
  root,
  send,
} from './harness.ts'

/**
 * Asking for one thread from the sign-in page (multiplayer M32, D91–D92): a person on `/?thread=<id>` asks to View (the
 * default, least privilege) or Comment, the owner sees what was asked and grants that or less, never more, and the
 * browser becomes a numbered guest of that thread alone, listed in Share so a Remove there ends the live view. A
 * request without a thread is the installation sign-in it always was.
 */

/** The browser's own request, as the `/web/request` route makes it from the page. */
const ask = (kernel: Parameters<typeof createThread>[0], input: typeof webRequestAccess.input.Type) =>
  kernel.invoke(webRequestAccess, { userAgent: 'test-browser', address: '203.0.113.9', host: 'notre.local', ...input })

/** The owner-facing row of the one waiting request. */
const waiting = (kernel: Parameters<typeof createThread>[0]) =>
  Effect.map(kernel.invoke(webAccessRequests, {}).pipe(withInvocation(root)), listed => {
    const [only] = listed.requests
    if (only === undefined || listed.requests.length !== 1) throw new Error(`expected one waiting request, got ${String(listed.requests.length)}`)
    return only
  })

const approved = (kernel: Parameters<typeof createThread>[0], requestId: string) =>
  Effect.map(kernel.invoke(webRequestStatus, { requestId }), status => {
    if (status._tag !== 'Approved') throw new Error(`expected Approved, got ${status._tag}`)
    return status
  })

describe('web-auth: a request for one thread asks for a role', () => {
  it.effect('a thread request with no role asks to view; approving it lets that browser read the one thread and write nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Review')
      const other = yield* createThread(kernel, root, 'Private')
      yield* send(kernel, thread.id, root, 'the plan so far')
      const asked = yield* ask(kernel, { name: 'Bea', thread: thread.id })

      const row = yield* waiting(kernel)
      assert.strictEqual(row.role, 'viewer', 'no role is the least: view')
      assert.strictEqual(row.thread, thread.id)
      assert.strictEqual(row.threadTitle, 'Review', 'the owner reads which thread, by its title')

      const decided = yield* kernel.invoke(webApproveAccess, { id: asked.matchCode }).pipe(withInvocation(root))
      assert.match(decided.participant.id, /^guest:inv_[a-z2-7]+:1$/u, 'the browser becomes a numbered guest, not the owner')
      const status = yield* approved(kernel, asked.requestId)
      assert.strictEqual(status.thread, thread.id, 'the page opens the thread it asked for')
      assert.strictEqual(status.participant.id, decided.participant.id)

      const bea = as(status.participant.id)
      const read = yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(bea))
      assert.include(JSON.stringify(read.messages), 'the plan so far', 'a viewer reads the thread')
      assert.isTrue(Exit.isFailure(yield* Effect.exit(send(kernel, thread.id, bea, 'let me in'))), 'a viewer never sends')
      assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(threadsGet, { thread: other.id }).pipe(withInvocation(bea)))), 'one thread only')

      const listed = yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        listed.invites.map(invite => ({ role: invite.role, target: invite.target, name: invite.name, joined: invite.joined.map(each => each.participant) })),
        [{ role: 'viewer', target: 'person', name: 'Bea', joined: [status.participant.id] }],
        'Share lists the admitted person, so the sharer can remove them',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('the owner grants what was asked or less, never more', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Review')
      const asked = yield* ask(kernel, { name: 'Cy', thread: thread.id, role: 'commenter' })
      assert.strictEqual((yield* waiting(kernel)).role, 'commenter')

      const more = yield* Effect.exit(kernel.invoke(webApproveAccess, { id: asked.matchCode, as: 'owner' }).pipe(withInvocation(root)))
      assert.include(failureText(more), 'asked to comment', 'more than was asked is refused, saying what was asked')
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: asked.requestId }))._tag, 'Pending', 'a refused approval decides nothing')

      yield* kernel.invoke(webApproveAccess, { id: asked.matchCode, as: 'viewer' }).pipe(withInvocation(root))
      yield* approved(kernel, asked.requestId)
      const listed = yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        listed.invites.map(invite => invite.rights),
        [['read']],
        'approved as less: the guest only reads',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('a commenter request approved as asked may comment but not send', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Review')
      const asked = yield* ask(kernel, { thread: thread.id, role: 'commenter' })
      yield* kernel.invoke(webApproveAccess, { id: asked.matchCode }).pipe(withInvocation(root))
      const status = yield* approved(kernel, asked.requestId)
      const listed = yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        listed.invites.map(invite => invite.rights),
        [['read', 'comment']],
      )
      assert.isTrue(Exit.isFailure(yield* Effect.exit(send(kernel, thread.id, as(status.participant.id), 'hi'))), 'a commenter never sends')
    }).pipe(Effect.provide(database)),
  )

  it.effect('view or comment needs a thread: without one the request is refused before anything waits', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const refused = yield* Effect.exit(ask(kernel, { role: 'viewer' }))
      assert.include(failureText(refused), 'open the thread’s link')
      assert.lengthOf((yield* kernel.invoke(webAccessRequests, {}).pipe(withInvocation(root))).requests, 0)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a request without a thread is the installation sign-in it always was', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const asked = yield* ask(kernel, { name: 'Me on my phone' })
      const row = yield* waiting(kernel)
      assert.strictEqual(row.role, 'owner')
      assert.isNull(row.thread)
      yield* kernel.invoke(webApproveAccess, { id: row.id }).pipe(withInvocation(root))
      const status = yield* approved(kernel, asked.requestId)
      assert.strictEqual(status.participant.id, 'root', 'the browser acts as the owner who approved')
      assert.isUndefined(status.thread)
      const downgrade = yield* Effect.exit(
        Effect.gen(function* () {
          const again = yield* ask(kernel, {})
          yield* kernel.invoke(webApproveAccess, { id: again.matchCode, as: 'viewer' }).pipe(withInvocation(root))
        }),
      )
      assert.include(failureText(downgrade), 'names no thread', 'view needs a thread to view')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an owner request for a thread may be approved as view only', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Review')
      const asked = yield* ask(kernel, { thread: thread.id, role: 'owner' })
      assert.strictEqual((yield* waiting(kernel)).role, 'owner')
      yield* kernel.invoke(webApproveAccess, { id: asked.matchCode, as: 'viewer' }).pipe(withInvocation(root))
      const status = yield* approved(kernel, asked.requestId)
      assert.match(status.participant.id, /^guest:/u)
      assert.strictEqual(status.thread, thread.id)
    }).pipe(Effect.provide(database)),
  )

  it.effect('removing the admitted person in Share ends their session', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Review')
      const asked = yield* ask(kernel, { thread: thread.id })
      yield* kernel.invoke(webApproveAccess, { id: asked.matchCode }).pipe(withInvocation(root))
      const status = yield* approved(kernel, asked.requestId)
      const [invite] = (yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(withInvocation(root))).invites
      if (invite === undefined) throw new Error('expected the admitted invitation')
      assert.lengthOf((yield* guestSessions(kernel, invite.id)).sessions, 1)

      yield* revokeInvite(kernel, root, invite.id)
      const [ended] = (yield* guestSessions(kernel, invite.id)).sessions
      assert.isNotNull(ended?.revokedAt, 'the viewer session is revoked')
      const after = yield* Effect.exit(kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(as(status.participant.id))))
      assert.isTrue(Exit.isFailure(after), 'the grant is gone too')
    }).pipe(Effect.provide(database)),
  )

  it.effect('with members off, approving a thread request fails closed and the request keeps waiting', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernelWithoutMembers()
      const thread = yield* createThread(kernel, root, 'Review')
      const asked = yield* ask(kernel, { thread: thread.id })
      const refused = yield* Effect.exit(kernel.invoke(webApproveAccess, { id: asked.matchCode }).pipe(withInvocation(root)))
      assert.include(failureText(refused), 'membership is not loaded', 'the approver reads why, not an empty refusal')
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: asked.requestId }))._tag, 'Pending')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an approver who may not invite to the thread reads why, and nothing is granted', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Review')
      const asked = yield* ask(kernel, { thread: thread.id })
      const refused = yield* Effect.exit(kernel.invoke(webApproveAccess, { id: asked.matchCode }).pipe(withInvocation(alice)))
      assert.include(failureText(refused), 'only the installation owner can invite', 'the refusal names its reason')
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: asked.requestId }))._tag, 'Pending')
      assert.lengthOf((yield* kernel.invoke(invitesList, {}).pipe(withInvocation(root))).invites, 0, 'no invitation was made')
    }).pipe(Effect.provide(database)),
  )
})
