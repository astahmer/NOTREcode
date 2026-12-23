import { assert, describe, it } from '@effect/vitest'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Effect, Exit } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  membersAdd,
  membersDecide,
  membersRequest,
  membersRequests,
  membersWithdraw,
  orgsCreate,
  orgsJoinPolicyGet,
  orgsJoinPolicySet,
  orgsList,
} from '../src/contracts.ts'
import { alice, database, membersKernel, root } from './harness.ts'

/** A participant of another installation, exactly as the signed federation channel hands it to the kernel. */
const peer = (name: string): Participant => ({ id: `did:key:${name}`, kind: 'human', installation: `did:key:${name}` })
/** Runs an operation as one participant, the way `withInvocation` wants it. */
const as = (participant: Participant) => withInvocation({ participant, scope: {}, correlationId: `corr-${participant.id}` })

const b = peer('b')
const c = peer('c')

const refusal = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return assert.fail('expected a refusal')
  return JSON.stringify(exit.cause)
}

describe('asking to join an organization', () => {
  it.effect('a peer asks to join, an admin allows it and it becomes a member; a duplicate answers the same request', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))

      const asked = yield* kernel.invoke(membersRequest, { org: 'acme', note: 'we pair on release' }).pipe(as(b))
      assert.strictEqual(asked.state, 'pending')
      assert.strictEqual(asked.org, 'acme')
      assert.strictEqual(asked.participant, b.id, 'the request names the participant the signed call came as')
      assert.strictEqual(asked.installation, b.installation, 'and the installation it came from')
      assert.strictEqual(asked.note, 'we pair on release')
      assert.isNull(asked.decidedAt)

      // Asking twice is one request: the second call answers the first one instead of queueing another.
      const again = yield* kernel.invoke(membersRequest, { org: 'acme' }).pipe(as(b))
      assert.strictEqual(again.id, asked.id)

      // The admins see it; a plain member sees only their own, and they asked for nothing.
      assert.deepStrictEqual(
        (yield* kernel.invoke(membersRequests, { org: 'acme' }).pipe(withInvocation(root))).map(row => row.id),
        [asked.id],
      )
      assert.lengthOf(yield* kernel.invoke(membersRequests, { org: 'acme' }).pipe(withInvocation(alice)), 0)

      // A member is not an admin, and a peer outside the organization is nothing at all: both are refused, and the
      // request is still waiting.
      for (const who of [alice.participant, c]) {
        const refused = yield* Effect.exit(kernel.invoke(membersDecide, { request: asked.id, allow: true, confirm: true }).pipe(as(who)))
        assert.include(refusal(refused), 'forbidden')
      }
      assert.deepStrictEqual(
        (yield* kernel.invoke(membersRequests, { org: 'acme' }).pipe(withInvocation(root))).map(row => row.state),
        ['pending'],
      )

      const decided = yield* kernel.invoke(membersDecide, { request: asked.id, allow: true, confirm: true }).pipe(withInvocation(root))
      assert.strictEqual(decided.request.state, 'allowed')
      assert.strictEqual(decided.request.decidedBy, 'root')
      assert.strictEqual(decided.membership?.participant, b.id)
      assert.strictEqual(decided.membership?.role, 'member')
      assert.strictEqual(decided.membership?.source, 'peer')
      assert.deepStrictEqual(
        (yield* kernel.invoke(orgsList, {}).pipe(as(b))).orgs.map(org => org.id),
        ['acme'],
      )

      // Decided once: the same request is never answered twice.
      const twice = yield* Effect.exit(kernel.invoke(membersDecide, { request: asked.id, allow: true, confirm: true }).pipe(withInvocation(root)))
      assert.include(refusal(twice), 'conflict')
    }).pipe(Effect.provide(database)),
  )

  it.effect('the join policy decides the door: `invite` sends the asker to an invitation, `open` admits with no decision', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))

      // `request` is the default: a person is never let in silently.
      assert.strictEqual((yield* kernel.invoke(orgsJoinPolicyGet, { org: 'acme' }).pipe(withInvocation(root))).policy, 'request')

      yield* kernel.invoke(orgsJoinPolicySet, { org: 'acme', policy: 'invite' }).pipe(withInvocation(root))
      const shut = yield* Effect.exit(kernel.invoke(membersRequest, { org: 'acme' }).pipe(as(b)))
      assert.include(refusal(shut), 'forbidden')
      assert.include(refusal(shut), 'invitation')
      assert.lengthOf(yield* kernel.invoke(membersRequests, { org: 'acme' }).pipe(withInvocation(root)), 0, 'no request was stored')

      // A member is not an admin: the policy is the admins' call.
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
      const notAdmin = yield* Effect.exit(kernel.invoke(orgsJoinPolicySet, { org: 'acme', policy: 'open' }).pipe(withInvocation(alice)))
      assert.include(refusal(notAdmin), 'forbidden')

      yield* kernel.invoke(orgsJoinPolicySet, { org: 'acme', policy: 'open' }).pipe(withInvocation(root))
      const admitted = yield* kernel.invoke(membersRequest, { org: 'acme' }).pipe(as(c))
      assert.strictEqual(admitted.state, 'allowed')
      assert.strictEqual(admitted.decidedBy, 'policy', 'no person decided it: the organization’s policy did')
      assert.deepStrictEqual(
        (yield* kernel.invoke(orgsList, {}).pipe(as(c))).orgs.map(org => org.id),
        ['acme'],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('the asker withdraws their own request, and a withdrawn request is never decided', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      const asked = yield* kernel.invoke(membersRequest, { org: 'acme' }).pipe(as(b))

      const stranger = yield* Effect.exit(kernel.invoke(membersWithdraw, { request: asked.id, confirm: true }).pipe(as(c)))
      assert.include(refusal(stranger), 'forbidden')

      const withdrawn = yield* kernel.invoke(membersWithdraw, { request: asked.id, confirm: true }).pipe(as(b))
      assert.strictEqual(withdrawn.state, 'withdrawn')
      assert.deepStrictEqual(
        (yield* kernel.invoke(membersRequests, { org: 'acme' }).pipe(as(b))).map(row => row.state),
        ['withdrawn'],
      )
      const decided = yield* Effect.exit(kernel.invoke(membersDecide, { request: asked.id, allow: true, confirm: true }).pipe(withInvocation(root)))
      assert.include(refusal(decided), 'conflict')

      // Asking again after withdrawing is a new request, not the withdrawn one.
      const again = yield* kernel.invoke(membersRequest, { org: 'acme' }).pipe(as(b))
      assert.notStrictEqual(again.id, asked.id)
      assert.strictEqual(again.state, 'pending')
      assert.deepStrictEqual((yield* kernel.invoke(membersRequests, { org: 'acme' }).pipe(withInvocation(root))).map(row => row.state).sort(), [
        'pending',
        'withdrawn',
      ])

      // A member asks for nothing: the door is already open for them.
      const member = yield* Effect.exit(kernel.invoke(membersRequest, { org: 'acme' }).pipe(withInvocation(root)))
      assert.include(refusal(member), 'conflict')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a team_requests table left by an older build is moved into the one request table', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel()
      const sql = yield* SqlClient.SqlClient
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      // The shape T8 shipped: a join request per team, before organizations carried them.
      yield* sql`CREATE TABLE team_requests (id TEXT PRIMARY KEY, org TEXT NOT NULL, participant TEXT NOT NULL, note TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL)`
      yield* sql`INSERT INTO team_requests (id, org, participant, note, state, created_at) VALUES ('legacy-1', 'acme', 'did:key:d', 'from the old table', 'pending', 1)`

      const listed = yield* kernel.invoke(membersRequests, { org: 'acme' }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        listed.map(row => [row.id, row.participant, row.state]),
        [['legacy-1', 'did:key:d', 'pending']],
      )
      assert.lengthOf(yield* sql`SELECT id FROM team_requests`, 0, 'the row moved instead of being copied twice')

      const allowed = yield* kernel.invoke(membersDecide, { request: 'legacy-1', allow: true, confirm: true }).pipe(withInvocation(root))
      assert.strictEqual(allowed.membership?.participant, 'did:key:d')
    }).pipe(Effect.provide(database)),
  )
})
