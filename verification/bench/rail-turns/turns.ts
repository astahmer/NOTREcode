/**
 * What the turn rail reads and draws on a thread of thousands of messages: the `threads.turns` query against the whole
 * history it replaces (`threads.replay`, which folds every message body), and the grouping that turns those rows into the
 * rail's marks.
 *
 *   node verification/bench/rail-turns/turns.ts [--messages 5000]
 *
 * Seeds a scratch SQLite file (a temp directory, removed at the end) with a generated thread — one person's message and one
 * answer per turn, a minute apart — then reports, as JSON lines: the turns read's time and payload, the cost of paging the
 * same thread through `messages.list` as a rail built from messages had to, and the time to group the turns into marks.
 * No assertion: numbers only.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { migrate } from '../../../packages/storage/src/index.ts'
import { SqlitePlatform } from '../../../packages/storage/src/platform-sqlite.ts'
import { makeStore, migrations } from '../../../plugins/threads/src/store.ts'
import { RailTurns } from '../../../plugins/threads/src/ui/rail-buckets.ts'

const Args = Schema.Struct({ messages: Schema.Int })
const argsOf = (argv: ReadonlyArray<string>): typeof Args.Type => {
  const at = argv.indexOf('--messages')
  const messages = at === -1 ? 5000 : Number(argv[at + 1])
  return { messages: Number.isFinite(messages) ? messages : 5000 }
}

const thread = 'bench-turn-rail'
const parts = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.Unknown)))
const author = (kind: string) => JSON.stringify({ id: kind === 'human' ? 'local' : 'agent', kind, installation: null })

/** A thread of `messages` messages: a person's line, then the answer that called two tools, repeated. */
const seed = (messages: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const start = 1_700_000_000_000
    yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
      VALUES (${thread}, 'A thread to measure', NULL, ${author('human')}, ${start}, ${start + messages}, NULL)`
    for (let seq = 1; seq <= messages; seq += 1) {
      const human = seq % 2 === 1
      const body = human
        ? parts([{ _tag: 'Text', text: `Question ${String(seq)}: what changed in this step of the work?` }])
        : parts([
            { _tag: 'Text', text: `Answer ${String(seq - 1)}: a helper moved and the tests still pass.` },
            { _tag: 'ToolCall', callId: `c${String(seq)}`, tool: 'fs.edit', input: { path: '/a.ts', body: 'x'.repeat(800) } },
            { _tag: 'ToolResult', callId: `c${String(seq)}`, output: { ok: true }, isError: false },
          ])
      yield* sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
        VALUES (${`m${String(seq)}`}, ${thread}, ${seq}, ${body}, ${author(human ? 'human' : 'agent')}, NULL, ${`c${String(seq)}`}, ${start + seq * 30_000})`
    }
  })

const time = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const started = performance.now()
    const value = yield* work

    return { value, ms: performance.now() - started }
  })

const run = Effect.gen(function* () {
  const args = argsOf(globalThis.process.argv.slice(2))
  // Nothing runs `fillTurns` here: the read works the turns out itself, as a one-shot command does.
  const store = makeStore({ sql: yield* SqlClient.SqlClient, turnsFilled: false })
  yield* migrate({ plugin: 'threads', migrations: [...migrations] })
  const seeded = yield* time(seed(args.messages))

  const reads = yield* Effect.forEach([1, 2, 3], () => time(store.listTurns({ thread })))
  const turns = reads[0]?.value.turns ?? []
  const payload = JSON.stringify({ thread, turns })
  // What a rail built from the loaded messages had to do: walk every page of the thread.
  const pages = yield* time(
    Effect.gen(function* () {
      let cursor: number | undefined
      let read = 0
      let bytes = 0
      for (;;) {
        const page = yield* store.listMessages({ thread, cursor, order: 'desc', limit: 500 })
        read += page.length
        bytes += JSON.stringify(page).length
        if (page.length < 500) return { messages: read, bytes }
        cursor = page.at(-1)?.seq
      }
    }),
  )
  const grouped = yield* time(Effect.sync(() => RailTurns.groupsOf(turns)))

  yield* Console.log(
    JSON.stringify({
      machine: `${globalThis.process.platform}-${globalThis.process.arch}`,
      messages: args.messages,
      seedMs: Math.round(seeded.ms),
      turns: turns.length,
      turnsMs: reads.map(read => Math.round(read.ms * 10) / 10),
      turnsBytes: payload.length,
      bytesPerTurn: Math.round(payload.length / Math.max(1, turns.length)),
      // What each field of the rows weighs in all, as JSON: what a lighter read would leave out.
      fieldBytes: {
        label: turns.reduce((sum, turn) => sum + JSON.stringify(turn.label).length, 0),
        preview: turns.reduce((sum, turn) => sum + JSON.stringify(turn.preview).length, 0),
        work: turns.reduce((sum, turn) => sum + JSON.stringify(turn.work ?? null).length, 0),
      },
      pagedMessagesMs: Math.round(pages.ms),
      pagedRead: pages.value,
      groupMs: Math.round(grouped.ms * 100) / 100,
      marks: grouped.value.length,
    }),
  )
})

await Effect.runPromise(
  run.pipe(
    Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)),
    Effect.catchCause(cause => Console.error(String(cause))),
  ),
)
