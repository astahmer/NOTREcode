import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { Effect } from 'effect'
import { makeStore, type NewMail } from '../src/store.ts'

/**
 * `agents.read` lists a mailbox newest first. Answers and reports arrive inside one millisecond often enough that
 * `created_at` ties, and their ids are random, so the read settles the tie on the order the rows were written
 * (`rowid`), never on the id: a tie broken on the id lists an older answer above a newer one, differently on every run.
 */

/** One queued mail to `thread:t1`, its id chosen by the test so a tie broken on the id gives a known wrong order. */
const mail = (id: string, body: string, at: number): NewMail => ({
  id,
  from: { id: 'did:key:peer1', kind: 'agent' },
  fromThread: null,
  to: 'thread:t1',
  toKind: 'thread',
  agent: null,
  body,
  replyTo: 'm-asked',
  parent: null,
  depth: 1,
  state: 'queued',
  reason: null,
  at,
})

describe('the agent mail store', () => {
  it.effect('a same-millisecond burst lists newest first, the tie broken by the order the rows were written', () =>
    Effect.gen(function* () {
      const store = yield* makeStore
      // Written oldest to newest with ids that sort the other way round: `answer 1` has the highest id, so a read that
      // broke the tie on the id would list it first and call the oldest answer the newest.
      yield* Effect.forEach(
        [
          ['z', 'answer 1'],
          ['y', 'answer 2'],
          ['x', 'answer 3'],
        ] as const,
        ([id, body]) => store.insert(mail(id, body, 1_000)),
        { discard: true },
      )

      const listed = yield* store.list({ any: [{ column: 'to_address', value: 'thread:t1' }], thread: undefined, state: undefined, limit: 10 })

      assert.deepStrictEqual(
        listed.map(found => found.body),
        ['answer 3', 'answer 2', 'answer 1'],
        'the row written last is the newest, whatever its id',
      )
    }).pipe(Effect.provide(temporaryDatabase('agent-mail.db')), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
