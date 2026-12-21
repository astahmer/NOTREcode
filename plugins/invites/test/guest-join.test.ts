import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsShare } from '@notrecode/members/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import { webGuestRequests, webRedeem, webRequestStatus } from '@notrecode/web-auth/contracts'
import { Effect, Exit } from 'effect'
import { invitesApprove, invitesCode, invitesDeny, invitesList, invitesPending, invitesPhoneLink } from '../src/index.ts'
import { alice, as, createInvite, createThread, database, failureText, invitesKernel, open, origin, reasonOf, root, send } from './harness.ts'

/**
 * An outsider signs in with a code (D65–D69): a named person's link binds to the first browser, which waits for the
 * sharer with two words; the sharer approves or denies it, or shows a six-character code in person; a link for anyone
 * stays View or Comment and no guest ever approves. The guest's scope is the one thread, as before.
 */

const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

const sam = (kernel: Parameters<typeof createThread>[0]) => kernel.invokeEncoded('participants.set', { name: 'Sam' }).pipe(withInvocation(root))

describe('invites: a named person waits for the sharer', () => {
  it.effect('the first browser waits with two words; Share lists it; a second browser is told the link was used', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      yield* sam(kernel)
      const thread = yield* createThread(kernel, root, 'Review')
      const created = yield* createInvite(kernel, root, { thread: thread.id, role: 'commenter', name: 'Ana' })
      const first = yield* Effect.flip(open(kernel, created.link, iphone))
      if (first._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${first._tag}`)
      assert.strictEqual(first.sharer, 'Sam', 'the page names who lets them in')
      assert.match(first.matchCode, /^[a-z]+-[a-z]+$/u)

      const listed = yield* kernel.invoke(invitesPending, { thread: thread.id }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        listed.pending.map(row => ({ name: row.name, matchCode: row.matchCode, device: row.device, invite: row.invite })),
        [{ name: 'Ana', matchCode: first.matchCode, device: 'Safari on iPhone', invite: created.invite.id }],
      )
      assert.notInclude(JSON.stringify(listed), first.requestId, 'never the browser’s secret')

      const second = yield* Effect.flip(open(kernel, created.link))
      assert.strictEqual(second._tag, 'WebFailure')
      assert.strictEqual(second.message, 'This link was already used — ask Sam for a new one')

      const refused = yield* Effect.exit(kernel.invoke(invitesPending, { thread: thread.id }).pipe(withInvocation(alice)))
      assert.strictEqual(reasonOf(failureText(refused)), 'forbidden', 'only a manager sees who waits')
    }).pipe(Effect.provide(database)),
  )

  it.effect('approve starts the session with the invitation’s role on that thread only; the guest scope is unchanged', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Review')
      const other = yield* createThread(kernel, root, 'Private')
      const created = yield* createInvite(kernel, root, { thread: thread.id, role: 'member', name: 'Ana' })
      const first = yield* Effect.flip(open(kernel, created.link))
      if (first._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${first._tag}`)

      const stranger = yield* Effect.exit(kernel.invoke(invitesApprove, { code: first.matchCode }).pipe(withInvocation(alice)))
      assert.strictEqual(reasonOf(failureText(stranger)), 'not-found', 'a non-manager gets the same answer as an unknown code')
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: first.requestId }))._tag, 'Pending')

      const approved = yield* kernel.invoke(invitesApprove, { code: first.matchCode.toUpperCase() }).pipe(withInvocation(root))
      assert.deepStrictEqual(approved, { invite: created.invite.id, thread: thread.id, matchCode: first.matchCode, decision: 'approve' })
      const status = yield* kernel.invoke(webRequestStatus, { requestId: first.requestId })
      if (status._tag !== 'Approved') throw new Error(`expected Approved, got ${status._tag}`)
      assert.strictEqual(status.thread, thread.id)
      const ana = as(status.participant.id)
      assert.strictEqual(ana.participant.id, `guest:${created.invite.id}:1`)
      yield* send(kernel, thread.id, ana, 'a named, approved member prompts agents')
      assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(threadsGet, { thread: other.id }).pipe(withInvocation(ana)))), 'one thread only')
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(kernel.invoke(invitesPending, { thread: thread.id }).pipe(withInvocation(ana)))),
        'a guest manages nothing',
      )
      assert.lengthOf((yield* kernel.invoke(invitesPending, { thread: thread.id }).pipe(withInvocation(root))).pending, 0, 'decided, so no longer waiting')
    }).pipe(Effect.provide(database)),
  )

  it.effect('two browsers showing the same two words decide nothing by those words: the refusal names each id (PR #82 review)', () =>
    Effect.gen(function* () {
      // Two words come from a short list, so two waiting browsers can show the same ones; this makes them collide.
      const collide = definePlugin({
        id: 'invites-test-collide',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(webGuestRequests).finalize({
            name: 'same-words',
            map: answer => Effect.succeed({ requests: answer.requests.map(request => ({ ...request, matchCode: 'amber-otter' })) }),
          }),
        ]),
      })
      const kernel = yield* invitesKernel({}, [collide])
      const thread = yield* createThread(kernel, root, 'Review')
      const ana = yield* createInvite(kernel, root, { thread: thread.id, name: 'Ana' })
      const bob = yield* createInvite(kernel, root, { thread: thread.id, name: 'Bob' })
      const anas = yield* Effect.flip(open(kernel, ana.link))
      const bobs = yield* Effect.flip(open(kernel, bob.link))
      if (anas._tag !== 'GuestWaiting' || bobs._tag !== 'GuestWaiting') throw new Error('expected two browsers waiting')

      const { pending } = yield* kernel.invoke(invitesPending, { thread: thread.id }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        pending.map(row => row.matchCode),
        ['amber-otter', 'amber-otter'],
      )
      for (const decide of [invitesApprove, invitesDeny]) {
        const refused = failureText(yield* Effect.exit(kernel.invoke(decide, { code: 'amber-otter' }).pipe(withInvocation(root))))
        assert.strictEqual(reasonOf(refused), 'invalid', refused)
        for (const row of pending) assert.include(refused, row.id, 'the hint names the id that decides each one')
      }
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: anas.requestId }))._tag, 'Pending', 'nobody was let in')
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: bobs.requestId }))._tag, 'Pending')

      const anasRow = pending.find(row => row.invite === ana.invite.id)
      if (anasRow === undefined) throw new Error('Ana waits')
      const approved = yield* kernel.invoke(invitesApprove, { code: anasRow.id }).pipe(withInvocation(root))
      assert.strictEqual(approved.invite, ana.invite.id)
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: anas.requestId }))._tag, 'Approved')
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: bobs.requestId }))._tag, 'Pending', 'only the one named by id')
      // One left with those words: they decide it again.
      const denied = yield* kernel.invoke(invitesDeny, { code: 'amber-otter' }).pipe(withInvocation(root))
      assert.strictEqual(denied.invite, bob.invite.id)
    }).pipe(Effect.provide(database)),
  )

  it.effect('deny reaches the page; the same code cannot be approved afterwards', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Review')
      const created = yield* createInvite(kernel, root, { thread: thread.id, role: 'commenter', name: 'Ana' })
      const first = yield* Effect.flip(open(kernel, created.link))
      if (first._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${first._tag}`)
      yield* kernel.invoke(invitesDeny, { code: first.matchCode }).pipe(withInvocation(root))
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: first.requestId }))._tag, 'Denied')
      const late = yield* Effect.exit(kernel.invoke(invitesApprove, { code: first.matchCode }).pipe(withInvocation(root)))
      assert.strictEqual(reasonOf(failureText(late)), 'not-found')
      assert.strictEqual(
        reasonOf(failureText(yield* Effect.exit(kernel.invoke(invitesApprove, { code: 'never-seen' }).pipe(withInvocation(root))))),
        'not-found',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('the in-person code signs in on /join with no separate approval, once', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Review')
      const created = yield* createInvite(kernel, root, { thread: thread.id, role: 'commenter', name: 'Ana' })
      const shown = yield* kernel.invoke(invitesCode, { id: created.invite.id }).pipe(withInvocation(root))
      assert.match(shown.code, /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{6}$/u)
      assert.strictEqual(shown.joinUrl, `${origin}/join`, 'the QR carries no secret')
      const refused = yield* Effect.exit(kernel.invoke(invitesCode, { id: created.invite.id }).pipe(withInvocation(alice)))
      assert.strictEqual(reasonOf(failureText(refused)), 'forbidden')

      const signedIn = yield* kernel.invoke(webRedeem, { code: shown.code, address: '203.0.113.9', userAgent: iphone })
      assert.strictEqual(signedIn.participant.id, `guest:${created.invite.id}:1`)
      assert.strictEqual(signedIn.thread, thread.id)
      const again = yield* Effect.flip(open(kernel, created.link))
      assert.strictEqual(again._tag, 'WebFailure', 'the code used the link’s one use')
    }).pipe(Effect.provide(database)),
  )
})

describe('invites: role caps hold on the server (D65, D69)', () => {
  it.effect('a link for anyone is View or Comment; no invitation approves', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Open')
      const member = yield* Effect.exit(createInvite(kernel, root, { thread: thread.id, role: 'member', target: 'anyone' }))
      assert.strictEqual(reasonOf(failureText(member)), 'invalid')
      assert.include(failureText(member), 'can only view or comment')
      const commenter = yield* createInvite(kernel, root, { thread: thread.id, role: 'commenter', target: 'anyone' })
      assert.deepStrictEqual(commenter.invite.rights, ['read', 'comment'])
      const approve = yield* Effect.exit(createInvite(kernel, root, { thread: thread.id, role: 'member', approve: true }))
      assert.strictEqual(reasonOf(failureText(approve)), 'invalid')
    }).pipe(Effect.provide(database)),
  )

  it.effect('threads.share refuses queue for a link for anyone and approve or manage for any guest', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Open')
      const anyone = yield* createInvite(kernel, root, { thread: thread.id, role: 'viewer', target: 'anyone' })
      const person = yield* createInvite(kernel, root, { thread: thread.id, role: 'member', name: 'Ana' })
      const share = (pattern: string, rights: ReadonlyArray<'read' | 'queue' | 'steer' | 'approve' | 'manage'>) =>
        Effect.exit(kernel.invoke(threadsShare, { thread: thread.id, with: pattern, rights: [...rights] }).pipe(withInvocation(root)))

      assert.isTrue(Exit.isFailure(yield* share(`guest:${anyone.invite.id}:*`, ['read', 'queue'])), 'a link for anyone never prompts agents')
      assert.isTrue(Exit.isFailure(yield* share(`guest:${person.invite.id}:*`, ['read', 'approve'])), 'approve never')
      assert.isTrue(Exit.isFailure(yield* share(`guest:${person.invite.id}:*`, ['read', 'manage'])), 'manage never')
      assert.isTrue(Exit.isSuccess(yield* share(`guest:${person.invite.id}:*`, ['read', 'queue', 'steer'])), 'a named person may prompt agents')
      assert.isTrue(Exit.isSuccess(yield* share(`guest:${anyone.invite.id}:*`, ['read'])))
      assert.isTrue(Exit.isSuccess(yield* share('bea', ['read', 'queue', 'approve'])), 'not a guest: not this guard’s to decide')
      assert.isTrue(Exit.isSuccess(yield* share('guest:inv_elsewhere:*', ['read', 'queue'])), 'an invitation this plugin never minted is not its to judge')
      assert.isTrue(Exit.isFailure(yield* share('guest:inv_elsewhere:*', ['read', 'approve'])), 'but no guest pattern ever approves')
    }).pipe(Effect.provide(database)),
  )

  it.effect('Invite a phone needs the relay: without it Share offers none and the link says why; a non-manager is refused (D133)', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Review')
      const created = yield* createInvite(kernel, root, { thread: thread.id, role: 'commenter', name: 'Ana' })
      const listed = yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(withInvocation(root))
      assert.notStrictEqual(listed.phones, true, 'no relay here, so no Invite a phone')

      const refused = yield* Effect.exit(kernel.invoke(invitesPhoneLink, { id: created.invite.id }).pipe(withInvocation(alice)))
      assert.strictEqual(reasonOf(failureText(refused)), 'forbidden', 'only who may manage the thread pairs a phone for it')
      const unloaded = yield* Effect.flip(kernel.invoke(invitesPhoneLink, { id: created.invite.id }).pipe(withInvocation(root)))
      assert.strictEqual(unloaded._tag === 'InviteFailure' ? unloaded.reason : unloaded._tag, 'invalid')
      assert.include(unloaded.message, 'relay')
    }).pipe(Effect.provide(database)),
  )
})
