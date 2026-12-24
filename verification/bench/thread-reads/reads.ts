/**
 * What the reads of a very long thread cost: one page, a filter nothing matches, a watch opened without a tail, a fork's
 * diff and an export.
 *
 *   node verification/bench/thread-reads/reads.ts [--messages 60000]
 *
 * Fills a scratch SQLite file (a temp directory, removed at the end) with one thread and calls each operation through a
 * real kernel, five times each and one page 500 times. One JSON line per read: messages and UTF-16 characters it answered, median and worst
 * milliseconds. No assertion: numbers only.
 */
import { makeKernelWithBus } from '../../../packages/events-bus/src/testing.ts'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Console, Effect, Option, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { temporaryDatabase } from '../../../packages/kernel/test/database.ts'
import { human } from '../../../packages/kernel/test/invocation.ts'
import { type Message, messagesList, messagesWatch, threadsCreate, threadsDiff, threadsExport, threadsFork } from '../../../plugins/threads/src/contracts.ts'
import { makeThreadsPlugin } from '../../../plugins/threads/src/index.ts'

const asked = Number(globalThis.process.argv[globalThis.process.argv.indexOf('--messages') + 1])
const messages = globalThis.process.argv.includes('--messages') && Number.isInteger(asked) && asked > 0 ? asked : 60_000

/** One message in eight carries a 2 KB tool result, the rest a line of text. */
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
})

const measured = <E, R>(read: string, work: Effect.Effect<ReadonlyArray<Message>, E, R>, repeats = 5) =>
  Effect.gen(function* () {
    const runs = yield* Effect.forEach(
      Array.from({ length: repeats }),
      () =>
        Effect.gen(function* () {
          const started = performance.now()
          const answered = yield* work

          return { ms: performance.now() - started, answered }
        }),
      { concurrency: 1 },
    )
    const times = runs.map(run => run.ms).toSorted((a, b) => a - b)
    const answered = runs[0]?.answered ?? []
    const round = (ms: number | undefined) => Math.round((ms ?? 0) * 100) / 100
    yield* Console.log(
      JSON.stringify({
        read,
        thread: messages,
        answered: answered.length,
        characters: JSON.stringify(answered).length,
        medianMs: round(times[Math.floor(repeats / 2)]),
        worstMs: round(times.at(-1)),
      }),
    )
  })

const opened = (kernel: KernelShape, thread: string) =>
  kernel.stream(messagesWatch, { thread }).pipe(
    Stream.runHead,
    Effect.map(first => (Option.isSome(first) && first.value._tag === 'Snapshot' ? first.value.messages : [])),
  )

const run = Effect.gen(function* () {
  const kernel = yield* makeKernelWithBus([makeThreadsPlugin()])
  const { id: thread } = yield* kernel.invoke(threadsCreate, { title: 'long' })
  yield* fill(thread)
  const fork = yield* kernel.invoke(threadsFork, { threadId: thread, atSeq: Math.floor(messages / 2) })
  yield* measured(
    'one page',
    Effect.map(kernel.invoke(messagesList, { thread, limit: 50 }), page => page.messages),
    500,
  )
  yield* measured(
    'a filter nothing matches',
    Effect.map(kernel.invoke(messagesList, { thread, limit: 20, order: 'desc', extension: 'bench.nothing' }), page => page.messages),
  )
  yield* measured('watch without a tail', opened(kernel, thread))
  yield* measured(
    'diff with a fork of half',
    Effect.map(kernel.invoke(threadsDiff, { threadId: fork.id, otherThreadId: thread }), diff => diff.right.messages),
  )
  yield* measured(
    'export',
    Effect.map(kernel.invoke(threadsExport, { threadId: thread }), document => document.messages),
  )
}).pipe(withInvocation(human('alice')), Effect.scoped, Effect.provide(temporaryDatabase('bench.db')))

await Effect.runPromise(run)
