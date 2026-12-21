import { assert, describe, it } from '@effect/vitest'
import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { type NotificationRecipient, notificationsAudience, type RouteRequest } from '@notrecode/runtime-contracts/notifications'
import { Effect } from 'effect'
import { membersAdd, membersRemove, orgsCreate, threadsShare, threadsUnshare } from '../src/contracts.ts'
import { audienceLimit, MembershipAudience } from '../src/notification-audience.ts'
import type { Snapshot, ThreadFacts } from '../src/policy.ts'
import { alice, createThread, database, membersKernel, root } from './harness.ts'

/** An organization-free snapshot: nobody is a member, nothing is shared or private yet. */
const empty: Snapshot = { orgs: [], memberships: [], roles: [], projects: [], threads: new Map() }

const thread: ThreadFacts = { id: 't1', project: null, createdBy: 'alice' }

const recipients = (ids: ReadonlyArray<string>): ReadonlyArray<NotificationRecipient> => ids.map(id => ({ id, kind: 'human', installation: null }))

const request = (audience: RouteRequest['audience']): RouteRequest => ({
  audience,
  kind: 'threads.mention',
  severity: 'blocking',
  subject: { kind: 'thread', id: 't1' },
})

describe('members notification audience', () => {
  it('owners are the configured owners and each organization’s owner, never a project-scoped owner grant', () => {
    const snapshot: Snapshot = {
      ...empty,
      orgs: [
        { id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 1 },
        { id: 'beta', name: 'Beta', isDefault: false, createdBy: 'carol', createdAt: 2 },
      ],
      memberships: [
        { org: 'acme', participant: 'carol', name: null, source: 'token', role: 'owner', project: null, reportsTo: null, addedBy: 'root', addedAt: 1 },
        { org: 'acme', participant: 'alice', name: null, source: 'token', role: 'member', project: null, reportsTo: null, addedBy: 'root', addedAt: 1 },
        { org: 'beta', participant: 'dave', name: null, source: 'token', role: 'owner', project: null, reportsTo: null, addedBy: 'carol', addedAt: 2 },
        // Owner of one project only: a role in that project, not an owner of the installation.
        { org: 'beta', participant: 'bob', name: null, source: 'token', role: 'owner', project: 'p1', reportsTo: null, addedBy: 'carol', addedAt: 2 },
      ],
    }
    assert.deepStrictEqual(MembershipAudience.owners({ snapshot, installationOwners: new Set(['root']) }), ['carol', 'dave', 'root'])
  })

  it('no configured owner and no organization owner resolves to nobody, never to `local`', () => {
    assert.deepStrictEqual(MembershipAudience.owners({ snapshot: empty, installationOwners: new Set() }), [])
  })

  it('a thread audience is its creator, its `read` grants and the organization’s readers, minus a revoked grant and the author', () => {
    const snapshot: Snapshot = {
      ...empty,
      orgs: [{ id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 1 }],
      memberships: [
        { org: 'acme', participant: 'alice', name: null, source: 'token', role: 'member', project: null, reportsTo: null, addedBy: 'root', addedAt: 1 },
        { org: 'acme', participant: 'bob', name: null, source: 'token', role: 'viewer', project: null, reportsTo: null, addedBy: 'root', addedAt: 1 },
        { org: 'acme', participant: 'carol', name: null, source: 'token', role: 'admin', project: null, reportsTo: null, addedBy: 'root', addedAt: 1 },
        // `dave` was never a member: only his grant on the thread lets him read it.
        { org: 'acme', participant: 'dave', name: null, source: 'token', role: 'viewer', project: null, reportsTo: null, addedBy: 'root', addedAt: 1 },
      ],
      threads: new Map([
        [
          't1',
          {
            visibility: 'private',
            grants: [
              { participant: 'dave', rights: ['read'], grantedBy: 'alice', at: 1 },
              // A revoked share is recorded by its absence: `threads.unshare` removes the row.
            ],
          },
        ],
      ]),
    }
    const options = { snapshot, installationOwners: new Set(['root']), defaultVisibility: 'shared' as const, thread, except: undefined }
    // Private: the creator, an admin, an installation owner and the explicit grant read it; `bob` is a viewer with no grant.
    assert.deepStrictEqual(MembershipAudience.thread(options), ['alice', 'carol', 'dave', 'root'])
    // Private, and a removed membership takes its reader out at once.
    const revoked: Snapshot = { ...snapshot, memberships: snapshot.memberships.filter(row => row.participant !== 'carol') }
    assert.deepStrictEqual(MembershipAudience.thread({ ...options, snapshot: revoked }), ['alice', 'dave', 'root'])
    // A guest joiner has no inbox to read, whatever its grant says.
    const withGuest: Snapshot = {
      ...snapshot,
      threads: new Map([
        [
          't1',
          {
            visibility: 'private',
            grants: [...(snapshot.threads.get('t1')?.grants ?? []), { participant: 'guest:inv1:1', rights: ['read'], grantedBy: 'alice', at: 1 }],
          },
        ],
      ]),
    }
    assert.deepStrictEqual(MembershipAudience.thread({ ...options, snapshot: withGuest }), ['alice', 'carol', 'dave', 'root'])
    // The author is left out on request.
    assert.deepStrictEqual(MembershipAudience.thread({ ...options, except: 'alice' }), ['carol', 'dave', 'root'])
  })

  it('a shared thread reaches every member of its organization, and a private one keeps only its grants', () => {
    const snapshot: Snapshot = {
      ...empty,
      orgs: [{ id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 1 }],
      memberships: [
        { org: 'acme', participant: 'alice', name: null, source: 'token', role: 'member', project: null, reportsTo: null, addedBy: 'root', addedAt: 1 },
        { org: 'acme', participant: 'bob', name: null, source: 'token', role: 'viewer', project: null, reportsTo: null, addedBy: 'root', addedAt: 1 },
      ],
    }
    const options = { snapshot, installationOwners: new Set<string>(), defaultVisibility: 'shared' as const, thread, except: undefined }
    assert.deepStrictEqual(MembershipAudience.thread(options), ['alice', 'bob'])
    assert.deepStrictEqual(MembershipAudience.thread({ ...options, defaultVisibility: 'private' }), ['alice'])
  })

  it('an approval asks only its eligible deciders: the creator, the starter and shares that may approve, never a viewer or a bystander', () => {
    const member = (participant: string, role: string) =>
      ({ org: 'acme', participant, name: null, source: 'token', role, project: null, reportsTo: null, addedBy: 'root', addedAt: 1 }) as const
    const snapshot: Snapshot = {
      ...empty,
      orgs: [{ id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 1 }],
      // `dave` is a member with no stake in the thread; `erin` a viewer; `root` owns the installation.
      memberships: [member('alice', 'member'), member('bob', 'member'), member('carol', 'viewer'), member('dave', 'member'), member('erin', 'viewer')],
      threads: new Map([
        [
          't1',
          {
            visibility: 'shared',
            grants: [
              { participant: 'bob', rights: ['read', 'queue', 'approve'], grantedBy: 'alice', at: 1 },
              { participant: 'carol', rights: ['read', 'comment'], grantedBy: 'alice', at: 1 },
              { participant: 'guest:inv1:*', rights: ['read', 'approve'], grantedBy: 'alice', at: 1 },
            ],
          },
        ],
      ]),
    }
    const options = { snapshot, installationOwners: new Set(['root']), defaultVisibility: 'shared' as const, thread, starter: undefined }
    assert.deepStrictEqual(MembershipAudience.deciders(options), ['alice', 'bob'])
    // A member's own turn asks them too; a viewer's turn asks nobody new, since a viewer cannot approve.
    assert.deepStrictEqual(MembershipAudience.deciders({ ...options, starter: 'dave' }), ['alice', 'bob', 'dave'])
    assert.deepStrictEqual(MembershipAudience.deciders({ ...options, starter: 'erin' }), ['alice', 'bob'])
    // A share whose approve right was taken stops asking at once.
    const narrowed: Snapshot = {
      ...snapshot,
      threads: new Map([['t1', { visibility: 'shared', grants: [{ participant: 'bob', rights: ['read'], grantedBy: 'alice', at: 1 }] }]]),
    }
    assert.deepStrictEqual(MembershipAudience.deciders({ ...options, snapshot: narrowed }), ['alice'])
  })

  it('a thread’s managers are its readers who hold `manage`: the creator, an admin, an owner and a `manage` share, never a reader or a guest (M63)', () => {
    const snapshot: Snapshot = {
      ...empty,
      orgs: [{ id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 1 }],
      memberships: [
        { org: 'acme', participant: 'alice', name: null, source: 'token', role: 'member', project: null, reportsTo: null, addedBy: 'root', addedAt: 1 },
        { org: 'acme', participant: 'bob', name: null, source: 'token', role: 'viewer', project: null, reportsTo: null, addedBy: 'root', addedAt: 1 },
        { org: 'acme', participant: 'carol', name: null, source: 'token', role: 'admin', project: null, reportsTo: null, addedBy: 'root', addedAt: 1 },
        { org: 'acme', participant: 'sam', name: null, source: 'token', role: 'viewer', project: null, reportsTo: null, addedBy: 'root', addedAt: 1 },
      ],
      threads: new Map([
        [
          't1',
          {
            visibility: 'private',
            grants: [
              { participant: 'sam', rights: ['read', 'manage'], grantedBy: 'alice', at: 1 },
              { participant: 'bob', rights: ['read'], grantedBy: 'alice', at: 1 },
              { participant: 'guest:g1', rights: ['read', 'manage'], grantedBy: 'alice', at: 1 },
            ],
          },
        ],
      ]),
    }
    const options = { snapshot, installationOwners: new Set(['root']), defaultVisibility: 'shared' as const, thread }
    assert.deepStrictEqual(MembershipAudience.managers(options), ['alice', 'carol', 'root', 'sam'])
    // Unshared, `sam` stops hearing of the next request at once.
    const unshared: Snapshot = { ...snapshot, threads: new Map([['t1', { visibility: 'private', grants: [] }]]) }
    assert.deepStrictEqual(MembershipAudience.managers({ ...options, snapshot: unshared }), ['alice', 'carol', 'root'])
  })

  it('a fan-out wider than the installation routes is refused, not truncated', () => {
    const at = (count: number) => recipients(Array.from({ length: count }, (_value, index) => `p${index}`))
    assert.isFalse(MembershipAudience.overflow(at(audienceLimit)))
    assert.isTrue(MembershipAudience.overflow(at(audienceLimit + 1)))
  })

  it.effect('the operation resolves an Owner audience from live membership and names the recipient of this installation', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'carol', role: 'owner' }).pipe(withInvocation(root))
      const owners = yield* kernel.invoke(notificationsAudience, request({ _tag: 'Owner' })).pipe(withInvocation(root))
      assert.deepStrictEqual(
        owners.map(owner => owner.id),
        ['carol', 'root'],
      )
      assert.deepStrictEqual(owners[0], { id: 'carol', kind: 'human', installation: null })
      // A plain member hears nothing about the owner's audience.
      assert.notInclude(
        owners.map(owner => owner.id),
        'alice',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('a Thread audience follows the share at publish time: a removed member and an unshared grantee are left out', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'viewer' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'dave', role: 'viewer' }).pipe(withInvocation(root))
      const created = yield* createThread(kernel, alice)
      yield* kernel.invoke(threadsShare, { thread: created.id, with: 'dave' }).pipe(withInvocation(alice))
      const audience = request({ _tag: 'Thread', thread: created.id })
      const shared = yield* kernel.invoke(notificationsAudience, audience).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        shared.map(reader => reader.id),
        ['alice', 'bob', 'dave', 'root'],
      )
      // The thread's creator and every reader, minus the author when the event names one.
      const withoutAuthor = yield* kernel
        .invoke(notificationsAudience, request({ _tag: 'Thread', thread: created.id, except: 'alice' }))
        .pipe(withInvocation(alice))
      assert.notInclude(
        withoutAuthor.map(reader => reader.id),
        'alice',
      )
      yield* kernel.invoke(membersRemove, { org: 'acme', participant: 'bob', confirm: true }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsUnshare, { thread: created.id, with: 'dave' }).pipe(withInvocation(alice))
      // A member revoked and a grant withdrawn still leave the thread shared, so the remaining members keep reading it.
      const narrowed = yield* kernel.invoke(notificationsAudience, audience).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        narrowed.map(reader => reader.id),
        ['alice', 'dave', 'root'],
      )
      // Made private again: only its creator, its grants and the installation owner read it.
      yield* kernel.invoke(threadsUnshare, { thread: created.id }).pipe(withInvocation(alice))
      const closed = yield* kernel.invoke(notificationsAudience, audience).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        closed.map(reader => reader.id),
        ['alice', 'root'],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('the Team audience passes on: membership never guesses a roster it does not own', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      const refused = yield* Effect.flip(kernel.invoke(notificationsAudience, request({ _tag: 'Team', team: 'notre://key/team/1' })).pipe(withInvocation(root)))
      if (refused._tag !== 'NotificationAudienceUnsupported') return assert.fail('expected an unsupported audience')
      assert.strictEqual(refused.audience, 'Team')
      assert.include(refused.message, 'no loaded plugin decides the Team audience', 'membership passed it on, and nothing here decides it')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a transport caller cannot enumerate a notification audience, and the refusal names the recovery', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      const refused = yield* Effect.flip(
        kernel
          .invoke(notificationsAudience, request({ _tag: 'Owner' }))
          .pipe(withInvocation(root), Effect.provideService(CallerGrant, new Set(['notifications.audience']))),
      )
      if (refused._tag !== 'NotificationAudienceUnsupported') return assert.fail('expected an unsupported audience')
      assert.include(refused.message, 'transport caller')
      assert.include(refused.hint, 'in-process')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a Caller audience behind a plugin’s service names the person it acts for, at their own installation', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      const remoteAlice = { id: 'alice', kind: 'human', installation: 'peer-x' } as const
      const callerOf = (participant: Participant) =>
        kernel.invoke(notificationsAudience, request({ _tag: 'Caller' })).pipe(withInvocation({ participant, scope: {}, correlationId: 'caller-audience' }))

      // A person another installation vouches for, calling directly: the notice is theirs, there.
      assert.deepStrictEqual(yield* callerOf(remoteAlice), [{ id: 'alice', kind: 'human', installation: 'peer-x' }])
      // An isolated plugin publishes as its own service on behalf of that same caller (M73): still that person, never
      // this installation's own `alice`, who would otherwise read a notice raised for someone else.
      assert.deepStrictEqual(yield* callerOf({ id: 'chime', kind: 'service', onBehalfOf: remoteAlice }), [
        { id: 'alice', kind: 'human', installation: 'peer-x' },
      ])
      // For a person of this installation it stays this installation's.
      assert.deepStrictEqual(yield* callerOf({ id: 'chime', kind: 'service', onBehalfOf: { id: 'alice', kind: 'human' } }), [
        { id: 'alice', kind: 'human', installation: null },
      ])
    }).pipe(Effect.provide(database)),
  )

  it.effect('a thread id from another installation resolves to nobody here, with the recovery path', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      const refused = yield* Effect.flip(
        kernel.invoke(notificationsAudience, request({ _tag: 'Thread', thread: 'someone-elses-thread' })).pipe(withInvocation(root)),
      )
      if (refused._tag !== 'NotificationAudienceUnsupported') return assert.fail('expected an unsupported audience')
      assert.include(refused.message, 'no thread someone-elses-thread here')
    }).pipe(Effect.provide(database)),
  )
})
