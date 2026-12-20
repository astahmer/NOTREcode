import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { messagesList } from '@notrecode/threads/contracts'
import { Effect, Exit } from 'effect'
import {
  membersAdd,
  membersCandidates,
  membersMe,
  membersRemove,
  membersRequest,
  membersRequests,
  orgsCreate,
  orgsGet,
  orgsHiringSet,
  orgsList,
  orgsRemove,
  orgsTeamsForget,
  orgsTeamsRecord,
} from '../src/contracts.ts'
import { alice, bob, createThread, database, membersKernel, root, send } from './harness.ts'

/** A team the team plugin records (M39, D104): this installation's person owns it, a peer installation is a member. */
const alpha = {
  org: 'team-alpha',
  team: 'notre://did:key:zOwner/team/alpha',
  name: 'Alpha',
  members: [
    { participant: 'alice', name: 'Alice', role: 'owner' as const, source: 'local' as const },
    { participant: 'did:key:zPeer', name: 'Pat', role: 'member' as const, source: 'peer' as const },
  ],
}

const failed = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? assert.fail('expected a refusal') : JSON.stringify(exit.cause))

describe('a team recorded as an organization (M39, D104)', () => {
  it.effect('is listed with its members, and never turns membership on', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsTeamsRecord, alpha).pipe(withInvocation(alice))
      const listed = yield* kernel.invoke(orgsList, {}).pipe(withInvocation(alice))
      assert.strictEqual(listed.enforced, false)
      assert.deepStrictEqual(
        listed.orgs.map(org => ({ id: org.id, name: org.name, team: org.team, isDefault: org.isDefault, members: org.members })),
        [{ id: 'team-alpha', name: 'Alpha', team: alpha.team, isDefault: false, members: 2 }],
      )
      const got = yield* kernel.invoke(orgsGet, { org: 'team-alpha' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        got.members.map(row => [row.participant, row.role, row.source]),
        [
          ['alice', 'owner', 'local'],
          ['did:key:zPeer', 'member', 'peer'],
        ],
      )
      // Nobody outside the team is refused anything the installation allowed before.
      const thread = yield* createThread(kernel, bob)
      yield* send(kernel, thread.id, bob)
      assert.lengthOf((yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(root))).messages, 1)
      assert.deepInclude(yield* kernel.invoke(membersMe, {}).pipe(withInvocation(bob)), { enforced: false })
    }).pipe(Effect.provide(database)),
  )

  it.effect('a second record replaces its members with the new roster', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsTeamsRecord, alpha).pipe(withInvocation(alice))
      yield* kernel
        .invoke(orgsTeamsRecord, { ...alpha, name: 'Alpha team', members: [alpha.members[0]!, { ...alpha.members[1]!, participant: 'did:key:zOther' }] })
        .pipe(withInvocation(alice))
      const got = yield* kernel.invoke(orgsGet, { org: 'team-alpha' }).pipe(withInvocation(alice))
      assert.strictEqual(got.org.name, 'Alpha team')
      assert.deepStrictEqual(
        got.members.map(row => row.participant),
        ['alice', 'did:key:zOther'],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('the first organization people make is still the default one, and turns membership on', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsTeamsRecord, alpha).pipe(withInvocation(alice))
      const acme = yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      assert.isTrue(acme.isDefault)
      assert.isTrue((yield* kernel.invoke(orgsList, {}).pipe(withInvocation(root))).enforced)
      // Owning a team's organization is not a right to make organizations here.
      const refused = yield* kernel.invoke(orgsCreate, { id: 'other' }).pipe(withInvocation(alice), Effect.exit)
      assert.include(failed(refused), 'may not create organizations')
    }).pipe(Effect.provide(database)),
  )

  it.effect('its members are changed with the team, never here', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsTeamsRecord, alpha).pipe(withInvocation(alice))
      assert.include(
        failed(yield* kernel.invoke(membersAdd, { org: 'team-alpha', participant: 'bob', role: 'member' }).pipe(withInvocation(root), Effect.exit)),
        'is a team',
      )
      assert.include(
        failed(yield* kernel.invoke(membersRemove, { org: 'team-alpha', participant: 'alice', confirm: true }).pipe(withInvocation(alice), Effect.exit)),
        'is a team',
      )
      assert.include(failed(yield* kernel.invoke(orgsRemove, { org: 'team-alpha', confirm: true }).pipe(withInvocation(root), Effect.exit)), 'is a team')
    }).pipe(Effect.provide(database)),
  )

  it.effect('nobody asks to join it here: the request would wait for an answer nobody here can give', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsTeamsRecord, alpha).pipe(withInvocation(alice))
      assert.include(failed(yield* kernel.invoke(membersRequest, { org: 'team-alpha' }).pipe(withInvocation(bob), Effect.exit)), 'notre team join')
      assert.lengthOf(yield* kernel.invoke(membersRequests, { org: 'team-alpha' }).pipe(withInvocation(root)), 0)
    }).pipe(Effect.provide(database)),
  )

  it.effect('an organization people made is never taken over or forgotten as a team', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsCreate, { id: 'team-alpha', name: 'Ours' }).pipe(withInvocation(root))
      const recorded = yield* kernel.invoke(orgsTeamsRecord, alpha).pipe(withInvocation(alice))
      assert.isFalse(recorded.recorded)
      assert.isFalse((yield* kernel.invoke(orgsTeamsForget, { org: 'team-alpha' }).pipe(withInvocation(alice))).removed)
      const got = yield* kernel.invoke(orgsGet, { org: 'team-alpha' }).pipe(withInvocation(root))
      assert.strictEqual(got.org.name, 'Ours')
      assert.isUndefined(got.org.team)
    }).pipe(Effect.provide(database)),
  )

  it.effect("another team's owner can never rewrite or forget a team's organization by naming its id", () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsTeamsRecord, alpha).pipe(withInvocation(alice))
      // The id comes from the last segment of the team id, which a team's owner picks: another owner can reuse it.
      const squatter = {
        ...alpha,
        team: 'notre://did:key:zMallory/team/alpha',
        name: 'Not alpha',
        members: [{ participant: 'did:key:zMallory', name: 'Mallory', role: 'owner' as const, source: 'peer' as const }],
      }
      assert.isFalse((yield* kernel.invoke(orgsTeamsRecord, squatter).pipe(withInvocation(alice))).recorded)
      assert.isFalse((yield* kernel.invoke(orgsTeamsForget, { org: 'team-alpha', team: squatter.team }).pipe(withInvocation(alice))).removed)
      const got = yield* kernel.invoke(orgsGet, { org: 'team-alpha' }).pipe(withInvocation(alice))
      assert.strictEqual(got.org.name, 'Alpha')
      assert.deepStrictEqual(
        got.members.map(row => row.participant),
        ['alice', 'did:key:zPeer'],
      )
      assert.isTrue((yield* kernel.invoke(orgsTeamsForget, { org: 'team-alpha', team: alpha.team }).pipe(withInvocation(alice))).removed)
    }).pipe(Effect.provide(database)),
  )

  it.effect('forgetting a team removes its organization and its members', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsTeamsRecord, alpha).pipe(withInvocation(alice))
      assert.isTrue((yield* kernel.invoke(orgsTeamsForget, { org: 'team-alpha' }).pipe(withInvocation(alice))).removed)
      assert.lengthOf((yield* kernel.invoke(orgsList, {}).pipe(withInvocation(root))).orgs, 0)
    }).pipe(Effect.provide(database)),
  )
  it.effect('a role from a roster manages nothing here: neither candidates nor who hires into the organization (M43)', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      // Alice owns the team and Bob is its admin: the roster says so, and it says nothing about this installation.
      const roster = { ...alpha, members: [...alpha.members, { participant: 'bob', name: 'Bob', role: 'admin' as const, source: 'local' as const }] }
      yield* kernel.invoke(orgsTeamsRecord, roster).pipe(withInvocation(alice))
      for (const who of [alice, bob]) {
        assert.include(failed(yield* kernel.invoke(membersCandidates, {}).pipe(withInvocation(who), Effect.exit)), 'is not an owner or admin')
        assert.include(
          failed(yield* kernel.invoke(membersCandidates, { org: 'team-alpha' }).pipe(withInvocation(who), Effect.exit)),
          'is not an owner or admin',
        )
      }
      assert.include(
        failed(yield* kernel.invoke(orgsHiringSet, { org: 'team-alpha', policy: 'approval' }).pipe(withInvocation(alice), Effect.exit)),
        'is a team',
      )
      // The installation's owner is refused too: a team's organization hires nobody, so its hiring policy would mean nothing.
      assert.include(
        failed(yield* kernel.invoke(orgsHiringSet, { org: 'team-alpha', policy: 'approval' }).pipe(withInvocation(root), Effect.exit)),
        'is a team',
      )
      // The installation's owner still lists candidates, as before.
      assert.isTrue(Exit.isSuccess(yield* kernel.invoke(membersCandidates, {}).pipe(withInvocation(root), Effect.exit)))
    }).pipe(Effect.provide(database)),
  )

  it.effect('a team keeps the organization id it was first recorded under, whatever id a later record proposes (M43)', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      // Recorded before M43 under the bare segment; the team plugin now proposes an id that names the whole team.
      yield* kernel.invoke(orgsTeamsRecord, alpha).pipe(withInvocation(alice))
      const again = yield* kernel.invoke(orgsTeamsRecord, { ...alpha, org: 'team-alpha-0123456789ab', name: 'Alpha 2' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(again, { org: 'team-alpha', recorded: true })
      assert.deepStrictEqual(
        (yield* kernel.invoke(orgsList, {}).pipe(withInvocation(alice))).orgs.map(org => [org.id, org.name, org.team]),
        [['team-alpha', 'Alpha 2', alpha.team]],
      )
      // Forgetting names the team: its organization goes under whichever id it holds.
      const gone = yield* kernel.invoke(orgsTeamsForget, { org: 'team-alpha-0123456789ab', team: alpha.team }).pipe(withInvocation(alice))
      assert.deepStrictEqual(gone, { org: 'team-alpha', removed: true })
      assert.lengthOf((yield* kernel.invoke(orgsList, {}).pipe(withInvocation(root))).orgs, 0)
    }).pipe(Effect.provide(database)),
  )

  it.effect('two teams whose ids end alike are both recorded, each under its own id (M43)', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      const other = {
        ...alpha,
        org: 'team-alpha-fedcba987654',
        team: 'notre://did:key:zOther/team/alpha',
        name: 'Other alpha',
        members: [{ participant: 'did:key:zOther', name: 'Olga', role: 'owner' as const, source: 'peer' as const }],
      }
      yield* kernel.invoke(orgsTeamsRecord, { ...alpha, org: 'team-alpha-0123456789ab' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* kernel.invoke(orgsTeamsRecord, other).pipe(withInvocation(alice)), { org: other.org, recorded: true })
      assert.deepStrictEqual(
        (yield* kernel.invoke(orgsList, {}).pipe(withInvocation(root))).orgs.map(org => [org.id, org.team]),
        [
          ['team-alpha-0123456789ab', alpha.team],
          [other.org, other.team],
        ],
      )
    }).pipe(Effect.provide(database)),
  )
})
