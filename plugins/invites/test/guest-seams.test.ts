import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { membersAdd, orgsCreate } from '@notrecode/members/contracts'
import {
  webGuestCode,
  webGuestDecide,
  webGuestSignIn,
  webGuestRemove,
  webGuestRequests,
  webGuestRevoke,
  webGuestSessions,
  webRedeem,
  webRequestStatus,
} from '@notrecode/web-auth/contracts'
import { Effect, Exit } from 'effect'
import { invitesApprove, invitesCode, invitesList, invitesPending, invitesRemoveGuest, invitesRevoke } from '../src/index.ts'
import { alice, as, createInvite, createThread, database, invitesKernel, open, root } from './harness.ts'

/**
 * web-auth's side of an invitation: minting its link, reading who waits or joined, deciding, showing a code and ending
 * guests all read who may share the invitation's thread from members, like Share does. An agent has the rights of the person it acts for.
 */

const agentOf = (person: Invocation): Invocation => ({
  participant: { id: 'agent:helper', kind: 'agent', onBehalfOf: person.participant },
  scope: {},
  correlationId: `corr-agent-${person.participant.id}`,
})

/** One thread of `root`'s with a browser waiting on one invitation and another invitation nobody opened. */
const shared = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const thread = yield* createThread(kernel, root, 'Review')
    const named = yield* createInvite(kernel, root, { thread: thread.id, name: 'Ana' })
    const waiting = yield* Effect.flip(open(kernel, named.link))
    if (waiting._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${waiting._tag}`)
    const unopened = yield* createInvite(kernel, root, { thread: thread.id, name: 'Cy' })

    return { waiting, named: `guest:${named.invite.id}`, unopened: `guest:${unopened.invite.id}`, unopenedId: unopened.invite.id }
  })

const decide = (kernel: KernelShape, who: Invocation, input: typeof webGuestDecide.input.Type) =>
  Effect.exit(kernel.invoke(webGuestDecide, input).pipe(withInvocation(who)))

const code = (kernel: KernelShape, who: Invocation, prefix: string) => Effect.exit(kernel.invoke(webGuestCode, { prefix }).pipe(withInvocation(who)))

const stillWaiting = (kernel: KernelShape, prefix: string) =>
  kernel.invoke(webGuestRequests, { prefixes: [prefix] }).pipe(
    withInvocation(root),
    Effect.map(listed => listed.requests.length),
  )

/** `acme` exists, `mac` is a plain member and `ada` an admin: only `ada` may share `root`'s threads. */
const withOrg = (kernel: KernelShape) =>
  Effect.gen(function* () {
    yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
    yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'mac', role: 'member' }).pipe(withInvocation(root))
    yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'ada', role: 'admin' }).pipe(withInvocation(root))
  })

const mac = as('mac')
const ada = as('ada')

describe('web.guestDecide checks the right to share the thread', () => {
  it.effect('without an organization only the owner decides; anyone else changes nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const { waiting, named } = yield* shared(kernel)
      for (const who of [alice, agentOf(alice), as(`${named}:1`)])
        for (const decision of ['approve', 'deny'] as const)
          assert.isTrue(Exit.isFailure(yield* decide(kernel, who, { prefix: named, id: waiting.matchCode, decision })), `${who.participant.id} ${decision}`)
      assert.strictEqual(yield* stillWaiting(kernel, named), 1)
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: waiting.requestId }))._tag, 'Pending')

      assert.isTrue(Exit.isSuccess(yield* decide(kernel, root, { prefix: named, id: waiting.matchCode, decision: 'approve' })))
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: waiting.requestId }))._tag, 'Approved')
    }).pipe(Effect.provide(database)),
  )

  it.effect('in an organization a member who may not share is refused; an admin decides, directly and through Share', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      yield* withOrg(kernel)
      const { waiting, named } = yield* shared(kernel)
      for (const who of [mac, agentOf(mac)])
        assert.isTrue(Exit.isFailure(yield* decide(kernel, who, { prefix: named, id: waiting.matchCode, decision: 'approve' })), who.participant.id)
      assert.strictEqual(yield* stillWaiting(kernel, named), 1)
      const approved = yield* kernel.invoke(invitesApprove, { code: waiting.matchCode }).pipe(withInvocation(ada))
      assert.strictEqual(approved.decision, 'approve')

      const second = yield* shared(kernel)
      assert.isTrue(Exit.isSuccess(yield* decide(kernel, ada, { prefix: second.named, id: second.waiting.matchCode, decision: 'deny' })))
    }).pipe(Effect.provide(database)),
  )
})

describe('web.guestCode checks the right to share the thread', () => {
  it.effect('without an organization only the owner gets a code, and a refused call leaves the earlier one working', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const { named, unopened, unopenedId } = yield* shared(kernel)
      const shown = yield* kernel.invoke(invitesCode, { id: unopenedId }).pipe(withInvocation(root))
      for (const who of [alice, agentOf(alice), as(`${named}:1`)]) assert.isTrue(Exit.isFailure(yield* code(kernel, who, unopened)), who.participant.id)
      const signedIn = yield* kernel.invoke(webRedeem, { code: shown.code, address: '203.0.113.9', userAgent: 'test-browser' })
      assert.strictEqual(signedIn.participant.id, `${unopened}:1`)
    }).pipe(Effect.provide(database)),
  )

  it.effect('in an organization a member who may not share gets none; an admin does, directly and through Share', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      yield* withOrg(kernel)
      const { unopened, unopenedId } = yield* shared(kernel)
      for (const who of [mac, agentOf(mac)]) assert.isTrue(Exit.isFailure(yield* code(kernel, who, unopened)), who.participant.id)
      assert.isTrue(Exit.isSuccess(yield* code(kernel, ada, unopened)))
      yield* kernel.invoke(invitesCode, { id: unopenedId }).pipe(withInvocation(ada))
    }).pipe(Effect.provide(database)),
  )
})

/** A link for anyone on one of `root`'s threads, joined by two guests, beside a named link with a browser waiting. */
const joined = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const { named } = yield* shared(kernel)
    const thread = yield* createThread(kernel, root, 'Open')
    const invited = yield* createInvite(kernel, root, { thread: thread.id, target: 'anyone' })
    yield* open(kernel, invited.link)
    yield* open(kernel, invited.link)

    return { thread: thread.id, id: invited.invite.id, prefix: `guest:${invited.invite.id}`, named }
  })

const mint = (kernel: KernelShape, who: Invocation, input: { readonly prefix: string; readonly thread: string }) =>
  Effect.exit(
    kernel.invoke(webGuestSignIn, { ...input, ceiling: '@guest', maxUses: 1, ttlSeconds: 3_600, origin: 'http://localhost:3000' }).pipe(withInvocation(who)),
  )

const liveGuests = (kernel: KernelShape, prefix: string) =>
  kernel.invoke(webGuestSessions, { prefix }).pipe(
    withInvocation(root),
    Effect.map(listed => listed.sessions.filter(session => session.revokedAt === null).length),
  )

/** Every other guest operation, as someone who may not share the thread: refused or empty, and nothing changed. */
const refusedEverywhere = (kernel: KernelShape, who: Invocation, on: Effect.Success<ReturnType<typeof joined>>) =>
  Effect.gen(function* () {
    const name = who.participant.id
    assert.isTrue(Exit.isFailure(yield* mint(kernel, who, { prefix: on.prefix, thread: on.thread })), `${name} mints`)
    assert.isTrue(Exit.isFailure(yield* mint(kernel, who, { prefix: 'guest:inv_unused', thread: on.thread })), `${name} mints a new one`)
    const requests = yield* kernel.invoke(webGuestRequests, { prefixes: [on.named] }).pipe(withInvocation(who))
    assert.deepStrictEqual(requests.requests, [], `${name} reads who waits`)
    const sessions = yield* kernel.invoke(webGuestSessions, { prefixes: [on.prefix] }).pipe(withInvocation(who))
    assert.deepStrictEqual(sessions.sessions, [], `${name} reads who joined`)
    assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(webGuestSessions, { prefix: on.prefix }).pipe(withInvocation(who)))), `${name} reads one`)
    const removed = kernel.invoke(webGuestRemove, { prefix: on.prefix, participant: `${on.prefix}:1` }).pipe(withInvocation(who))
    assert.isTrue(Exit.isFailure(yield* Effect.exit(removed)), `${name} removes`)
    assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(webGuestRevoke, { prefix: on.prefix }).pipe(withInvocation(who)))), `${name} revokes`)
    assert.strictEqual(yield* liveGuests(kernel, on.prefix), 2, `${name} ended nobody`)
  })

/** The same through Share, as someone who may share: everything is listed, one guest leaves, then the invitation ends. */
const worksThroughShare = (kernel: KernelShape, who: Invocation, on: Effect.Success<ReturnType<typeof joined>>) =>
  Effect.gen(function* () {
    const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(withInvocation(who))
    assert.strictEqual((yield* run(kernel.invoke(webGuestRequests, { prefixes: [on.named] }))).requests.length, 1)
    assert.strictEqual((yield* run(kernel.invoke(webGuestSessions, { prefix: on.prefix }))).sessions.length, 2)
    assert.strictEqual((yield* run(kernel.invoke(invitesList, { thread: on.thread }))).invites[0]?.joined.length, 2)
    assert.isTrue(Exit.isSuccess(yield* mint(kernel, who, { prefix: `${on.prefix}_next`, thread: on.thread })))
    yield* run(kernel.invoke(invitesRemoveGuest, { id: on.id, guest: `${on.prefix}:1`, confirm: true }))
    assert.strictEqual(yield* liveGuests(kernel, on.prefix), 1)
    yield* run(kernel.invoke(invitesRevoke, { id: on.id, confirm: true }))
    assert.strictEqual(yield* liveGuests(kernel, on.prefix), 0)
  })

describe('the other guest operations check the right to share the thread', () => {
  it.effect('without an organization only the owner mints, reads and ends guests', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const on = yield* joined(kernel)
      const guest = as(`${on.prefix}:1`)
      for (const who of [alice, agentOf(alice), guest, agentOf(guest)]) yield* refusedEverywhere(kernel, who, on)
      yield* worksThroughShare(kernel, root, on)
      yield* worksThroughShare(kernel, agentOf(root), yield* joined(kernel))
    }).pipe(Effect.provide(database)),
  )

  it.effect('in an organization a member who may not share is refused; an admin and the thread’s creator are not', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      yield* withOrg(kernel)
      const on = yield* joined(kernel)
      for (const who of [alice, mac, agentOf(mac), as(`${on.prefix}:1`)]) yield* refusedEverywhere(kernel, who, on)
      yield* worksThroughShare(kernel, ada, on)

      const own = yield* createThread(kernel, mac, 'Mine')
      const invited = yield* createInvite(kernel, mac, { thread: own.id, name: 'Bea' })
      yield* Effect.flip(open(kernel, invited.link))
      assert.strictEqual((yield* kernel.invoke(invitesPending, { thread: own.id }).pipe(withInvocation(mac))).pending.length, 1)
      yield* kernel.invoke(invitesRevoke, { id: invited.invite.id, confirm: true }).pipe(withInvocation(mac))

      // A used link is dropped at the next mint; its guest is still listed for the thread's creator.
      const used = yield* createInvite(kernel, mac, { thread: own.id, target: 'anyone', maxUses: 1 })
      yield* open(kernel, used.link)
      yield* createInvite(kernel, mac, { thread: own.id, name: 'Dee' })
      const listed = yield* kernel.invoke(invitesList, { thread: own.id }).pipe(withInvocation(mac))
      assert.strictEqual(listed.invites.find(invite => invite.id === used.invite.id)?.joined.length, 1)
    }).pipe(Effect.provide(database)),
  )

  it.effect('an invitation keeps the thread it was made for: sharing another thread gives no link on it', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      yield* withOrg(kernel)
      const on = yield* joined(kernel)
      const own = yield* createThread(kernel, mac, 'Mine')
      assert.isTrue(Exit.isFailure(yield* mint(kernel, mac, { prefix: on.prefix, thread: own.id })))
      assert.isTrue(Exit.isSuccess(yield* mint(kernel, mac, { prefix: 'guest:inv_mine', thread: own.id })))
    }).pipe(Effect.provide(database)),
  )
})
