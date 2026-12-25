/**
 * How long one search holds the server: the longest stretch in which nothing else ran, and the time to the answer.
 *
 *   node verification/bench/thread-search/search.ts --file <scratch.db> --words <en.txt,fr.txt> [--entries 300000] [--answers <out.json>]
 *
 * The first run fills the file with made-up threads. Their words come from frequency lists, one `word count` per line, so a
 * word and a beginning of words are as common as in real text. A later run finds it filled. Each query runs three times on a
 * connection of its own, with the index and without it (a server that still builds it). One JSON line per query; on Linux
 * `reads` counts the reads the first run asked the system for. `--answers` keeps what was found, to compare two revisions.
 * No assertion: numbers only.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernelWithBus } from '../../../packages/events-bus/src/testing.ts'
import { SqlitePlatform } from '../../../packages/kernel/test/database.ts'
import { withInvocation } from '@notrecode/kernel/invocation'
import { human } from '../../../packages/kernel/test/invocation.ts'
import { Console, Effect, FileSystem, Layer, Stdio } from 'effect'
import { SqlClient } from 'effect/sql'
import { threadsSearch } from '../../../plugins/threads/src/contracts.ts'
import { makeThreadsPlugin } from '../../../plugins/threads/src/index.ts'
import { held } from './held.ts'

const argv = await Effect.runPromise(Effect.flatMap(Stdio.Stdio, stdio => stdio.args).pipe(Effect.provide(NodeServices.layer)))
const option = (name: string, fallback: string): string => {
  const at = argv.indexOf(`--${name}`)
  return at < 0 ? fallback : (argv[at + 1] ?? fallback)
}
const file = option('file', '')
const entries = Number(option('entries', '300000'))
const threads = 3_000
const repeats = 3

/** The same numbers on every run, so two revisions search the same text. */
const random = (() => {
  let state = 42
  return () => (state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32
})()

/** Every word as often as its list says, of about a million. */
const vocabulary = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const lists = yield* Effect.forEach(option('words', '').split(','), name => fs.readFileString(name))

  return lists.flatMap(list => {
    const words = list.split('\n').flatMap(line => {
      const [word, count] = line.split(' ')
      return word === undefined || count === undefined ? [] : [{ word, count: Number(count) }]
    })
    const total = words.reduce((sum, { count }) => sum + count, 0)
    return words.flatMap(({ word, count }) => Array.from({ length: Math.ceil((count / total) * 500_000) }, () => word))
  })
})

/** The reads this process has asked for, where the system says (Linux). */
const readsSoFar = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const said = yield* Effect.orElseSucceed(fs.readFileString('/proc/self/io'), () => '')
  const count = /syscr: (\d+)/u.exec(said)?.[1]

  return count === undefined ? undefined : Number(count)
})

/** Median about 40 words, some 4,000. */
const message = (words: ReadonlyArray<string>): string => {
  const normal = Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random())
  const length = Math.min(4_000, Math.max(3, Math.floor(Math.exp(3.7 + 1.3 * normal))))
  return Array.from({ length }, () => words[Math.floor(random() * words.length)]).join(' ')
}

