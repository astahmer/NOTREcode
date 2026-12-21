import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'
import { threadsAccess, threadsShare } from '../src/contracts.ts'
import { emptySnapshot, Policy, type Snapshot } from '../src/policy.ts'
import { createThread, database, membersKernel, root } from './harness.ts'

/**
 * A chat guest is `bridge:<platform>:<user>` (`ChatGuests.subject`, M50 kept that one scheme): exact, never a wildcard,
 * because one share names one person on one thread. The `chat` invite id stays reserved anyway: no invitation pattern may
 * speak for `guest:chat:*`, so no id that once read as a chat guest's could hand `queue` to anyone posting in an open
 * channel and spend the owner's tokens. The exact ids below exercise the reservation, not a scheme anyone mints.
 */
const chatGuest = 'guest:chat:discord_g7:42'

describe('a thread share never names every chat guest', () => {
  it('refuses the reserved chat prefix as a guest grant pattern', () => {
    assert.isFalse(Policy.isGuestGrantPattern('guest:chat:*'), 'the chat invite id is reserved')
  })

  it('never matches a chat guest through the reserved prefix', () => {
    assert.isFalse(Policy.grantMatches('guest:chat:*', chatGuest), 'one binding, one person')
    assert.isFalse(Policy.grantMatches('guest:chat:*', 'guest:chat:slack_t1:9'), 'another binding')
    assert.isFalse(Policy.grantMatches('guest:chat:*', 'guest:chat:discord_g7:43'), 'another person in the same binding')
  })

  it("keeps an invitation's own guest pattern working", () => {
    assert.isTrue(Policy.isGuestGrantPattern('guest:inv_a:*'))
    assert.isTrue(Policy.grantMatches('guest:inv_a:*', 'guest:inv_a:3'), 'a real invitation still shares its guests')
    assert.isFalse(Policy.grantMatches('guest:inv_a:*', 'guest:chat:discord_g7:42'))
  })

  it('denies every chat guest even to a grant already stored under the reserved prefix', () => {
    // A snapshot from another installation may carry the pattern: matching must still refuse it, not only minting.
    const stored: Snapshot = {
      ...emptySnapshot,
      threads: new Map([['t1', { visibility: 'shared', grants: [{ participant: 'guest:chat:*', rights: ['read', 'queue'], grantedBy: 'root', at: 0 }] }]]),
    }
    const decide = {
      snapshot: stored,
      installationOwners: new Set(['root']),
      thread: { id: 't1', project: null, createdBy: 'root' },
      project: null,
      defaultVisibility: 'shared' as const,
    }
    assert.isFalse(Policy.decide({ ...decide, subject: chatGuest, operation: 'messages.send', right: 'queue' }).allowed)
    assert.isFalse(Policy.decide({ ...decide, subject: chatGuest, operation: 'messages.list', right: 'read' }).allowed)
  })

  it.effect('refuses to share a thread with the chat prefix and stores no grant', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      const thread = yield* createThread(kernel, root, 'Open channel')
      const refused = yield* Effect.flip(
        kernel.invoke(threadsShare, { thread: thread.id, with: 'guest:chat:*', rights: ['read', 'queue'] }).pipe(withInvocation(root)),
      )
      assert.strictEqual(refused._tag, 'MembersFailure')
      if (refused._tag === 'MembersFailure') {
        assert.strictEqual(refused.reason, 'invalid')
        assert.include(refused.hint, 'exact id', 'the refusal names the recovery path')
      }
      const access = yield* kernel.invoke(threadsAccess, { thread: thread.id }).pipe(withInvocation(root))
      assert.deepStrictEqual(access.grants, [], 'nothing was stored')
    }).pipe(Effect.provide(database)),
  )

  it.effect('shares a thread with one exact chat guest, and only that one', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      const thread = yield* createThread(kernel, root, 'One person')
      const shared = yield* kernel.invoke(threadsShare, { thread: thread.id, with: chatGuest, rights: ['read', 'queue'] }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        shared.grants.map(grant => [grant.participant, grant.rights]),
        [[chatGuest, ['read', 'queue']]],
        'the exact guest is granted, not a pattern',
      )
      assert.isFalse(Policy.grantMatches(chatGuest, 'guest:chat:discord_g7:43'), 'another person in the same binding stays out')
    }).pipe(Effect.provide(database)),
  )
})
