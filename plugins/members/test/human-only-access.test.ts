import { assert, describe, it } from '@effect/vitest'
import { type InvokeError } from '@notrecode/kernel/errors'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'
import {
  membersAdd,
  membersDecide,
  membersInvitations,
  membersInvite,
  membersList,
  membersRemove,
  membersRequest,
  membersRequests,
  type MembersFailure,
  membersUpdate,
  orgsCreate,
  orgsGet,
  orgsJoinPolicyGet,
  orgsJoinPolicySet,
  orgsProjectsAdd,
  orgsProjectsRemove,
  orgsRolesList,
  orgsRolesRemove,
  orgsRolesSet,
} from '../src/contracts.ts'
import { database, membersKernel } from './harness.ts'

/**
 * Who changes who belongs to an organization is a person's decision. An agent turn — or an MCP client, or anything else
 * that is not the person at this machine — reaches these operations through `@default` and the tools list, so a
 * prompt-injected turn could otherwise add a member, grant `admin` or redefine a role with no confirmation. The rule is
 * the `trust.grant` one: a refusal, with the command the person runs instead.
 */

const person = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** The installation owner: `local` owns `acme`. */
const local = person('local')
const alice = person('alice')

/** An agent turn: the agent acts, and membership walks `onBehalfOf` to the person behind it. */
const agentFor = (onBehalfOf: Invocation['participant']): Invocation => ({
  participant: { id: 'agent:default', kind: 'agent', onBehalfOf },
  scope: {},
  correlationId: 'turn',
})

/** `local` creates `acme` and makes `bob` a viewer; `acme` asks an owner or admin to answer each join. */
const acme = Effect.gen(function* () {
  const kernel = yield* membersKernel({ owners: ['local'] })
  yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(local))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'viewer' }).pipe(withInvocation(local))

  return kernel
})

/** The refusal, checked to be `forbidden`: a membership write refuses an agent the way a guard does. */
const refused = <A>(exit: Effect.Effect<A, MembersFailure | InvokeError>): Effect.Effect<MembersFailure> =>
  Effect.match(exit, {
    onSuccess: value => assert.fail(`expected a membership refusal, the write went through: ${JSON.stringify(value)}`),
    onFailure: error => {
      if (error._tag !== 'MembersFailure') return assert.fail(`expected a membership refusal, got ${error._tag}`)
      assert.strictEqual(error.reason, 'forbidden', JSON.stringify(error))
      return error
    },
  })

