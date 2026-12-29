import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { scanOf, StatementCounts } from '@notrecode/storage/statement-counts'
import { Effect, Logger, Tracer } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import { type MessagePart, threadsSearch } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { ThreadSearch, ThreadSearchIndex } from '../src/search.ts'
import { migrations } from '../src/store.ts'
import { database } from './harness.ts'

const participant = JSON.stringify({ id: 'mirror', kind: 'human', installation: null })

/** A message row written the way the federation mirror writes one: straight into `messages`, with no search entry. */
const mirrored = (sql: SqlClient.SqlClient, seq: number) =>
  sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
    VALUES (${`m-${seq}`}, 't', ${seq}, ${JSON.stringify([{ _tag: 'Text', text: `mirrored ${seq}` }])}, ${participant}, NULL, 'corr', 1000)`

const entryIds = (sql: SqlClient.SqlClient) =>
  Effect.map(sql<{ id: string }>`SELECT id FROM thread_search_entries WHERE kind = 'message' ORDER BY id`, rows => rows.map(row => row.id))

/**
 * Every start scanned every message for a missing search entry: 0.9 s warm and 20-26 s cold on the owner's database
 * (2026-12-19), all of it on the serve's event loop. A start now reads only the messages past the last one it checked.
 */
describe('thread search backfill', () => {
  it.live('indexes the messages past its watermark, their words too, and never rescans the ones before it', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
        VALUES ('t', 'Mirrored', NULL, ${participant}, 1000, 1000, NULL)`
      yield* Effect.forEach([1, 2, 3], seq => mirrored(sql, seq), { discard: true })

      yield* ThreadSearchIndex.backfill(sql)
      assert.deepStrictEqual(yield* entryIds(sql), ['m-1', 'm-2', 'm-3'])

      yield* sql`DELETE FROM thread_search_entries WHERE id = 'm-1'`
      yield* mirrored(sql, 4)
      yield* ThreadSearchIndex.backfill(sql)

      assert.deepStrictEqual(yield* entryIds(sql), ['m-2', 'm-3', 'm-4'], 'm-1 sits below the watermark; m-4 is past it')
      const words = yield* sql<{ id: string }>`SELECT e.id FROM thread_search_words JOIN thread_search_entries e ON e.rowid = thread_search_words.rowid
        WHERE thread_search_words MATCH 'mirrored' AND e.kind = 'message' ORDER BY e.id`
      assert.deepStrictEqual(
        words.map(row => row.id),
        ['m-2', 'm-3', 'm-4'],
        'the words follow each entry the moment it is written or deleted, not at the next start',
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('checks 200 messages at a time with a rest after each, says once what it added, and looks at none of them again', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
        VALUES ('t', 'Mirrored', NULL, ${participant}, 1000, 1000, NULL)`
      const seqs = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)
      yield* sql.withTransaction(Effect.forEach(seqs(1, 450), seq => mirrored(sql, seq), { discard: true }))

      const logged: Array<string> = []
      const checkedPieces = Effect.gen(function* () {
        const pieces: Array<number> = []
        const rest = Effect.map(Effect.orDie(entryIds(sql)), ids => void pieces.push(ids.length))
        yield* ThreadSearchIndex.backfill(sql, { rest })

        return pieces
      }).pipe(Effect.provide(Logger.layer([Logger.make(entry => void logged.push(String(entry.message)))])))

      assert.deepStrictEqual(yield* checkedPieces, [200, 400, 450], 'the entries there are at each rest')
      assert.deepStrictEqual(logged, ['threads: search did not know the present text of 450 messages; it was added, and search finds them now'])

      assert.deepStrictEqual(yield* checkedPieces, [], 'every message is known: nothing to read, no rest')

      // Messages with their entry already, as every message of this plugin has: read once, never again, and nothing to say.
      yield* mirrored(sql, 451)
      yield* sql`INSERT INTO thread_search_entries (id, thread_id, kind, text) VALUES ('m-451', 't', 'message', 'mirrored 451')`
      assert.deepStrictEqual(yield* checkedPieces, [451])
      assert.deepStrictEqual(yield* checkedPieces, [])
      assert.strictEqual(logged.length, 1)
    }).pipe(Effect.provide(database)),
  )

  it.live('a message stored late with an older time is found by the next check; the walk over all finds a changed text, a lost entry and a reused row', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
        VALUES ('t', 'Mirrored', NULL, ${participant}, 1000, 1000, NULL)`
      yield* sql.withTransaction(Effect.forEach([1, 2, 3, 4], seq => mirrored(sql, seq), { discard: true }))
      const rest = Effect.void
      yield* ThreadSearchIndex.backfill(sql, { rest })

      yield* mirrored(sql, 5)
      yield* sql`UPDATE messages SET at = 1 WHERE id = 'm-5'`
      yield* ThreadSearchIndex.backfill(sql, { rest })
      assert.deepStrictEqual(yield* entryIds(sql), ['m-1', 'm-2', 'm-3', 'm-4', 'm-5'], 'the check follows the order of storing, not the time')

      yield* sql`UPDATE messages SET parts = ${JSON.stringify([{ _tag: 'Text', text: 'rewritten' }])} WHERE id = 'm-1'`
      yield* sql`DELETE FROM thread_search_entries WHERE id IN ('m-2', 'm-5')`
      // SQLite gives the next message the row of a deleted newest one, which the check has passed already.
      yield* sql`DELETE FROM messages WHERE id = 'm-5'`
      yield* mirrored(sql, 6)
      yield* ThreadSearchIndex.backfill(sql, { rest })
      assert.deepStrictEqual(yield* entryIds(sql), ['m-1', 'm-3', 'm-4'], 'none of the three is past the watermark')

      yield* ThreadSearchIndex.backfill(sql, { rest, every: 'message' })
      const entries = yield* sql<{ id: string; text: string }>`SELECT e.id, e.text FROM thread_search_words JOIN thread_search_entries e
        ON e.rowid = thread_search_words.rowid WHERE thread_search_words MATCH 'rewritten OR mirrored' AND e.kind = 'message' ORDER BY e.id`
      assert.deepStrictEqual(
        entries.map(row => `${row.id} ${row.text}`),
        ['m-1 rewritten', 'm-2 mirrored 2', 'm-3 mirrored 3', 'm-4 mirrored 4', 'm-6 mirrored 6'],
      )
      const places = yield* sql<{ source: string }>`SELECT source FROM thread_search_backfill`
      assert.deepStrictEqual(
        places.map(row => row.source),
        ['messages'],
        'the walk ended, so the next one starts at the first message',
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('a walk over all messages cut in the middle goes on from its place', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
        VALUES ('t', 'Mirrored', NULL, ${participant}, 1000, 1000, NULL)`
      yield* sql.withTransaction(
        Effect.forEach(
          Array.from({ length: 450 }, (_, index) => index + 1),
          seq => mirrored(sql, seq),
          { discard: true },
        ),
      )

      yield* Effect.exit(ThreadSearchIndex.backfill(sql, { rest: Effect.interrupt, every: 'message' }))
      assert.strictEqual((yield* entryIds(sql)).length, 200)

      let pieces = 0
      yield* ThreadSearchIndex.backfill(sql, { rest: Effect.sync(() => void (pieces += 1)), every: 'message' })
      assert.strictEqual(pieces, 2)
      assert.strictEqual((yield* entryIds(sql)).length, 450)
    }).pipe(Effect.provide(database)),
  )

  // 2026-12-26: a stop of 646 ms fell in the walk's 17 minutes, and nothing kept said how far it was or how long a piece took.
  it.live('a walk over all messages is one span that counts what it looked at, also when it was cut; a check of the newest has none', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
        VALUES ('t', 'Mirrored', NULL, ${participant}, 1000, 1000, NULL)`
      yield* sql.withTransaction(
        Effect.forEach(
          Array.from({ length: 450 }, (_, index) => index + 1),
          seq => mirrored(sql, seq),
          { discard: true },
        ),
      )
      const spans: Array<Tracer.NativeSpan> = []
      const recording = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          if (span.name.startsWith('threads ')) spans.push(span)
          return span
        },
      })
      const walk = (options: Parameters<typeof ThreadSearchIndex.backfill>[1]) =>
        Effect.exit(ThreadSearchIndex.backfill(sql, options)).pipe(Effect.provideService(Tracer.Tracer, recording))

      yield* walk({ rest: Effect.interrupt, every: 'message' })
      yield* walk({ rest: Effect.void, every: 'message' })
      yield* walk({ rest: Effect.void })

      assert.deepStrictEqual(
        spans.map(span => [span.name, span.attributes.get('pieces'), span.attributes.get('messages')]),
        [
          ['threads search check', 1, 200],
          ['threads search check', 2, 250],
        ],
      )
      assert.isTrue(spans.every(span => typeof span.attributes.get('longestMs') === 'number'))
      assert.deepStrictEqual(
        spans.map(span => span.status._tag),
        ['Ended', 'Ended'],
      )
    }).pipe(Effect.provide(database)),
  )

  // 2026-12-25, a copy of the owner's database: each piece of 200 walked the ids of all 798,746 messages, 120 ms instead of 1.6.
  it.live('a piece opens the messages of its own range, not every one', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
        VALUES ('t', 'Mirrored', NULL, ${participant}, 1000, 1000, NULL)`
      yield* mirrored(sql, 1)
      yield* StatementCounts.start(sql)
      yield* ThreadSearchIndex.backfill(sql, { rest: Effect.void, every: 'message' })

      const compared = (StatementCounts.read(sql)?.statements ?? []).filter(each => each.sent.includes('json_each(m.parts)'))
      assert.strictEqual(compared.length, 3, 'one looks for a difference, one updates the entries it holds, one adds the missing ones')
      const plans = yield* Effect.forEach(compared, each =>
        sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${each.sent}`,
          Array.from(each.sent.matchAll(/\?/gu), () => 1),
        ),
      )
      assert.deepStrictEqual(
        plans.flat().flatMap(step => scanOf(step.detail) ?? []),
        [],
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

const background = JSON.stringify({ id: 'agent-loop', kind: 'service', installation: null })
const stopped: ReadonlyArray<MessagePart> = [{ _tag: 'Text', text: 'stopped a background command: pnpm harbour.', redacted: 'stopped a background command.' }]

/** A message stored with its parts and author as a writer leaves them, and no search entry. */
const storedMessage = (sql: SqlClient.SqlClient, seq: number, parts: ReadonlyArray<MessagePart>, author: string) =>
  sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
    VALUES (${`s-${seq}`}, 't', ${seq}, ${JSON.stringify(parts)}, ${author}, NULL, 'corr', 1000)`

const addThread = (sql: SqlClient.SqlClient) => sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
  VALUES ('t', 'Background', NULL, ${participant}, 1000, 1000, NULL)`

const messageTexts = (sql: SqlClient.SqlClient) =>
  sql<{ id: string; text: string }>`SELECT id, text FROM thread_search_entries WHERE kind = 'message' ORDER BY id`

const wordsFound = (sql: SqlClient.SqlClient, query: string) =>
  Effect.map(
    sql<{ id: string }>`SELECT e.id FROM thread_search_words JOIN thread_search_entries e ON e.rowid = thread_search_words.rowid
      WHERE thread_search_words MATCH ${query} AND e.kind = 'message' ORDER BY e.id`,
    rows => rows.map(row => row.id),
  )

/**
 * Background command messages whose entries hold their stored text, listed as the entries a service wrote. The index
 * words follow them, as they do for entries written by a running server.
 */
const seedStored = (sql: SqlClient.SqlClient, count: number) =>
  Effect.forEach(
    Array.from({ length: count }, (_, index) => index + 1),
    seq =>
      Effect.gen(function* () {
        yield* storedMessage(sql, seq, stopped, background)
        yield* sql`INSERT INTO thread_search_entries (id, thread_id, kind, text) VALUES (${`s-${seq}`}, 't', 'message', 'stopped a background command: pnpm harbour.')`
        yield* sql`INSERT INTO thread_search_inserted (entry) SELECT rowid FROM thread_search_entries WHERE id = ${`s-${seq}`}`
      }),
    { discard: true },
  )

describe('thread search keeps the words a reader is shown', () => {
  it.live('the start check and the walk over all messages keep the shown words, and a message without an entry gets them', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* addThread(sql)
      const mixed: ReadonlyArray<MessagePart> = [
        { _tag: 'Text', text: 'first stored', redacted: 'first shown' },
        { _tag: 'Text', text: 'second words' },
      ]
      const emptied: ReadonlyArray<MessagePart> = [{ _tag: 'Text', text: 'hidden only', redacted: '' }]
      yield* storedMessage(sql, 1, stopped, background)
      yield* storedMessage(sql, 2, mixed, participant)
      yield* storedMessage(sql, 3, emptied, participant)

      yield* ThreadSearchIndex.backfill(sql)
      const shown = [
        { id: 's-1', text: 'stopped a background command.' },
        { id: 's-2', text: 'first shown second words' },
      ]
      assert.deepStrictEqual(yield* messageTexts(sql), shown, 'a message whose shown words are empty has no entry')
      assert.strictEqual(ThreadSearch.textOfParts(mixed), 'first shown second words', 'the SQL check and the index give the same words')
      assert.strictEqual(ThreadSearch.textOfParts(emptied), '')

      yield* ThreadSearchIndex.backfill(sql)
      yield* ThreadSearchIndex.backfill(sql, { rest: Effect.void, every: 'message' })
      assert.deepStrictEqual(yield* messageTexts(sql), shown, 'neither check replaces the shown words with the stored ones')

      yield* sql`DELETE FROM thread_search_entries WHERE id = 's-1'`
      yield* ThreadSearchIndex.backfill(sql, { rest: Effect.void, every: 'message' })
      assert.deepStrictEqual(yield* messageTexts(sql), shown, 'a message without its entry is written with the shown words')
    }).pipe(Effect.provide(database)),
  )

  it.live('holds the shown words in the entries of background commands, keeping their rows and the words of the index', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* addThread(sql)
      yield* seedStored(sql, 25)
      const rowids = (yield* sql<{ rowid: number }>`SELECT rowid FROM thread_search_entries ORDER BY rowid`).map(row => row.rowid)
      assert.strictEqual((yield* wordsFound(sql, 'harbour')).length, 25)

      yield* ThreadSearchIndex.holdShownWords(sql)
      assert.deepStrictEqual(
        (yield* sql<{ rowid: number }>`SELECT rowid FROM thread_search_entries ORDER BY rowid`).map(row => row.rowid),
        rowids,
      )
      assert.deepStrictEqual(yield* wordsFound(sql, 'harbour'), [], 'the stored words are gone from the index')
      assert.strictEqual((yield* wordsFound(sql, 'stopped')).length, 25)
      assert.strictEqual(new Set((yield* messageTexts(sql)).map(row => row.text)).size, 1)
      assert.strictEqual((yield* messageTexts(sql))[0]?.text, 'stopped a background command.')
    }).pipe(Effect.provide(database)),
  )

  it.live('a correction cut after its first batch goes on from its place and finishes the rest', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* addThread(sql)
      yield* seedStored(sql, 25)

      let batches = 0
      const stopAfterFirst = Effect.suspend(() => {
        batches += 1
        return batches === 1 ? Effect.interrupt : Effect.void
      })
      yield* Effect.exit(ThreadSearchIndex.holdShownWords(sql, { rest: stopAfterFirst }))
      const corrected = (yield* messageTexts(sql)).filter(row => row.text === 'stopped a background command.')
      assert.strictEqual(corrected.length, 10, 'the first batch of 10 entries was committed with its place')

      yield* ThreadSearchIndex.holdShownWords(sql)
      assert.strictEqual((yield* messageTexts(sql)).filter(row => row.text === 'stopped a background command.').length, 25)
      assert.deepStrictEqual(yield* wordsFound(sql, 'harbour'), [])
    }).pipe(Effect.provide(database)),
  )

  it.live('once it is finished, the next start leaves every entry it has passed as it is', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* addThread(sql)
      yield* seedStored(sql, 25)
      yield* ThreadSearchIndex.holdShownWords(sql)

      // Below the place the last start reached: a start that rewrote it would bring back the stored text.
      yield* sql`UPDATE thread_search_entries SET text = 'hand set below the place' WHERE id = 's-3'`
      yield* ThreadSearchIndex.holdShownWords(sql)
      const texts = yield* messageTexts(sql)
      assert.strictEqual(texts.find(row => row.id === 's-3')?.text, 'hand set below the place')
      assert.strictEqual(texts.filter(row => row.text === 'stopped a background command.').length, 24)
    }).pipe(Effect.provide(database)),
  )

  it.live('the first search after setup, before the index is built, finds no word a reader is not shown', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      yield* addThread(sql)
      yield* seedStored(sql, 3)

      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const stored = yield* kernel.invoke(threadsSearch, { query: 'harbour' })
      assert.deepStrictEqual(stored.hits, [], 'the setup held the shown words before any search could answer')
      const shown = yield* kernel.invoke(threadsSearch, { query: 'stopped' })
      assert.include(JSON.stringify(shown.hits), 'stopped a background command.')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('after the start, entries whose service notes are not written yet hold the shown words', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      yield* addThread(sql)
      yield* seedStored(sql, 3)
      // An older database: its entries were never noted, so the list of service entries is empty when the start runs.
      yield* sql`DELETE FROM thread_search_inserted`
      yield* sql`DELETE FROM thread_search_backfill WHERE source = 'authors'`

      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const stored = yield* kernel.invoke(threadsSearch, { query: 'harbour' })
      assert.deepStrictEqual(stored.hits, [], 'the start noted the entries before it held their shown words')
      assert.deepStrictEqual(
        (yield* messageTexts(sql)).map(row => row.text),
        ['stopped a background command.', 'stopped a background command.', 'stopped a background command.'],
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

/** Statements that take SQLite's write lock outside a transaction, as boot-behind-writer counts them. */
const writes = /^\s*(INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP|CREATE (?!(TABLE|INDEX|UNIQUE INDEX|TRIGGER|VIEW|VIRTUAL TABLE) IF NOT EXISTS))/i

/** The statements a run sends to the database that write, as their SQL. */
const writesOf = <A, E, R>(run: Effect.Effect<A, E, R>) => {
  const seen: Array<string> = []
  const watch: Statement.Transformer = (statement, _constructor, _fiber) =>
    Effect.sync(() => {
      seen.push(statement.compile()[0])
      return statement
    })
  return Effect.map(Effect.provideService(run, Statement.CurrentTransformer, watch), () => seen.filter(sql => writes.test(sql)).map(sql => sql.slice(0, 120)))
}

describe('thread search keeps the shown words once per database', () => {
  it.live('a second start writes nothing, and an entry written after the first start holds the shown words', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* addThread(sql)
      yield* seedStored(sql, 3)
      yield* ThreadSearchIndex.holdShownWordsOnce(sql)

      // The writer stores a service message with its entry, holding the words a reader is shown, and notes the entry.
      yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
        VALUES ('t2', 'Later', NULL, ${participant}, 2000, 2000, NULL)`
      yield* sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
        VALUES ('s-9', 't2', 1, ${JSON.stringify(stopped)}, ${background}, NULL, 'corr', 2000)`
      yield* sql`INSERT INTO thread_search_entries (id, thread_id, kind, text) VALUES ('s-9', 't2', 'message', ${ThreadSearch.textOfParts(stopped)})`
      yield* sql`INSERT INTO thread_search_inserted (entry) SELECT rowid FROM thread_search_entries WHERE id = 's-9'`

      const written = yield* writesOf(ThreadSearchIndex.holdShownWordsOnce(sql))
      assert.deepStrictEqual(written, [], 'a start after the mark only reads the mark, also with a noted entry present')
      assert.deepStrictEqual(
        (yield* messageTexts(sql)).find(row => row.id === 's-9'),
        { id: 's-9', text: 'stopped a background command.' },
        'the entry written after the first start holds the shown words',
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('a hold cut before its end leaves no mark, and the next start finishes and marks', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* addThread(sql)
      yield* seedStored(sql, 25)

      yield* Effect.exit(ThreadSearchIndex.holdShownWordsOnce(sql, { rest: Effect.interrupt }))
      const marks = yield* sql<{ source: string }>`SELECT source FROM thread_search_backfill WHERE source = 'shown words done'`
      assert.deepStrictEqual(marks, [], 'the cut start left no mark, so the next one runs the hold again')

      yield* ThreadSearchIndex.holdShownWordsOnce(sql)
      assert.strictEqual((yield* messageTexts(sql)).filter(row => row.text === 'stopped a background command.').length, 25)
      assert.deepStrictEqual(yield* wordsFound(sql, 'harbour'), [])
      const marked = yield* sql<{ source: string }>`SELECT source FROM thread_search_backfill WHERE source = 'shown words done'`
      assert.strictEqual(marked.length, 1)
    }).pipe(Effect.provide(database)),
  )
})

describe('thread search backfill replaces the words of an entry whose text changed in place', () => {
  it.live('an entry the walk corrects holds the new words and not the old ones', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations })
      assert.isTrue(yield* ThreadSearchIndex.prepare(sql))
      yield* addThread(sql)
      yield* storedMessage(sql, 1, [{ _tag: 'Text', text: 'alpha beta' }], participant)
      yield* ThreadSearchIndex.backfill(sql, { rest: Effect.void, every: 'message' })
      assert.deepStrictEqual(yield* wordsFound(sql, 'alpha'), ['s-1'], 'the first walk indexes the stored words')

      yield* sql`UPDATE messages SET parts = ${JSON.stringify([{ _tag: 'Text', text: 'gamma beta' }])} WHERE id = 's-1'`
      yield* ThreadSearchIndex.backfill(sql, { rest: Effect.void, every: 'message' })

      assert.deepStrictEqual(yield* wordsFound(sql, 'gamma'), ['s-1'], 'the new words are found')
      assert.deepStrictEqual(yield* wordsFound(sql, 'alpha'), [], 'the old words are not found under the same entry')
      assert.deepStrictEqual(yield* messageTexts(sql), [{ id: 's-1', text: 'gamma beta' }])
    }).pipe(Effect.provide(database)),
  )
})