const fill = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const words = yield* vocabulary
  const author = JSON.stringify({ id: 'alice', kind: 'human', installation: null })
  yield* Effect.forEach(
    Array.from({ length: threads }, (_, i) => i),
    i => sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
      VALUES (${`t${i}`}, ${`Thread ${i}`}, ${`p${i % 50}`}, ${author}, 1000, ${Math.floor(random() * 1e9)}, NULL)`,
    { discard: true },
  ).pipe(sql.withTransaction)
  const seqs = new Map<string, number>()
  for (let from = 0; from < entries; from += 5_000)
    yield* Effect.gen(function* () {
      const rows = Array.from({ length: Math.min(5_000, entries - from) }, (_, i) => {
        // Half of the messages are in thirty long threads.
        const thread = `t${Math.floor(random() * (random() < 0.5 ? 30 : threads))}`
        const seq = (seqs.get(thread) ?? 0) + 1
        seqs.set(thread, seq)
        return { id: `m${from + i}`, thread, seq, text: message(words) }
      })
      const all = JSON.stringify(rows)
      yield* sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
        SELECT value ->> 'id', value ->> 'thread', value ->> 'seq', json_array(json_object('_tag', 'Text', 'text', value ->> 'text')), ${author}, NULL, value ->> 'id', 1000
        FROM json_each(${all})`
      yield* sql`INSERT INTO thread_search_entries (id, thread_id, kind, text)
        SELECT value ->> 'id', value ->> 'thread', 'message', value ->> 'text' FROM json_each(${all})`
    }).pipe(sql.withTransaction)
  yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`
})

const queries: ReadonlyArray<{ readonly query: string; readonly project?: string; readonly thread?: string }> = [
  { query: 'you' },
  { query: 'house' },
  { query: 's' },
  { query: 'to' },
  { query: 'the' },
  { query: 'con' },
  { query: 'par' },
  { query: 'house garden window' },
  { query: 'you, are-you' },
  { query: 'house xylophone' },
  { query: 'house garden xylophone' },
  { query: 'the house and some people know what time they were there' },
  { query: 'house', project: 'p49' },
  { query: 'xylophone' },
  { query: 'zebra' },
  { query: 'the house', thread: 't0' },
  { query: 's', thread: 't0' },
]

const database = SqlitePlatform.node({ filename: file })
const answers: Array<unknown> = []

const measure = (index: boolean) =>
  Effect.forEach(
    queries,
    input =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ freeDiskBytes: () => Effect.succeed(0) })])
        const before = yield* readsSoFar
        const runs = [yield* held(kernel.invoke(threadsSearch, input).pipe(withInvocation(human('alice'))))]
        const after = yield* readsSoFar
        while (runs.length < repeats) runs.push(yield* held(kernel.invoke(threadsSearch, input).pipe(withInvocation(human('alice')))))
        const hits = runs[0]?.answer.hits ?? []
        answers.push({ index, ...input, hits: hits.map(hit => ({ ...hit, thread: hit.thread.id })) })
        yield* Console.log(
          JSON.stringify({
            index,
            ...input,
            hits: hits.length,
            matches: hits.reduce((sum, hit) => sum + (hit.matches ?? 0), 0),
            heldFirstMs: Math.round(runs[0]?.longest ?? 0),
            heldWorstMs: Math.round(Math.max(...runs.map(run => run.longest))),
            answerMs: Math.round(runs.map(run => run.ms).toSorted((a, b) => a - b)[1] ?? 0),
            reads: before === undefined || after === undefined ? undefined : after - before,
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(Layer.fresh(database))),
    { concurrency: 1, discard: true },
  )

const filled = '025-thread-search-words'

const run = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const fs = yield* FileSystem.FileSystem
  yield* Effect.scoped(makeKernelWithBus([makeThreadsPlugin()]))
  if ((yield* sql`SELECT 1 FROM thread_search_entries LIMIT 1`).length === 0) yield* fill
  yield* measure(true)
  // A server whose index is not whole yet searches the text itself.
  const [row] = yield* sql<{ applied_at: number }>`SELECT applied_at FROM _migrations WHERE plugin = 'threads' AND id = ${filled}`
  yield* sql`DELETE FROM _migrations WHERE plugin = 'threads' AND id = ${filled}`
  yield* Effect.ensuring(
    measure(false),
    Effect.orDie(sql`INSERT INTO _migrations (plugin, id, applied_at) VALUES ('threads', ${filled}, ${row?.applied_at ?? 0})`),
  )
  const kept = option('answers', '')
  if (kept !== '') yield* fs.writeFileString(kept, JSON.stringify(answers, null, 1))
})

if (file === '' || option('words', '') === '')
  throw new Error('--file <scratch.db> and --words <list,list> name the database to fill and the words to fill it with')
await Effect.runPromise(run.pipe(Effect.provide(database), Effect.provide(NodeServices.layer), Effect.scoped))
