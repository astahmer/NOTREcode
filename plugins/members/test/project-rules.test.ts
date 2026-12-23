import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { notificationsAudience } from '@notrecode/runtime-contracts/notifications'
import { messagesList, threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { Effect, Exit, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import {
  membersAdd,
  orgsCreate,
  orgsList,
  orgsProjectsAdd,
  orgsRulesList,
  orgsRulesRemove,
  orgsRulesSet,
  threadsAccess,
  threadsKeepPrivate,
  threadsRuleShared,
  threadsShare,
} from '../src/contracts.ts'
import { alice, bob, carol, database, membersKernel, root, send } from './harness.ts'

/**
 * Project rules (multiplayer D70–D74): `acme` owns project `api` (alice is a member); `backend` is a team bob and carol
 * belong to, with no say in `api`. A rule shares each new `api` thread with `backend`, once, never more than commenter.
 */
const teams = Effect.gen(function* () {
  const kernel = yield* membersKernel()
  yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
  yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'api' }).pipe(withInvocation(root))
  yield* kernel.invoke(orgsCreate, { id: 'backend', name: 'Backend' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'backend', participant: 'bob', role: 'member' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'backend', participant: 'carol', role: 'member' }).pipe(withInvocation(root))

  return kernel
})

const reasonOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return assert.fail('expected a refusal')
  return JSON.stringify(exit.cause)
}

const agentFor = (person: typeof alice) => ({ ...person, participant: { id: 'agent-1', kind: 'agent' as const, onBehalfOf: person.participant } })