describe('membership writes are a person’s decision', () => {
  it.effect('an agent acting for the owner cannot add a member, and the member list stays as it was', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const error = yield* refused(
        kernel.invoke(membersAdd, { org: 'acme', participant: 'mallory', role: 'owner' }).pipe(withInvocation(agentFor(local.participant))),
      )
      assert.include(error.message, 'agent:default')
      assert.include(error.hint, 'notre members add')
      const members = yield* kernel.invoke(membersList, { org: 'acme' }).pipe(withInvocation(local))
      assert.notInclude(
        members.map(row => row.participant),
        'mallory',
      )
      // The person at this machine is the one who may: the same call, in their own name, lands.
      const added = yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'mallory', role: 'owner' }).pipe(withInvocation(local))
      assert.deepInclude(added, { participant: 'mallory', role: 'owner' })
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent cannot raise a member to admin, while the person can', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const error = yield* refused(
        kernel.invoke(membersUpdate, { org: 'acme', participant: 'bob', role: 'admin' }).pipe(withInvocation(agentFor(local.participant))),
      )
      assert.include(error.hint, 'notre members update')
      const members = yield* kernel.invoke(membersList, { org: 'acme' }).pipe(withInvocation(local))
      assert.strictEqual(members.find(row => row.participant === 'bob')?.role, 'viewer', 'the agent changed nothing')
      const raised = yield* kernel.invoke(membersUpdate, { org: 'acme', participant: 'bob', role: 'admin' }).pipe(withInvocation(local))
      assert.strictEqual(raised.role, 'admin')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent cannot mint an invitation code', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const error = yield* refused(kernel.invoke(membersInvite, { org: 'acme', role: 'owner' }).pipe(withInvocation(agentFor(local.participant))))
      assert.include(error.hint, 'notre members invite')
      assert.lengthOf(yield* kernel.invoke(membersInvitations, { org: 'acme' }).pipe(withInvocation(local)), 0, 'no invitation was stored')
      const minted = yield* kernel.invoke(membersInvite, { org: 'acme', role: 'member' }).pipe(withInvocation(local))
      assert.strictEqual(minted.invitation.org, 'acme')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent cannot redefine or drop a custom role', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const set = yield* refused(
        kernel.invoke(orgsRolesSet, { org: 'acme', name: 'ghost', operations: ['*'] }).pipe(withInvocation(agentFor(local.participant))),
      )
      assert.include(set.hint, 'notre orgs roles set')
      const roles = yield* kernel.invoke(orgsRolesList, { org: 'acme' }).pipe(withInvocation(local))
      assert.notInclude(
        roles.map(role => role.name),
        'ghost',
      )
      yield* kernel.invoke(orgsRolesSet, { org: 'acme', name: 'reader', operations: ['messages.list'] }).pipe(withInvocation(local))
      const removed = yield* refused(
        kernel.invoke(orgsRolesRemove, { org: 'acme', name: 'reader', confirm: true }).pipe(withInvocation(agentFor(local.participant))),
      )
      assert.include(removed.hint, 'notre orgs roles remove')
      assert.include(
        (yield* kernel.invoke(orgsRolesList, { org: 'acme' }).pipe(withInvocation(local))).map(role => role.name),
        'reader',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent cannot answer a join request; the person who owns the organization does', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const asked = yield* kernel.invoke(membersRequest, { org: 'acme' }).pipe(withInvocation(alice))
      const error = yield* refused(
        kernel.invoke(membersDecide, { request: asked.id, allow: true, confirm: true }).pipe(withInvocation(agentFor(local.participant))),
      )
      assert.include(error.hint, 'notre members decide')
      assert.strictEqual((yield* kernel.invoke(membersRequests, { org: 'acme' }).pipe(withInvocation(alice))).at(0)?.state, 'pending')
      const decided = yield* kernel.invoke(membersDecide, { request: asked.id, allow: true, confirm: true }).pipe(withInvocation(local))
      assert.strictEqual(decided.request.state, 'allowed')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a peer admin answering over the signed channel stays a person: its key is the principal, not an agent', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const peer = { participant: { id: 'did:key:peer', kind: 'human' as const, installation: 'did:key:peer' }, scope: {}, correlationId: 'peer' }
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'did:key:peer', role: 'admin' }).pipe(withInvocation(local))
      const asked = yield* kernel.invoke(membersRequest, { org: 'acme' }).pipe(withInvocation(alice))
      const decided = yield* kernel.invoke(membersDecide, { request: asked.id, allow: true, confirm: true }).pipe(withInvocation(peer))
      assert.strictEqual(decided.membership?.participant, 'alice')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a member’s own removal stays open, also for an agent acting for them', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(local))
      const removed = yield* kernel
        .invoke(membersRemove, { org: 'acme', participant: 'alice', confirm: true })
        .pipe(withInvocation(agentFor(alice.participant)))
      assert.deepInclude(removed, { participant: 'alice', removed: true })
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent cannot open the door: the join policy stays `request` and a stranger still waits for a person', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const error = yield* refused(kernel.invoke(orgsJoinPolicySet, { org: 'acme', policy: 'open' }).pipe(withInvocation(agentFor(local.participant))))
      assert.include(error.message, 'agent:default')
      assert.include(error.hint, 'notre orgs join-policy set acme open')
      assert.strictEqual((yield* kernel.invoke(orgsJoinPolicyGet, { org: 'acme' }).pipe(withInvocation(local))).policy, 'request')
      const asked = yield* kernel.invoke(membersRequest, { org: 'acme' }).pipe(withInvocation(alice))
      assert.strictEqual(asked.state, 'pending', 'the stranger was not let in')
      const opened = yield* kernel.invoke(orgsJoinPolicySet, { org: 'acme', policy: 'open' }).pipe(withInvocation(local))
      assert.strictEqual(opened.policy, 'open')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent cannot move a project into or out of an organization', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const added = yield* refused(kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'secret' }).pipe(withInvocation(agentFor(local.participant))))
      assert.include(added.hint, 'notre orgs projects add acme secret')
      assert.notInclude((yield* kernel.invoke(orgsGet, { org: 'acme' }).pipe(withInvocation(local))).projects, 'secret')
      yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'secret' }).pipe(withInvocation(local))
      const removed = yield* refused(
        kernel.invoke(orgsProjectsRemove, { org: 'acme', project: 'secret', confirm: true }).pipe(withInvocation(agentFor(local.participant))),
      )
      assert.include(removed.hint, 'notre orgs projects remove acme secret')
      assert.include((yield* kernel.invoke(orgsGet, { org: 'acme' }).pipe(withInvocation(local))).projects, 'secret')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent cannot remove another member, while the person can', () =>
    Effect.gen(function* () {
      const kernel = yield* acme
      const error = yield* refused(
        kernel.invoke(membersRemove, { org: 'acme', participant: 'bob', confirm: true }).pipe(withInvocation(agentFor(local.participant))),
      )
      assert.include(error.hint, 'notre members remove acme bob --yes')
      const members = yield* kernel.invoke(membersList, { org: 'acme' }).pipe(withInvocation(local))
      assert.include(
        members.map(row => row.participant),
        'bob',
      )
      const removed = yield* kernel.invoke(membersRemove, { org: 'acme', participant: 'bob', confirm: true }).pipe(withInvocation(local))
      assert.isTrue(removed.removed)
    }).pipe(Effect.provide(database)),
  )
})
