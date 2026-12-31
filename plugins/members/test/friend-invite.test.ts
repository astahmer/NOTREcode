import { assert, describe, it } from '@effect/vitest'
import type { InvokeError } from '@notrecode/kernel/errors'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { messagesList, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Exit } from 'effect'
import { TestClock } from 'effect/testing'
import {
  type MembersFailure,
  membersAccept,
  membersAdmit,
  membersInvite,
  membersList,
  membersUninvite,
  orgsBootstrap,
  orgsCreate,
  orgsGet,
  orgsList,
  orgsProjectsAdd,
} from '../src/contracts.ts'
import { database, membersKernel, root } from './harness.ts'

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: id })

const reasonOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return assert.fail('expected a refusal')
  return JSON.stringify(exit.cause)
}

const why = (error: MembersFailure | InvokeError) => (error._tag === 'MembersFailure' ? error.reason : error._tag)

const webThread = (kernel: KernelShape) => kernel.invoke(threadsCreate, { title: 'Web thread', project: 'web' }).pipe(withInvocation(root))

describe('the installation invite', () => {
  it.effect('invites a friend to named projects for up to maxUses people, and members.admit spends the uses', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(5_000)
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'web' }).pipe(withInvocation(root))
      const invited = yield* kernel.invoke(membersInvite, { org: 'acme', projects: ['web'], maxUses: 2, accessTtlMs: 86_400_000 }).pipe(withInvocation(root))
      assert.strictEqual(invited.invitation.role, 'friend', 'the role defaults to friend')
      assert.deepStrictEqual(invited.invitation.projects, ['web'])
      assert.strictEqual(invited.invitation.maxUses, 2)

      const first = yield* kernel
        .invoke(membersAdmit, { invitation: invited.invitation.id, participant: 'person:alice01', name: 'Alice' })
        .pipe(withInvocation(root))
      const second = yield* kernel.invoke(membersAdmit, { invitation: invited.invitation.id, participant: 'person:bob00001' }).pipe(withInvocation(root))
      assert.lengthOf(first, 1)
      assert.deepInclude(first[0], { org: 'acme', participant: 'person:alice01', role: 'friend', project: 'web', invitation: invited.invitation.id })
      assert.strictEqual(first[0]?.expiresAt, 5_000 + 86_400_000, 'accessTtlMs sets the membership expiry')
      assert.deepInclude(second[0], { participant: 'person:bob00001', project: 'web' })

      const third = yield* Effect.flip(
        kernel.invoke(membersAdmit, { invitation: invited.invitation.id, participant: 'person:carol01' }).pipe(withInvocation(root)),
      )
      assert.strictEqual(why(third), 'expired', 'a third use is refused')

      const rows = yield* kernel.invoke(membersList, { org: 'acme' }).pipe(withInvocation(root))
      const aliceRows = rows.filter(row => row.participant === 'person:alice01')
      assert.lengthOf(aliceRows, 1, 'one row per invited project, none org-wide')
      assert.deepInclude(aliceRows[0], { project: 'web', role: 'friend', invitation: invited.invitation.id })

      const refused = yield* Effect.flip(
        kernel.invoke(membersAdmit, { invitation: invited.invitation.id, participant: 'person:dave001' }).pipe(withInvocation(as('alice'))),
      )
      assert.strictEqual(why(refused), 'forbidden', 'only an installation owner may admit')
    }).pipe(Effect.provide(database)),
  )

  it.effect('members.accept makes one row per invited project, and a friend invite with no projects is refused', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      const noProjects = yield* Effect.flip(kernel.invoke(membersInvite, { org: 'acme', role: 'friend' }).pipe(withInvocation(root)))
      assert.strictEqual(why(noProjects), 'invalid')
      assert.include(noProjects.hint, 'Name at least one project')
      const invited = yield* kernel.invoke(membersInvite, { org: 'acme', role: 'friend', projects: ['web', 'api'] }).pipe(withInvocation(root))
      const joined = yield* kernel.invoke(membersAccept, { code: invited.code }).pipe(withInvocation(as('dave')))
      assert.deepInclude(joined, { org: 'acme', participant: 'dave', role: 'friend', project: 'web', invitation: invited.invitation.id })
      const rows = yield* kernel.invoke(membersList, { org: 'acme' }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        rows
          .filter(row => row.participant === 'dave')
          .map(row => row.project)
          .sort(),
        ['api', 'web'],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('uninvite stops new joins, and removeJoined also removes the people who joined through it', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'web' }).pipe(withInvocation(root))
      const thread = yield* webThread(kernel)
      const one = yield* kernel.invoke(membersInvite, { org: 'acme', projects: ['web'] }).pipe(withInvocation(root))
      const two = yield* kernel.invoke(membersInvite, { org: 'acme', projects: ['web'] }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdmit, { invitation: one.invitation.id, participant: 'person:alice01' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdmit, { invitation: two.invitation.id, participant: 'person:bob00001' }).pipe(withInvocation(root))
      yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(as('person:alice01')))
      yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(as('person:bob00001')))

      const removed = yield* kernel.invoke(membersUninvite, { id: one.invitation.id, confirm: true, removeJoined: true }).pipe(withInvocation(root))
      assert.strictEqual(removed.removed, 1)
      const cut = yield* Effect.exit(kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(as('person:alice01'))))
      assert.isTrue(Exit.isFailure(cut), 'the removed person no longer reads the web thread')
      assert.include(reasonOf(cut), 'person:alice01 is not a member of organization acme')

      const stopped = yield* kernel.invoke(membersUninvite, { id: two.invitation.id, confirm: true }).pipe(withInvocation(root))
      assert.strictEqual(stopped.removed, 0)
      const still = yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(as('person:bob00001')))
      assert.lengthOf(still.messages, 0, 'without removeJoined the joined person stays')
    }).pipe(Effect.provide(database)),
  )

  it.effect('orgs.bootstrap previews who loses access and changes nothing until confirmed', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel({
        knownParticipants: [
          { participant: 'alice', source: 'token', name: 'Alice' },
          { participant: 'bob', source: 'device', name: null },
          { participant: 'root', source: 'local', name: null },
        ],
      })
      const refused = yield* Effect.flip(kernel.invoke(orgsBootstrap, {}).pipe(withInvocation(as('alice'))))
      assert.strictEqual(why(refused), 'forbidden')
      const preview = yield* kernel.invoke(orgsBootstrap, { keep: ['bob'] }).pipe(withInvocation(root))
      assert.strictEqual(preview.created, false)
      assert.isNull(preview.org)
      assert.deepStrictEqual(
        preview.losing.map(candidate => candidate.participant).sort(),
        ['alice'],
        'the installation owner is never losing access, and keep is spared',
      )
      assert.lengthOf((yield* kernel.invoke(orgsList, {}).pipe(withInvocation(root))).orgs, 0, 'the preview changed nothing')

      const made = yield* kernel.invoke(orgsBootstrap, { keep: ['bob'], confirm: true }).pipe(withInvocation(root))
      assert.isTrue(made.created)
      assert.deepInclude(made.org, { name: 'Home', isDefault: true })
      assert.deepStrictEqual(
        made.losing.map(candidate => candidate.participant),
        ['alice'],
      )
      const detail = yield* kernel.invoke(orgsGet, { org: made.org?.id ?? '' }).pipe(withInvocation(root))
      assert.isTrue(
        detail.members.some(row => row.participant === 'root' && row.role === 'owner'),
        'the caller owns it',
      )
      assert.isTrue(
        detail.members.some(row => row.participant === 'bob' && row.role === 'member'),
        'keep is a member',
      )

      const again = yield* kernel.invoke(orgsBootstrap, {}).pipe(withInvocation(root))
      assert.strictEqual(again.created, false)
      assert.strictEqual(again.org?.id, made.org?.id)
      assert.lengthOf(again.losing, 0)
    }).pipe(Effect.provide(database)),
  )
})
