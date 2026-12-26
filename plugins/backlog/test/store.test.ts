import { assert, describe, it } from '@effect/vitest'
import type { UsageCorrection } from '@notrecode/runtime-contracts/usage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import type { Activity, Comment } from '../src/contracts.ts'
import { makeStore, migrations } from '../src/store.ts'

const actor = { id: 'local', kind: 'human' }

describe('backlog store', () => {
  it.live('orders activity by time, then by insertion when two writes share a millisecond', () =>
    Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* Effect.forEach(migrations, migration => migration.run, { discard: true })
          const store = makeStore(sql)
          const write = (id: string, text: string) =>
            store.addActivity({ id, item: 'aaaa', at: 100, actor, kind: 'created', text, onBehalfOf: null, reason: null } satisfies Activity)

          // The first id sorts after the second lexically: only insertion order keeps `first` before `second`.
          yield* write('zzzz', 'first')
          yield* write('aaaa', 'second')

          const activity = yield* store.activity('aaaa')
          assert.deepStrictEqual(
            activity.map(entry => entry.text),
            ['first', 'second'],
          )
        }),
        SqlitePlatform.node({ filename: ':memory:' }),
      ),
    ),
  )

  it.live('orders comments by time, then by insertion when two are written in the same millisecond', () =>
    Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* Effect.forEach(migrations, migration => migration.run, { discard: true })
          const store = makeStore(sql)
          const write = (id: string, body: string) => store.addComment({ id, item: 'aaaa', at: 100, author: actor, body, externalId: null } satisfies Comment)

          // The first id sorts after the second lexically: only insertion order keeps `question` before `answer`.
          yield* write('zzzz', 'question')
          yield* write('aaaa', 'answer')

          const comments = yield* store.comments('aaaa')
          assert.deepStrictEqual(
            comments.map(comment => comment.body),
            ['question', 'answer'],
          )
        }),
        SqlitePlatform.node({ filename: ':memory:' }),
      ),
    ),
  )

  it.live('takes a corrected call off the receipts that counted it, and refuses one they cannot hold', () =>
    Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* Effect.forEach(migrations, migration => migration.run, { discard: true })
          const store = makeStore(sql)
          const write = (runId: string, at: number, inputTokens: number, threadId = 't1') =>
            store.putReceipt({ item: 'aaaa', runId, threadId, calls: 1, inputTokens, outputTokens: 50, costMicros: 50, at })
          yield* write('before', 100, 60)
          yield* write('counted', 200, 1_060)
          yield* write('later', 300, 1_070)
          yield* write('elsewhere', 300, 2_000, 't2')
          const inputs = Effect.map(store.receipts('aaaa'), found => Object.fromEntries(found.map(({ runId, inputTokens }) => [runId, inputTokens])))
          const correction: UsageCorrection = {
            id: 1,
            at: 150,
            run: null,
            thread: 't1',
            participant: 'agent:claude-code',
            model: 'opus',
            from: { inputTokens: 1_000, outputTokens: 40, costMicros: 40 },
            to: { inputTokens: 10, outputTokens: 1, costMicros: 1 },
          }

          assert.deepStrictEqual(yield* store.correctReceipts(correction), ['aaaa'])
          assert.deepStrictEqual(yield* inputs, { before: 60, counted: 70, later: 80, elsewhere: 2_000 })
          const refused = yield* Effect.flip(store.correctReceipts(correction))
          assert.include(refused.message, 'does not hold the call')
          assert.strictEqual(yield* store.receiptCount, 4)
        }),
        SqlitePlatform.node({ filename: ':memory:' }),
      ),
    ),
  )
})
