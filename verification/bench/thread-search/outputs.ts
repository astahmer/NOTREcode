/**
 * What a search of one long thread's tool output costs the server: the longest stretch in which nothing else ran, the time
 * to the answer, and how long another reader waits for a page of another thread meanwhile.
 *
 *   node verification/bench/thread-search/outputs.ts --file <scratch.db> [--messages 70000] [--bytes 108000000]
 *
 * The first run fills the file with one made-up thread of tool calls and results; the defaults are the longest real thread
 * (2026-12-25). Each query runs three times on a connection of its own. One JSON line per query. No assertion: numbers only.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernelWithBus } from '../../../packages/events-bus/src/testing.ts'
import { SqlitePlatform } from '../../../packages/kernel/test/database.ts'
import { withInvocation } from '@notrecode/kernel/invocation'
import { human } from '../../../packages/kernel/test/invocation.ts'
import { Console, Effect, Layer, Stdio } from 'effect'
import { SqlClient } from 'effect/sql'
import { type MessagePart, messagesList, threadsSearch } from '../../../plugins/threads/src/contracts.ts'
import { makeThreadsPlugin } from '../../../plugins/threads/src/index.ts'
import { held } from './held.ts'

const argv = await Effect.runPromise(Effect.flatMap(Stdio.Stdio, stdio => stdio.args).pipe(Effect.provide(NodeServices.layer)))
const option = (name: string, fallback: string): string => {
  const at = argv.indexOf(`--${name}`)
  return at < 0 ? fallback : (argv[at + 1] ?? fallback)
}
const file = option('file', '')
if (file === '') throw new Error('--file <scratch.db> names the database to fill')
const messages = Number(option('messages', '70000'))
const bytes = Number(option('bytes', '108000000'))

/** The same numbers on every run, so two revisions search the same text. */
const random = (() => {
  let state = 42
  return () => (state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32
})()

/** Words as output has them: some in nearly every message, most in few. */
const word = (): string => `w${Math.floor(20_000 * random() ** 3).toString(36)}`

/** Most messages are short and a few very long, as tool output is. */
const lengths = (() => {
  const raw = Array.from({ length: messages }, () =>
    Math.min(400, Math.exp(1.6 * Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random()))),
  )
  const scale = bytes / raw.reduce((sum, length) => sum + length, 0)
  return raw.map(length => Math.ceil(length * scale))
})()

const textOf = (length: number): string => {
  const words: Array<string> = []
  for (let size = 0; size < length;) {
    const next = word()
    words.push(next)
    size += next.length + 1
  }
  return words.join(' ')
}

const fill = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const author = JSON.stringify({ id: 'claude', kind: 'agent', installation: null })
  for (const thread of ['long', 'other'])
    yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at) VALUES (${thread}, ${thread}, 'p', ${author}, 1000, 1000, NULL)`
  const insert = (thread: string, seq: number, parts: ReadonlyArray<MessagePart>) =>
    sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
      VALUES (${`${thread}-${seq}`}, ${thread}, ${seq}, ${JSON.stringify(parts)}, ${author}, NULL, ${`${thread}-${seq}`}, 1000)`
  yield* Effect.forEach(
    lengths,
    (length, index) => {
      const text = `${index === 5 ? 'oldest-needle ' : index === messages - 5 ? 'newest-needle ' : ''}${textOf(length)}`
      return insert('long', index + 1, [
        index % 2 === 0
          ? { _tag: 'ToolCall', callId: `c${index}`, tool: 'shell.run', input: { command: text } }
          : { _tag: 'ToolResult', callId: `c${index - 1}`, output: { stdout: text }, isError: false },
      ])
    },
    { discard: true },
  ).pipe(sql.withTransaction)
  yield* Effect.forEach(
    Array.from({ length: 200 }, (_, index) => index + 1),
    seq => insert('other', seq, [{ _tag: 'Text', text: textOf(400) }]),
    { discard: true },
  ).pipe(sql.withTransaction)
  yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`
})

const middle = (values: ReadonlyArray<number>): number => values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0

const database = SqlitePlatform.node({ filename: file })
const queries = ['newest-needle', 'oldest-needle', 'never-written', 'w1a2 wzz', 'w0', 'w0 w1 w2 w3 w4 w5']

const measure = (query: string) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ freeDiskBytes: () => Effect.succeed(0) })])
    const page = Effect.gen(function* () {
      const started = performance.now()
      yield* kernel.invoke(messagesList, { thread: 'other', limit: 50 })

      return performance.now() - started
    }).pipe(withInvocation(human('alice')))
    yield* page
    const alone = yield* Effect.forEach(Array.from({ length: 20 }), () => page)
    const search = kernel.invoke(threadsSearch, { thread: 'long', query, toolOutput: true }).pipe(withInvocation(human('alice')))
    const runs = [yield* held(search), yield* held(search), yield* held(search)]
    const pages: Array<number> = []
    const reader = yield* Effect.forkChild(Effect.forever(Effect.map(page, ms => pages.push(ms))))
    const beside = yield* held(search)
    yield* Effect.sync(() => reader.interruptUnsafe())
    const answer = runs[0]?.answer
    yield* Console.log(
      JSON.stringify({
        query,
        outputs: answer?.hits[0]?.outputs?.length ?? 0,
        matches: answer?.hits[0]?.matches ?? 0,
        notSearched: answer?.notSearched,
        heldFirstMs: Math.round(runs[0]?.longest ?? 0),
        heldWorstMs: Math.round(Math.max(...runs.map(run => run.longest))),
        firstMs: Math.round(runs[0]?.ms ?? 0),
        answerMs: Math.round(middle(runs.map(run => run.ms))),
        pageAloneMs: Number(middle(alone).toFixed(1)),
        pageBesideMs: Number(middle(pages).toFixed(1)),
        pageBesideWorstMs: Number(Math.max(...pages).toFixed(1)),
        pagesBeside: pages.length,
        answerBesideMs: Math.round(beside.ms),
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(Layer.fresh(database)))

const run = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* Effect.scoped(makeKernelWithBus([makeThreadsPlugin()]))
  if ((yield* sql`SELECT 1 FROM messages LIMIT 1`).length === 0) yield* fill
  yield* Effect.forEach(queries, measure, { concurrency: 1, discard: true })
})

await Effect.runPromise(run.pipe(Effect.provide(database), Effect.provide(NodeServices.layer), Effect.scoped))
