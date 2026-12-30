import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { messagesList } from '@notrecode/threads/contracts'
import { Effect, Exit } from 'effect'
import { TestClock } from 'effect/testing'
import { SqlClient } from 'effect/sql'
import { orgsCreate } from '../src/contracts.ts'
import { createThread, database, membersKernel, root } from './harness.ts'

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: id })

describe('membership expiry', () => {
  it.effect('an expired membership counts as absent on the next call; one in the future stays a member', () =>
    Effect.gen(function* () {
      const kernel = yield* membersKernel({ cacheMillis: 0 })
      yield* TestClock.setTime(1_000)
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      const sql = yield* SqlClient.SqlClient
      const past = 1
      const future = 4_000_000_000_000
      yield* sql`INSERT INTO members_memberships (org, participant, project, name, source, role, added_by, added_at, reports_to, expires_at, invitation)
        VALUES ('acme', 'dave', '', NULL, 'token', 'member', 'root', 0, NULL, ${past}, NULL),
          ('acme', 'eve', '', NULL, 'token', 'member', 'root', 0, NULL, ${future}, NULL)`
      const thread = yield* createThread(kernel, root)
      const refused = yield* Effect.exit(kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(as('dave'))))
      assert.isTrue(Exit.isFailure(refused), 'an expired member is refused')
      assert.include(JSON.stringify(refused), 'dave is not a member of organization acme')
      const allowed = yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(as('eve')))
      assert.lengthOf(allowed.messages, 0, 'a membership in the future reads')
    }).pipe(Effect.provide(database)),
  )
})
