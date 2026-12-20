import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { messagesList } from '@notrecode/threads/contracts'
import { Effect, Exit } from 'effect'
import {
  membersAdd,
  membersMe,
  membersRemove,
  membersRequest,
  membersRequests,
  orgsCreate,
  orgsGet,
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
})
