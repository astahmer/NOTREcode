import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { statementPlans } from '@notrecode/storage/testing'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { threadsRename, threadsSearch } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { alice, createThread, database, send } from './harness.ts'

const rename = (kernel: KernelShape, thread: string, title: string) => kernel.invoke(threadsRename, { thread, title }).pipe(withInvocation(alice))

const found = (kernel: KernelShape, query: string) => Effect.map(kernel.invoke(threadsSearch, { query }), result => result.hits.map(hit => hit.thread.id))

/** A rename read the text of every message ever sent (2026-12-23). */
describe('renaming a thread and its full-text row', () => {
  it.effect('changes the words of its own title only, never by reading the whole table', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const sql = yield* SqlClient.SqlClient
      const title = 'Fix "login" OR (logout)*'
      const thread = yield* createThread(kernel, { title })
      // The same title, and a message that says it: neither is the row this rename is about.
      const twin = yield* createThread(kernel, { title })
      yield* send(kernel, thread.id, title)

      const plans = yield* statementPlans(sql, rename(kernel, thread.id, 'Ship payments'), statement => /thread_search_(words|entries)/u.test(statement))
      assert.isNotEmpty(plans)
      // `VIRTUAL TABLE INDEX 0:` ends there when the table is read whole; a match or a row id follows it otherwise.
      assert.deepStrictEqual(
        plans.flatMap(plan => plan.steps.filter(step => /VIRTUAL TABLE INDEX \d+:$|SCAN thread_search_entries/u.test(step))),
        [],
        plans.map(plan => plan.statement).join('\n'),
      )

      assert.deepStrictEqual(yield* found(kernel, 'payments'), [thread.id])
      assert.deepStrictEqual((yield* found(kernel, 'logout')).toSorted(), [thread.id, twin.id].toSorted(), 'its message and its twin still say the old title')
      const said = yield* sql`SELECT rowid FROM thread_search_words WHERE thread_search_words MATCH 'logout'`
      assert.lengthOf(said, 2, 'the renamed title no longer does')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a title without a word is still found and replaced', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel, { title: '???' })
      yield* rename(kernel, thread.id, 'Ship payments')
      assert.deepStrictEqual(yield* found(kernel, 'payments'), [thread.id])
    }).pipe(Effect.provide(database)),
  )
})
