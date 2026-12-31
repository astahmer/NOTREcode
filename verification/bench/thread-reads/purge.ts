/**
 * What deleting a very long thread for good costs, alone and while a fork refers to its messages.
 *
 *   node verification/bench/thread-reads/purge.ts
 *
 * Fills a scratch SQLite file (a temp directory, removed at the end) with a thread and its search entries, archives it and
 * calls `threads.delete` through a real kernel. One JSON line per purge: the whole time, and the longest time in which no
 * other work of the process got its turn. No assertion: numbers only.
 */
import { makeKernelWithBus } from '../../../packages/events-bus/src/testing.ts'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Console, Effect, Fiber } from 'effect'
import { SqlClient } from 'effect/sql'
import { temporaryDatabase } from '../../../packages/storage/test/database.ts'
import { human } from '../../../packages/kernel/test/invocation.ts'
import { messagesList, threadsArchive, threadsCreate, threadsFork, threadsDelete } from '../../../plugins/threads/src/contracts.ts'
import { makeThreadsPlugin } from '../../../plugins/threads/src/index.ts'

const messages = 70_000

/** One message in eight carries a 2 KB tool result, the rest a line of text with its search entry. */
const fill = Effect.fn('bench fill')(function* (thread: string) {
  const sql = yield* SqlClient.SqlClient
  const long = 'x'.repeat(2_000)
  yield* sql`WITH RECURSIVE n(seq) AS (SELECT 1 UNION ALL SELECT seq + 1 FROM n WHERE seq < ${messages})
    INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
    SELECT ${thread} || ':' || seq, ${thread}, seq,
      CASE WHEN seq % 8 = 0
        THEN '[{"_tag":"ToolResult","callId":"c' || seq || '","output":"' || ${long} || '","isError":false}]'
        ELSE '[{"_tag":"Text","text":"message ' || seq || ' of a long thread"}]' END,
      json_object('id', 'alice', 'kind', CASE WHEN seq % 10 = 1 THEN 'human' ELSE 'agent' END, 'installation', NULL), NULL, 'c' || seq, 1700000000000 + seq FROM n`
  yield* sql`INSERT INTO thread_search_entries (id, thread_id, kind, text)
    SELECT id, thread_id, 'message', 'message ' || seq || ' of a long thread' FROM messages WHERE thread_id = ${thread} AND seq % 8 <> 0`
})

const round = (ms: number) => Math.round(ms * 10) / 10

const purged = (read: string, forks: number) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([makeThreadsPlugin()])
    const { id: thread } = yield* kernel.invoke(threadsCreate, { title: 'long' })
    yield* fill(thread)
    const made = yield* Effect.forEach(Array.from({ length: forks }), () => kernel.invoke(threadsFork, { threadId: thread }))
    yield* kernel.invoke(threadsArchive, { thread })
    // The rows were just written: a real thread's are long in the database file, not in its log.
    yield* Effect.flatMap(SqlClient.SqlClient, sql => sql`PRAGMA wal_checkpoint(TRUNCATE)`)
    let last = performance.now()
    let longest = 0
    const other = yield* Effect.sleep(0).pipe(
      Effect.andThen(
        Effect.sync(() => {
          longest = Math.max(longest, performance.now() - last)
          last = performance.now()
        }),
      ),
      Effect.forever,
      Effect.forkChild,
    )
    yield* Effect.sleep(20)
    longest = 0
    const started = performance.now()
    const outcome = yield* kernel.invoke(threadsDelete, { threads: [thread], confirm: true })
    const wholeMs = performance.now() - started
    yield* Effect.sleep(5)
    yield* Fiber.interrupt(other)
    const shown = yield* Effect.forEach(made, fork =>
      Effect.map(kernel.invoke(messagesList, { thread: fork.id, limit: 1, order: 'desc' }), page => page.messages[0]?.seq),
    )
    yield* Console.log(
      JSON.stringify({
        read,
        thread: messages,
        forks,
        purged: outcome.purged.length,
        wholeMs: round(wholeMs),
        longestStillMs: round(longest),
        newestSeqOfForks: shown,
      }),
    )
  }).pipe(withInvocation(human('alice')), Effect.scoped, Effect.provide(temporaryDatabase('bench.db')))

await Effect.runPromise(
  Effect.gen(function* () {
    yield* purged('purge of a thread without a fork', 0)
    yield* purged('purge of a thread one fork refers to', 1)
    yield* purged('purge of a thread three forks refer to', 3)
  }),
)
