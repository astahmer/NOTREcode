import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { temporaryDatabaseFile } from '@notrecode/kernel-test/database'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { statementPlans } from '@notrecode/storage/testing'
import { Effect, Fiber, Layer, Logger, Option } from 'effect'
import { TestClock } from 'effect/testing'
import { SqlClient } from 'effect/sql'
import { threadsSearch } from '../src/contracts.ts'
import { makeThreadsPlugin, threadsPlugin } from '../src/index.ts'
import { ThreadSearchIndex } from '../src/search.ts'
import { migrations } from '../src/store.ts'
import { alice, database } from './harness.ts'

/** More than two of the ranges an index is filled in. */
const entries = 1_200

/** A database as the build before this index left it: entries, and an index that keeps its own copy of their text. */
const earlier = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'threads', migrations })
  yield* sql`INSERT INTO threads (id, title, project, created_by, created_at, updated_at, archived_at)
    VALUES ('t', 'Thread', NULL, ${JSON.stringify({ id: 'mirror', kind: 'human', installation: null })}, 1000, 1000, NULL)`
  yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${entries})
    INSERT INTO thread_search_entries (id, thread_id, kind, text) SELECT 'm-' || i, 't', 'message', 'entry word' || i FROM n`
  yield* sql`CREATE VIRTUAL TABLE threads_search_fts USING fts5(entry_id UNINDEXED, thread_id UNINDEXED, kind UNINDEXED, text)`
  yield* sql`INSERT INTO threads_search_fts (entry_id, thread_id, kind, text) SELECT id, thread_id, kind, text FROM thread_search_entries`

  return sql
})

/** The entries one word finds, by the rowid the index and the entries share. */
const found = (sql: SqlClient.SqlClient, word: string) =>
  Effect.map(
    sql<{ id: string }>`SELECT e.id FROM thread_search_words JOIN thread_search_entries e ON e.rowid = thread_search_words.rowid
      WHERE thread_search_words MATCH ${word} ORDER BY e.id`,
    rows => rows.map(row => row.id),
  )

const filled = (sql: SqlClient.SqlClient) => Effect.map(sql<{ rows: number }>`SELECT count(*) AS rows FROM thread_search_words`, rows => rows[0]?.rows ?? 0)

const earlierIndex = (sql: SqlClient.SqlClient) => Effect.map(sql`SELECT 1 FROM sqlite_master WHERE name = 'threads_search_fts'`, rows => rows.length > 0)

/** What a server of the earlier build does for one message: its entry, then the row of its own index. */
const earlierSend = (sql: SqlClient.SqlClient, id: string, word: string) =>
  Effect.gen(function* () {
    yield* sql`INSERT INTO thread_search_entries (id, thread_id, kind, text) VALUES (${id}, 't', 'message', ${word})`
    yield* sql`INSERT INTO threads_search_fts (entry_id, thread_id, kind, text) VALUES (${id}, 't', 'message', ${word})`
  }).pipe(sql.withTransaction)

/** The same server renaming an entry, and deleting one. */
const earlierEdit = (sql: SqlClient.SqlClient, id: string, word: string) =>
  Effect.gen(function* () {
    yield* sql`UPDATE thread_search_entries SET text = ${word} WHERE id = ${id}`
    yield* sql`UPDATE threads_search_fts SET text = ${word} WHERE entry_id = ${id}`
  }).pipe(sql.withTransaction)

const earlierDelete = (sql: SqlClient.SqlClient, id: string) =>
  Effect.gen(function* () {
    yield* sql`DELETE FROM threads_search_fts WHERE entry_id = ${id}`
    yield* sql`DELETE FROM thread_search_entries WHERE id = ${id}`
  }).pipe(sql.withTransaction)

/** The fill of a server that has room. */
const fill = (sql: SqlClient.SqlClient) => ThreadSearchIndex.fill(sql, { freeDiskBytes: Option.none() })

/** The clock stands still, so a fill stops at its first pause, after one range. */
const firstRange = (sql: SqlClient.SqlClient) =>
  Effect.repeat(
    Effect.andThen(
      Effect.yieldNow,
      sql`SELECT 1 FROM sqlite_master WHERE name = 'thread_search_words'`.pipe(Effect.flatMap(made => (made.length === 0 ? Effect.succeed(0) : filled(sql)))),
    ),
    { until: rows => rows > 0 },
  )

/** Moves the clock a second at a time until `done`: work that opens a connection of its own is not on the test's clock. */
const passing = <E>(done: Effect.Effect<boolean, E>, times: number) =>
  Effect.repeat(Effect.andThen(TestClock.adjust('1 second'), Effect.andThen(Effect.yieldNow, done)), { until: isDone => isDone, times })

/** What `work` answers, once the clock has passed its pauses: it yields between them, so one move of the clock would miss the later ones. */
const finished = <A, E>(work: Fiber.Fiber<A, E>) =>
  Effect.andThen(
    passing(
      Effect.sync(() => work.pollUnsafe() !== undefined),
      600,
    ),
    Fiber.join(work),
  )

const gibibyte = 1024 ** 3

describe('the words of the search entries', () => {
  it.effect.each([{ cut: false }, { cut: true }])('what an earlier build writes, edits and deletes during the fill is found as it left it: %j', ({ cut }) =>
    Effect.gen(function* () {
      const sql = yield* earlier
      const first = yield* Effect.forkChild(fill(sql))
      yield* firstRange(sql)
      if (cut) yield* Fiber.interrupt(first)
      assert.strictEqual(yield* filled(sql), 200, 'whole ranges only')

      // m-7 and m-8 have their words already; m-1100 and m-1101 still wait for theirs.
      yield* earlierSend(sql, 'late', 'latecomer')
      yield* earlierEdit(sql, 'm-7', 'editedearly')
      yield* earlierEdit(sql, 'm-1100', 'editedahead')
      yield* earlierDelete(sql, 'm-8')
      yield* earlierDelete(sql, 'm-1101')
      yield* earlierSend(sql, 'gone', 'shortlived')
      yield* earlierDelete(sql, 'gone')

      const rest = cut ? yield* Effect.forkChild(fill(sql)) : first
      assert.isTrue(yield* finished(rest))

      assert.strictEqual(yield* filled(sql), entries - 1)
      for (const [word, ids] of [
        ['word1200', ['m-1200']],
        ['latecomer', ['late']],
        ['editedearly', ['m-7']],
        ['editedahead', ['m-1100']],
        ['word7', []],
        ['word1100', []],
        ['word8', []],
        ['word1101', []],
        ['shortlived', []],
      ] as const)
        assert.deepStrictEqual(yield* found(sql, word), [...ids], word)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a server answers and searches before the fill, and takes the index once it is whole', () =>
    Effect.gen(function* () {
      const sql = yield* earlier
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ freeDiskBytes: () => Effect.succeed(100 * gibibyte) })])
      const search = (query: string) =>
        Effect.map(kernel.invoke(threadsSearch, { query }).pipe(withInvocation(alice)), result => result.hits.map(hit => [hit.thread.id, hit.matches]))
      const made = Effect.map(sql`SELECT 1 FROM _migrations WHERE id = '025-thread-search-words'`, rows => rows.length > 0)
      assert.isFalse(yield* made, 'the start did not wait for the fill')
      assert.deepStrictEqual(yield* search('word1200'), [['t', 1]])
      // LIKE finds a word inside another, the index only from its start: which one answered shows here.
      assert.deepStrictEqual(yield* search('ord1200'), [['t', 1]])

      yield* passing(made, 600)
      yield* passing(
        Effect.map(search('ord1200'), hits => hits.length === 0),
        600,
      )
      assert.deepStrictEqual(yield* search('ord1200'), [])
      assert.deepStrictEqual(yield* search('word1200'), [['t', 1]])
    }).pipe(Effect.provide(database)),
  )

  it.effect.each([
    { ends: 'with the index', free: 100 * gibibyte },
    { ends: 'without room for one', free: gibibyte },
  ])('a search says that the index is on its way, over all threads and in one, until the fill ends $ends', ({ free }) =>
    Effect.gen(function* () {
      yield* earlier
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ freeDiskBytes: () => Effect.succeed(free) })])
      const note = (thread?: string) =>
        Effect.map(
          kernel.invoke(threadsSearch, { query: 'word1200', ...(thread === undefined ? {} : { thread }) }).pipe(withInvocation(alice)),
          answer => answer.note,
        )
      const preparing = 'Still preparing search; older messages may take a moment'
      assert.deepStrictEqual([yield* note(), yield* note('t')], [preparing, preparing])

      yield* passing(
        Effect.map(note(), said => said === undefined),
        600,
      )
      assert.deepStrictEqual([yield* note(), yield* note('t')], [undefined, undefined])
    }).pipe(Effect.provide(database)),
  )

  const earlierBuilds = [
    { build: 'before the turns', missing: ['022-thread-turns', '024-thread-turn-work'] },
    { build: 'with the turns, before their work', missing: ['024-thread-turn-work'] },
    { build: 'with both', missing: [] },
  ]

  it.effect.each(earlierBuilds)('a database of a build $build gets what it lacks with the start, the words after it, and keeps its entries', ({ missing }) =>
    Effect.gen(function* () {
      const sql = yield* earlier
      // None of these builds knew who opened a turn, or which part of a thread its turns cover.
      const later = ['027-turn-authors', '029-thread-turn-spans']
      yield* Effect.forEach([...missing, ...later], id => sql`DELETE FROM _migrations WHERE plugin = 'threads' AND id = ${id}`)
      yield* sql`DROP TRIGGER thread_turn_reads_added`
      yield* sql`DROP TABLE thread_turn_spans`
      yield* sql`ALTER TABLE thread_turns DROP COLUMN author_id`
      if (missing.includes('022-thread-turns')) {
        yield* sql`DROP TABLE thread_turns`
        yield* sql`DROP TABLE thread_turn_reads`
      } else if (missing.length > 0) {
        yield* sql`ALTER TABLE thread_turns DROP COLUMN work`
        yield* sql`ALTER TABLE thread_turn_reads DROP COLUMN with_work`
      }
      yield* makeKernelWithBus([threadsPlugin])
      const applied = Effect.map(
        sql<{ id: string }>`SELECT id FROM _migrations WHERE id IN ('022-thread-turns', '024-thread-turn-work', '025-thread-search-words') ORDER BY rowid`,
        rows => rows.map(row => row.id),
      )
      const turns = ['022-thread-turns', '024-thread-turn-work']
      assert.deepStrictEqual(yield* applied, turns, 'the turns come with the start, the words after it')
      assert.deepStrictEqual(yield* sql`SELECT work FROM thread_turns`, [])
      // The entries first, then the title the thread had none for.
      yield* passing(
        // The table is not there before the fill starts.
        Effect.map(
          Effect.orElseSucceed(filled(sql), () => 0),
          rows => rows === entries + 1,
        ),
        600,
      )
      assert.deepStrictEqual(yield* applied, [...turns, '025-thread-search-words'])
      assert.deepStrictEqual(yield* found(sql, 'word7'), ['m-7'])
    }).pipe(Effect.provide(database)),
  )

  it.live('a slow disk lengthens the fill, not a step: no statement reads every entry, and the log is copied every five steps', () =>
    Effect.gen(function* () {
      const sql = yield* earlier
      const plans = yield* statementPlans(sql, fill(sql), statement => /^SELECT[^;]*FROM thread_search_entries|wal_checkpoint/u.test(statement.trim()))
      const reads = plans.filter(plan => !plan.statement.includes('wal_checkpoint'))
      assert.isNotEmpty(reads)
      assert.deepStrictEqual(
        reads.flatMap(plan => plan.steps.filter(step => step.startsWith('SCAN'))),
        [],
      )
      // 1,200 entries are six steps: before the first, and after the fifth.
      assert.strictEqual(plans.length - reads.length, 2)
    }).pipe(Effect.provide(database)),
  )

  it.effect('without 5 GB left beside it the fill does not start, says so once, and a later start with room fills', () =>
    Effect.gen(function* () {
      const sql = yield* earlier
      const lines: Array<string> = []
      const logger = Logger.make(options => {
        if (options.logLevel === 'Warn') lines.push(String(options.message))
      })
      const start = (free: number) =>
        ThreadSearchIndex.fill(sql, { freeDiskBytes: Option.some(() => Effect.succeed(free)) }).pipe(Effect.provide(Logger.layer([logger])))

      assert.isFalse(yield* start(5 * gibibyte))
      assert.isTrue(yield* earlierIndex(sql))
      assert.deepStrictEqual(yield* sql`SELECT name FROM sqlite_master WHERE name LIKE 'thread_search_words%'`, [], 'nothing was written')
      assert.strictEqual(lines.length, 1)
      assert.match(lines[0] ?? '', /waits for disk space: 5\.0 GB are free, 5\.1 GB are needed\. Free some space, then restart the server/u)
      assert.isFalse(yield* ThreadSearchIndex.prepare(sql), 'search goes on reading the text')

      const later = yield* Effect.forkChild(start(6 * gibibyte))
      assert.isTrue(yield* finished(later))
      assert.deepStrictEqual(yield* found(sql, 'word1200'), ['m-1200'])
      assert.strictEqual(lines.length, 1)
    }).pipe(Effect.provide(database)),
  )

  it.live('a start over a filled index reads none of its rows', () =>
    Effect.gen(function* () {
      const sql = yield* earlier
      yield* fill(sql)
      const plans = yield* statementPlans(sql, ThreadSearchIndex.prepare(sql), statement => /thread_search_words|thread_search_entries/u.test(statement))
      assert.isNotEmpty(plans)
      // `VIRTUAL TABLE INDEX 0:` ends there when the table is read whole; a row id follows it otherwise.
      assert.deepStrictEqual(
        plans.flatMap(plan => plan.steps.filter(step => /VIRTUAL TABLE INDEX \d+:$|SCAN thread_search_entries/u.test(step))),
        [],
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('each entry keeps its words when the database is compacted or copied', () =>
    Effect.gen(function* () {
      const sql = yield* earlier
      yield* fill(sql)
      // Gaps, so a compaction that numbered the rows again would move every row after them.
      yield* sql`DELETE FROM thread_search_entries WHERE rowid % 3 = 0`
      const copy = yield* temporaryDatabaseFile('copy.db')
      yield* sql`VACUUM INTO ${copy}`
      yield* sql`VACUUM`

      const inCopy = yield* Effect.provide(Effect.service(SqlClient.SqlClient), yield* Layer.build(SqlitePlatform.node({ filename: copy })))
      for (const client of [sql, inCopy]) {
        assert.strictEqual(yield* filled(client), 800)
        assert.deepStrictEqual(yield* found(client, 'word1199'), ['m-1199'])
        assert.deepStrictEqual(yield* found(client, 'word1200'), [], 'a deleted entry left no words')
      }
    }).pipe(Effect.provide(database)),
  )

  it.effect.each([
    { lifetime: {}, dropped: true },
    { lifetime: { submitOnly: true }, dropped: false },
    { lifetime: { recoverRuns: false }, dropped: false },
  ])('the index of an earlier build is dropped by a server that starts a day later, by nothing else: %j', ({ lifetime, dropped }) =>
    Effect.gen(function* () {
      const sql = yield* earlier
      const filling = yield* Effect.forkChild(fill(sql))
      yield* finished(filling)
      yield* ThreadSearchIndex.dropEarlier(sql)
      assert.isTrue(yield* earlierIndex(sql), 'a server of the earlier build may still write it')

      yield* TestClock.adjust('1 day')
      yield* makeKernelWithBus([threadsPlugin]).pipe(Effect.provideService(HostLifetime, lifetime))
      assert.isTrue(yield* earlierIndex(sql), 'not before the server answers')
      yield* passing(
        Effect.map(earlierIndex(sql), there => !there),
        dropped ? 2_000 : 200,
      )
      assert.strictEqual(yield* earlierIndex(sql), !dropped)
      assert.deepStrictEqual(yield* found(sql, 'word7'), ['m-7'])
    }).pipe(Effect.provide(database)),
  )
})