describe('project rules', () => {
  it.effect('a rule shares a new thread of its project once, at its role, and says where the access comes from', () =>
    Effect.gen(function* () {
      const kernel = yield* teams
      yield* TestClock.setTime(1_000)
      const rule = yield* kernel.invoke(orgsRulesSet, { org: 'backend', project: 'api', role: 'viewer', confirm: true }).pipe(withInvocation(root))
      assert.deepInclude(rule, { org: 'backend', project: 'api', role: 'viewer', setBy: 'root' })
      yield* TestClock.adjust(1_000)
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Fix login', project: 'api' }).pipe(withInvocation(alice))
      yield* send(kernel, thread.id, alice, 'plan')
      // bob is not in acme: only the rule's grant lets him read, and viewer never sends.
      assert.lengthOf((yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(bob))).messages, 1)
      assert.include(reasonOf(yield* Effect.exit(send(kernel, thread.id, bob, 'can I?'))), 'messages.send')
      const listed = yield* kernel.invoke(threadsList, {}).pipe(withInvocation(bob))
      assert.include(
        listed.threads.map(each => each.id),
        thread.id,
      )
      const access = yield* kernel.invoke(threadsAccess, { thread: thread.id }).pipe(withInvocation(bob))
      assert.deepStrictEqual(access.rights, ['read'])
      assert.deepInclude(access.grants[0], { participant: 'org:backend', rights: ['read'], via: 'project-rule' })
      assert.deepInclude(access.entries ?? [], { subject: 'alice', rights: ['read', 'comment', 'queue', 'steer', 'approve', 'manage'], source: 'owner' })
      assert.deepInclude(access.entries ?? [], { subject: 'org:backend', rights: ['read'], source: 'project-rule', org: 'backend', name: 'Backend' })
      assert.deepInclude(access.entries ?? [], { subject: 'org:acme', rights: ['read'], source: 'organization', org: 'acme', name: 'Acme' })
      // A direct grant and an invitation say so too.
      yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'dave', rights: ['read'] }).pipe(withInvocation(alice))
      yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'guest:abc:*', rights: ['read'] }).pipe(withInvocation(alice))
      const sourced = yield* kernel.invoke(threadsAccess, { thread: thread.id }).pipe(withInvocation(alice))
      assert.deepInclude(sourced.entries ?? [], { subject: 'dave', rights: ['read'], source: 'grant' })
      assert.deepInclude(sourced.entries ?? [], { subject: 'guest:abc:*', rights: ['read'], source: 'invitation' })
      // The notification audience of the thread reaches the team.
      const readers = yield* kernel
        .invoke(notificationsAudience, {
          audience: { _tag: 'Thread', thread: thread.id },
          kind: 'threads.mention',
          severity: 'blocking',
          subject: { kind: 'thread', id: thread.id },
        })
        .pipe(withInvocation(alice))
      assert.includeMembers(
        readers.map(reader => reader.id),
        ['bob', 'carol'],
      )
      // Another thread of another project gets nothing.
      const other = yield* kernel.invoke(threadsCreate, { title: 'Elsewhere', project: 'web' }).pipe(withInvocation(alice))
      assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(messagesList, { thread: other.id }).pipe(withInvocation(bob)))))
    }).pipe(Effect.provide(database)),
  )

  it.effect('a rule is never retroactive: a thread created before it keeps its access', () =>
    Effect.gen(function* () {
      const kernel = yield* teams
      yield* TestClock.setTime(1_000)
      const before = yield* kernel.invoke(threadsCreate, { title: 'Old', project: 'api' }).pipe(withInvocation(alice))
      yield* TestClock.adjust(1_000)
      yield* kernel.invoke(orgsRulesSet, { org: 'backend', project: 'api', role: 'commenter', confirm: true }).pipe(withInvocation(root))
      const refused = yield* Effect.exit(kernel.invoke(messagesList, { thread: before.id }).pipe(withInvocation(bob)))
      assert.isTrue(Exit.isFailure(refused), 'an existing thread was shared by a rule set after it')
      const access = yield* kernel.invoke(threadsAccess, { thread: before.id }).pipe(withInvocation(alice))
      assert.lengthOf(access.grants, 0)
      // Sending to it later does not apply the rule either.
      yield* send(kernel, before.id, alice, 'still mine')
      assert.lengthOf((yield* kernel.invoke(threadsAccess, { thread: before.id }).pipe(withInvocation(alice))).grants, 0)
    }).pipe(Effect.provide(database)),
  )

  it.effect('Keep private removes the rule’s grant, and the choice sticks', () =>
    Effect.gen(function* () {
      const kernel = yield* teams
      yield* kernel.invoke(orgsRulesSet, { org: 'backend', project: 'api', role: 'viewer', confirm: true }).pipe(withInvocation(root))
      yield* TestClock.adjust(1_000)
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Secret', project: 'api' }).pipe(withInvocation(alice))
      // Only someone who manages the thread keeps it private.
      assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(threadsKeepPrivate, { thread: thread.id }).pipe(withInvocation(bob)))))
      const agent = yield* Effect.exit(kernel.invoke(threadsKeepPrivate, { thread: thread.id }).pipe(withInvocation(agentFor(alice))))
      assert.isTrue(Exit.isFailure(agent), 'an agent kept a thread private')
      const kept = yield* kernel.invoke(threadsKeepPrivate, { thread: thread.id }).pipe(withInvocation(alice))
      assert.lengthOf(kept.grants, 0)
      assert.strictEqual(kept.visibility, 'private')
      assert.isTrue(kept.keptPrivate)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(bob)))))
      // Setting the rule again, or a second rule, does not bring it back.
      yield* kernel.invoke(orgsRulesSet, { org: 'backend', project: 'api', role: 'commenter', confirm: true }).pipe(withInvocation(root))
      yield* send(kernel, thread.id, alice, 'still private')
      const after = yield* kernel.invoke(threadsAccess, { thread: thread.id }).pipe(withInvocation(alice))
      assert.lengthOf(after.grants, 0)
      assert.isTrue(after.keptPrivate)
    }).pipe(Effect.provide(database)),
  )

  it.effect('one read names every thread a rule shared, for those who may read it, and forgets one kept private', () =>
    Effect.gen(function* () {
      const kernel = yield* teams
      const shared = (who: typeof alice) => kernel.invoke(threadsRuleShared, {}).pipe(withInvocation(who))
      yield* kernel.invoke(threadsCreate, { title: 'Before the rule', project: 'api' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* shared(alice), [])
      yield* kernel.invoke(orgsRulesSet, { org: 'backend', project: 'api', role: 'viewer', confirm: true }).pipe(withInvocation(root))
      yield* TestClock.adjust(1_000)
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Fix login', project: 'api' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* shared(alice), [{ thread: thread.id, teams: ['Backend'] }])
      assert.deepStrictEqual(yield* shared(bob), [{ thread: thread.id, teams: ['Backend'] }])
      yield* kernel.invoke(orgsCreate, { id: 'other', name: 'Other' }).pipe(withInvocation(root))
      const outsider = { ...bob, participant: { ...bob.participant, id: 'mallory' } }
      yield* kernel.invoke(membersAdd, { org: 'other', participant: 'mallory', role: 'member' }).pipe(withInvocation(root))
      assert.deepStrictEqual(yield* shared(outsider), [])

      yield* kernel.invoke(threadsKeepPrivate, { thread: thread.id }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* shared(alice), [])
    }).pipe(Effect.provide(database)),
  )

  it.effect('a rule never grants more than commenter, and only an admin of the project’s organization sets one', () =>
    Effect.gen(function* () {
      const kernel = yield* teams
      const decode = Schema.decodeUnknownExit(orgsRulesSet.input)
      assert.isTrue(Exit.isFailure(decode({ org: 'backend', project: 'api', role: 'member', confirm: true })), 'a rule granted member')
      assert.isTrue(Exit.isFailure(decode({ org: 'backend', project: 'api', role: 'viewer' })), 'a rule was set without confirmation')
      // alice is a member of acme, not an admin.
      const member = yield* Effect.exit(
        kernel.invoke(orgsRulesSet, { org: 'backend', project: 'api', role: 'viewer', confirm: true }).pipe(withInvocation(alice)),
      )
      assert.include(reasonOf(member), 'forbidden')
      // bob administers nothing in acme; being in the target org is not enough.
      const target = yield* Effect.exit(
        kernel.invoke(orgsRulesSet, { org: 'backend', project: 'api', role: 'viewer', confirm: true }).pipe(withInvocation(bob)),
      )
      assert.include(reasonOf(target), 'forbidden')
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'carol', role: 'admin' }).pipe(withInvocation(root))
      const agent = yield* Effect.exit(
        kernel.invoke(orgsRulesSet, { org: 'backend', project: 'api', role: 'viewer', confirm: true }).pipe(withInvocation(agentFor(carol))),
      )
      assert.isTrue(Exit.isFailure(agent), 'an agent set a rule for its admin')
      const unknown = yield* Effect.exit(
        kernel.invoke(orgsRulesSet, { org: 'nope', project: 'api', role: 'viewer', confirm: true }).pipe(withInvocation(carol)),
      )
      assert.include(reasonOf(unknown), 'not-found')
      yield* kernel.invoke(orgsRulesSet, { org: 'backend', project: 'api', role: 'commenter', confirm: true }).pipe(withInvocation(carol))
      // The target team sees the rule that shares with it; alice sees her organization's.
      assert.lengthOf((yield* kernel.invoke(orgsRulesList, {}).pipe(withInvocation(bob))).rules, 1)
      assert.lengthOf((yield* kernel.invoke(orgsRulesList, { project: 'api' }).pipe(withInvocation(alice))).rules, 1)
      assert.include(
        reasonOf(yield* Effect.exit(kernel.invoke(orgsRulesRemove, { org: 'backend', project: 'api', confirm: true }).pipe(withInvocation(bob)))),
        'forbidden',
      )
      const removed = yield* kernel.invoke(orgsRulesRemove, { org: 'backend', project: 'api', confirm: true }).pipe(withInvocation(carol))
      assert.isTrue(removed.removed)
      assert.lengthOf((yield* kernel.invoke(orgsRulesList, {}).pipe(withInvocation(root))).rules, 0)
      // A thread created after the removal is not shared.
      const thread = yield* kernel.invoke(threadsCreate, { title: 'After', project: 'api' }).pipe(withInvocation(alice))
      assert.lengthOf((yield* kernel.invoke(threadsAccess, { thread: thread.id }).pipe(withInvocation(alice))).grants, 0)
    }).pipe(Effect.provide(database)),
  )

  it.effect('sharing with a team by hand is capped at commenter and names a team the sharer belongs to', () =>
    Effect.gen(function* () {
      const kernel = yield* teams
      yield* kernel.invoke(membersAdd, { org: 'backend', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Review', project: 'api' }).pipe(withInvocation(alice))
      const shared = yield* kernel
        .invoke(threadsShare, { thread: thread.id, with: 'org:backend', rights: ['read', 'comment', 'queue'] })
        .pipe(withInvocation(alice))
      assert.deepInclude(shared.grants[0], { participant: 'org:backend', rights: ['read', 'comment'] })
      assert.deepInclude(shared.entries ?? [], { subject: 'org:backend', rights: ['read', 'comment'], source: 'grant', org: 'backend', name: 'Backend' })
      assert.include(reasonOf(yield* Effect.exit(send(kernel, thread.id, bob, 'can I?'))), 'messages.send')
      const unknown = yield* Effect.exit(kernel.invoke(threadsShare, { thread: thread.id, with: 'org:nope' }).pipe(withInvocation(alice)))
      assert.include(reasonOf(unknown), 'not-found')
      yield* kernel.invoke(orgsCreate, { id: 'sales', name: 'Sales' }).pipe(withInvocation(root))
      const foreign = yield* Effect.exit(kernel.invoke(threadsShare, { thread: thread.id, with: 'org:sales' }).pipe(withInvocation(alice)))
      assert.include(reasonOf(foreign), 'forbidden')
      // The list of organizations says how many members each has (root, bob, carol, alice), for the Share sheet's suggestions.
      const orgs = yield* kernel.invoke(orgsList, {}).pipe(withInvocation(alice))
      assert.deepInclude(
        orgs.orgs.map(org => ({ id: org.id, members: org.members })),
        { id: 'backend', members: 4 },
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('removing a rule keeps the grants it already gave, and stops sharing the threads that come after', () =>
    Effect.gen(function* () {
      const kernel = yield* teams
      yield* kernel.invoke(orgsRulesSet, { org: 'backend', project: 'api', role: 'commenter', confirm: true }).pipe(withInvocation(root))
      yield* TestClock.adjust(1_000)
      const shared = yield* kernel.invoke(threadsCreate, { title: 'Shared', project: 'api' }).pipe(withInvocation(alice))
      yield* kernel.invoke(orgsRulesRemove, { org: 'backend', project: 'api', confirm: true }).pipe(withInvocation(root))
      // Nothing retroactive either way: the thread the rule shared stays shared until someone takes it back by hand.
      const kept = yield* kernel.invoke(threadsAccess, { thread: shared.id }).pipe(withInvocation(bob))
      assert.deepStrictEqual(kept.rights, ['read', 'comment'])
      yield* TestClock.adjust(1_000)
      const after = yield* kernel.invoke(threadsCreate, { title: 'After', project: 'api' }).pipe(withInvocation(alice))
      assert.lengthOf((yield* kernel.invoke(threadsAccess, { thread: after.id }).pipe(withInvocation(alice))).grants, 0)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(messagesList, { thread: after.id }).pipe(withInvocation(bob)))))
    }).pipe(Effect.provide(database)),
  )

  it.effect('a team grant never reaches a guest, even one named like a member of the team', () =>
    Effect.gen(function* () {
      const kernel = yield* teams
      const guest = { ...bob, participant: { id: 'guest:inv_a:1', kind: 'human' as const } }
      // Whether or not an owner can list a guest session in a team, the team's grant never expands to it.
      yield* Effect.exit(kernel.invoke(membersAdd, { org: 'backend', participant: 'guest:inv_a:1', role: 'member' }).pipe(withInvocation(root)))
      yield* kernel.invoke(orgsRulesSet, { org: 'backend', project: 'api', role: 'commenter', confirm: true }).pipe(withInvocation(root))
      yield* TestClock.adjust(1_000)
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Team only', project: 'api' }).pipe(withInvocation(alice))
      assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(guest)))))
      assert.isTrue(Exit.isFailure(yield* Effect.exit(send(kernel, thread.id, guest, 'let me in'))))
      const listed = yield* Effect.exit(kernel.invoke(threadsList, {}).pipe(withInvocation(guest)))
      if (Exit.isSuccess(listed))
        assert.notInclude(
          listed.value.threads.map(each => each.id),
          thread.id,
        )
    }).pipe(Effect.provide(database)),
  )

  it.effect('with no organization a thread in a project creates no membership table', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      const sql = yield* SqlClient.SqlClient
      yield* kernel.invoke(threadsCreate, { title: 'Solo', project: 'api' }).pipe(withInvocation(alice))
      assert.lengthOf(yield* sql`SELECT name FROM sqlite_master WHERE name LIKE 'members_%'`, 0)
    }).pipe(Effect.provide(database)),
  )
})
