import { MessagePart } from './contracts.ts'
import { migrate, type Migration, rewriteInBatches } from '@notrecode/storage'
import { dropFullTextTable } from '@notrecode/storage/drop-full-text'
import { Clock, Duration, Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { shownText } from './tool-content-redaction.ts'

/**
 * The words a reader is shown for each `Text` part, in SQL: `ThreadSearch.textOfParts` is the same rule in JavaScript.
 * `differentIn` compares it with the stored entries, so both must agree.
 */
const shownWordsSql = "coalesce(json_extract(part.value, '$.redacted'), json_extract(part.value, '$.text'))"

const DecodeParts = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(MessagePart)))

/** The words a reader is shown from a message's stored parts; `undefined` when they do not decode, so nothing is changed. */
const shownWordsOf = (parts: string): string | undefined => Option.getOrUndefined(Option.map(DecodeParts(parts), list => ThreadSearch.textOfParts(list)))

/** An entry of the index with the stored parts of its message: what a hold compares with the words a reader is shown. */
interface ShownRow {
  readonly entry: number
  readonly text: string
  readonly parts: string
}

/** The entries whose stored words are not the words a reader is shown, with those words. */
const shownCorrections = (rows: ReadonlyArray<ShownRow>): ReadonlyArray<{ readonly entry: number; readonly shown: string }> =>
  rows.flatMap(row => {
    const shown = shownWordsOf(row.parts)
    return shown === undefined || shown === row.text ? [] : [{ entry: row.entry, shown }]
  })

/** Writes corrections in the caller's transaction: an entry whose shown words are empty leaves the index. */
const applyShownCorrections = (sql: SqlClient.SqlClient, corrections: ReadonlyArray<{ readonly entry: number; readonly shown: string }>) =>
  Effect.forEach(
    corrections,
    correction =>
      correction.shown === ''
        ? Effect.andThen(
            sql`DELETE FROM thread_search_inserted WHERE entry = ${correction.entry}`,
            sql`DELETE FROM thread_search_entries WHERE rowid = ${correction.entry}`,
          )
        : sql`UPDATE thread_search_entries SET text = ${correction.shown} WHERE rowid = ${correction.entry}`,
    { discard: true },
  )

/** Entries of messages looked up per statement when a restore or a cold hold corrects them. */
const shownLookupRows = 200

/** One word or identifier of a query, as the index is asked for it. */
export interface SearchWord {
  readonly text: string
  /** Its FTS5 expression: the beginning of a word, or the whole word when it is `short`. */
  readonly match: string
  /** The index's own words in it: `d-4` is `d`, then `4`. */
  readonly tokens: ReadonlyArray<string>
  /**
   * One or two letters, so message text holds it only as a whole word. The index would collect every word that begins with
   * `s` first, which held the server for 0.4 s (300,000 messages, 2026-12-25). Titles match its beginnings all the same.
   */
  readonly short: boolean
}

/** Cap on query words in the FTS expression, mirroring the memory plugin: a long query stays cheap. */
const maxQueryWords = 24

/** Messages one backfill step reads: 2,000 at once held a server for up to 292 ms on a busy disk (2026-12-25). */
const backfillChunkRows = 200

/** Messages the check looks at between two writes of its place: a restart repeats this many at most. */
const walkSaveRows = 5_000

/** How long the index an earlier build reads stays: a server that hands over, or takes its port back, still writes it. */
const earlierIndexKept = Duration.days(1)

/** Entries one step of the fill covers. */
const fillRows = 200

/** Steps of the fill between two copies of the log into the database. */
const logCopySteps = 5

/** Entries one statement measures before the fill: reading them all at once held the server for as long as the disk took. */
const measuredRows = 1_000

const mebibyte = 1024 * 1024
const gibibyte = 1024 * mebibyte

/** What the fill leaves free on the disk; under it the server searches the text itself and tries again at its next start. */
const roomLeft = 5 * gibibyte

/** What the write-ahead log may hold beside the index while it fills (`journal_size_limit`). */
const logRoom = 64 * mebibyte

/** Entries one step asks the author of: it lies behind the message's parts, 12 ms for 50 on a cold disk (2026-12-25). */
const authorRows = 50

/** Entries read between two saves of how far that got, when none of them was inserted by a service. */
const authorSaveRows = 5_000

/** Service-written entries one `holdShownWords` step reads, and commits when it corrected any of them. */
const shownBatchRows = 10

/**
 * The full-text index over `thread_search_entries`: the words of each entry under its rowid, and no text of its own (the
 * text was stored twice, 57 MiB on a database of 67,000 entries, 2026-12-24). Triggers write it, so every process and
 * every statement that changes an entry changes its words in the same transaction.
 *
 * The rowid is the only link between the two. `VACUUM` and `VACUUM INTO` keep it for a table with an index, which SQLite
 * does not promise: `test/search-words.test.ts` holds the installed version to it.
 *
 * A list of its own, applied by `prepare`: a build without FTS5 migrates everything else and searches with LIKE.
 */
const searchMigrations: ReadonlyArray<Migration> = [
  rewriteInBatches({
    id: '025-thread-search-words',
    table: 'thread_search_entries',
    // A slow disk makes the fill longer, not a step: on a copy of the owner's database (2026-12-24) one step reads 0.5 MB
    // of text at most and writes 2.4 MB at most (FTS5 merging its segments), and nothing else happens between two pauses.
    batchSize: fillRows,
    prepare: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE VIRTUAL TABLE thread_search_words USING fts5(text, content='', contentless_delete=1)`,
          sql`CREATE TRIGGER thread_search_words_insert AFTER INSERT ON thread_search_entries BEGIN
            INSERT INTO thread_search_words (rowid, text) VALUES (new.rowid, new.text);
          END`,
          // A rename changes the title's entry while the rows of an older database may still wait for their words.
          sql`CREATE TRIGGER thread_search_words_update AFTER UPDATE OF text ON thread_search_entries BEGIN
            INSERT OR REPLACE INTO thread_search_words (rowid, text) VALUES (new.rowid, new.text);
          END`,
          sql`CREATE TRIGGER thread_search_words_delete AFTER DELETE ON thread_search_entries BEGIN
            DELETE FROM thread_search_words WHERE rowid = old.rowid;
          END`,
        ]),
      ),
    ),
    readAhead: ({ after, upTo }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        // The fill writes 146 MB to the log. Left to SQLite, 32 MB of it go to the disk in one step. A copy that another
        // connection holds up, or a database without a log (a Durable Object), is no reason to stop.
        if ((after / fillRows) % logCopySteps === 0) {
          yield* Effect.ignore(sql`PRAGMA wal_checkpoint(PASSIVE)`)
          yield* Effect.yieldNow
        }
        // `length` reads the whole text, which the disk may hold in several places.
        yield* sql`SELECT sum(length(text)) FROM thread_search_entries WHERE rowid > ${after} AND rowid <= ${upTo}`
        yield* Effect.yieldNow
      }),
    // Entries written since the triggers exist have their words already: they are written again, not twice.
    rewrite: ({ after, upTo }) =>
      Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
        Effect.asVoid(sql`INSERT OR REPLACE INTO thread_search_words (rowid, text)
          SELECT rowid, text FROM thread_search_entries WHERE rowid > ${after} AND rowid <= ${upTo}`),
      ),
  }),
]

/** Maintenance of the search index: created and filled at setup, its missing entries added by a server once it answers. */
export class ThreadSearchIndex {
  /**
   * Whether the FTS5 index can be used now. A database without entries gets it here; one that has some keeps searching
   * with LIKE until a server filled it (`fill`), so no start and no one-shot command waits for that. A later start only
   * asks whether this SQLite build opens it, and reads none of its rows: a one-shot command pays for each row read here.
   * A failure returns `false` rather than making the plugin unusable.
   */
  static prepare(sql: SqlClient.SqlClient) {
    return Effect.gen(function* () {
      const filled = yield* sql`SELECT 1 FROM _migrations WHERE plugin = 'threads' AND id = '025-thread-search-words'`
      // whole-table-read: it stops at the first row, whichever that is.
      if (filled.length === 0 && (yield* sql`SELECT 1 FROM thread_search_entries LIMIT 1`).length > 0) return false

      return yield* ThreadSearchIndex.build(sql)
    }).pipe(Effect.catchTag('SqlError', () => Effect.succeed(false)))
  }

  /** Creates and fills the index in short transactions, from where an earlier fill was cut; `false` without FTS5. */
  private static build(sql: SqlClient.SqlClient) {
    return migrate({ plugin: 'threads', migrations: searchMigrations }).pipe(
      Effect.andThen(sql`SELECT 1 FROM thread_search_words WHERE rowid = 0`),
      Effect.as(true),
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.catchTag('SqlError', () => Effect.succeed(false)),
    )
  }

  /**
   * Fills the index of a database that already has entries, while the server answers. It does not start when it would leave
   * less than `roomLeft` on the disk: the index is counted as large as the text it covers (it takes about half) plus the
   * log. A disk nobody can measure (a Durable Object) is filled: SQLite rolls a batch back that finds no room.
   */
  static fill(sql: SqlClient.SqlClient, options: { readonly freeDiskBytes: Option.Option<(file: string) => Effect.Effect<number, unknown>> }) {
    return Effect.gen(function* () {
      const text = yield* ThreadSearchIndex.measure(sql)
      const free = yield* ThreadSearchIndex.free(sql, options.freeDiskBytes)
      const needed = text.bytes + logRoom + roomLeft
      if (Option.isSome(free) && free.value < needed) {
        yield* Effect.logWarning(
          `threads: search reads every message until its new index is built, and that waits for disk space: ${(free.value / gibibyte).toFixed(1)} GB are free, ${(needed / gibibyte).toFixed(1)} GB are needed. Free some space, then restart the server`,
        )

        return false
      }
      yield* Effect.logInfo(`threads: building the search index over ${text.entries} entries; search reads the text itself until then`)
      const built = yield* ThreadSearchIndex.build(sql)
      if (built) yield* Effect.logInfo('threads: the search index is built')

      return built
    }).pipe(Effect.withSpan('threads search-index fill'))
  }

  /** How many entries there are and how much text they hold, read a range at a time. */
  private static measure(sql: SqlClient.SqlClient) {
    return Effect.gen(function* () {
      const [newest] = yield* sql<{ last: number | null }>`SELECT max(rowid) AS last FROM thread_search_entries`
      const total = { entries: 0, bytes: 0 }
      for (let after = 0; after < (newest?.last ?? 0); after += measuredRows) {
        const [range] = yield* sql<{ entries: number; bytes: number | null }>`SELECT count(*) AS entries, sum(octet_length(text)) AS bytes
          FROM thread_search_entries WHERE rowid > ${after} AND rowid <= ${after + measuredRows}`
        total.entries += range?.entries ?? 0
        total.bytes += range?.bytes ?? 0
        yield* Effect.yieldNow
      }

      return total
    })
  }

  /** Free bytes beside the database; none for one in memory, or where the host cannot say. */
  private static free(sql: SqlClient.SqlClient, read: Option.Option<(file: string) => Effect.Effect<number, unknown>>) {
    if (Option.isNone(read)) return Effect.succeedNone

    return Effect.gen(function* () {
      const files = yield* sql<{ name: string; file: string | null }>`PRAGMA database_list`
      const file = files.find(row => row.name === 'main')?.file ?? ''

      return file === '' ? Option.none<number>() : yield* Effect.option(read.value(file))
    })
  }

  /**
   * `noteInserted` and `holdShownWords`, once per database: entries written since hold the words a reader is shown already.
   * The mark is written after both ended, so a cut start runs them again from their places. With the mark there, a start
   * reads one row and takes no write lock (apps/cli/test/boot-behind-writer.test.ts).
   */
  static holdShownWordsOnce(sql: SqlClient.SqlClient, options: { readonly rest?: Effect.Effect<void> } = {}) {
    return Effect.gen(function* () {
      const [done] = yield* sql<{ source: string }>`SELECT source FROM thread_search_backfill WHERE source = 'shown words done'`
      if (done !== undefined) return
      yield* ThreadSearchIndex.noteInserted(sql)
      yield* ThreadSearchIndex.holdShownWords(sql, options)
      yield* sql`INSERT OR IGNORE INTO thread_search_backfill (source, last_rowid) VALUES ('shown words done', 0)`
    })
  }

  /**
   * Brings the entries of service-written messages with `redacted` parts to the words a reader is shown, from where the last hold stopped. Read first: a start with nothing to correct takes
   * no write lock. Each step reads `shownBatchRows` service entries and commits its corrections with the watermark, before
   * `rest` runs, so a hold cut between two steps keeps what it did. An entry whose shown words are empty leaves the index.
   */
  static holdShownWords(sql: SqlClient.SqlClient, options: { readonly rest?: Effect.Effect<void> } = {}) {
    const rest = options.rest ?? Effect.yieldNow
    const save = (rowid: number) =>
      sql`INSERT INTO thread_search_backfill (source, last_rowid) VALUES ('shown words', ${rowid})
        ON CONFLICT (source) DO UPDATE SET last_rowid = excluded.last_rowid`

    return Effect.gen(function* () {
      const [stored] = yield* sql<{ last_rowid: number }>`SELECT last_rowid FROM thread_search_backfill WHERE source = 'shown words'`
      const [newest] = yield* sql<{ last: number | null }>`SELECT max(rowid) AS last FROM thread_search_entries`
      const last = newest?.last ?? 0
      // A place past the newest entry says that rows were numbered again: the hold starts over.
      let saved = stored !== undefined && stored.last_rowid <= last ? stored.last_rowid : 0
      let persisted = saved
      while (true) {
        const batch = yield* sql<{ entry: number }>`SELECT entry FROM thread_search_inserted WHERE entry > ${saved} ORDER BY entry LIMIT ${shownBatchRows}`
        const upTo = batch.at(-1)?.entry
        if (upTo === undefined) break
        const rows = yield* sql<{ entry: number; text: string; parts: string }>`SELECT e.rowid AS entry, e.text AS text, m.parts AS parts
          FROM thread_search_entries e JOIN messages m ON m.id = e.id
          WHERE e.rowid IN ${sql.in(batch.map(row => row.entry))} AND instr(m.parts, '"redacted"') > 0`
        const corrections = shownCorrections(rows)
        if (corrections.length > 0) {
          yield* Effect.gen(function* () {
            yield* applyShownCorrections(sql, corrections)
            yield* save(upTo)
          }).pipe(sql.withTransaction)
          persisted = upTo
        }
        saved = upTo
        yield* rest
      }
      if (saved !== persisted) yield* save(saved)
    }).pipe(Effect.withSpan('threads search shown words'))
  }

  /**
   * Corrects the entries of messages (by id) whose parts hold `redacted`, to the words a reader is shown. A restore and an
   * archived-segment hold use it, each in its own transaction; the one rule the start hold applies too.
   */
  static correctMessages(sql: SqlClient.SqlClient, messages: ReadonlyArray<{ readonly id: string; readonly parts: string }>) {
    const redacted = messages.filter(message => message.parts.includes('"redacted"'))
    const partsOf = new Map(redacted.map(message => [message.id, message.parts] as const))
    const batches = Array.from({ length: Math.ceil(redacted.length / shownLookupRows) }, (_, index) =>
      redacted.slice(index * shownLookupRows, (index + 1) * shownLookupRows).map(message => message.id),
    )

    return Effect.forEach(
      batches,
      ids =>
        Effect.flatMap(
          sql<{ entry: number; id: string; text: string }>`SELECT rowid AS entry, id, text FROM thread_search_entries
            WHERE kind = 'message' AND id IN ${sql.in(ids)}`,
          rows =>
            applyShownCorrections(
              sql,
              shownCorrections(
                rows.flatMap(row => {
                  const parts = partsOf.get(row.id)
                  return parts === undefined ? [] : [{ entry: row.entry, text: row.text, parts }]
                }),
              ),
            ),
        ),
      { discard: true },
    )
  }

  /**
   * Drops the index that kept its own copy of the text, a day after its successor was filled: a server of the earlier
   * build may still be finishing its work, or take its port back, and it writes that table with every message.
   */
  static dropEarlier(sql: SqlClient.SqlClient) {
    return Effect.gen(function* () {
      const before = (yield* Clock.currentTimeMillis) - Duration.toMillis(earlierIndexKept)
      const due = yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'threads_search_fts' AND EXISTS (
        SELECT 1 FROM _migrations WHERE plugin = 'threads' AND id = '025-thread-search-words' AND applied_at <= ${before})`
      if (due.length > 0) yield* Effect.provideService(dropFullTextTable('threads_search_fts'), SqlClient.SqlClient, sql)
    }).pipe(Effect.withSpan('threads earlier search-index drop'))
  }

  /**
   * Notes which entries hold text a service inserted, so a search lists what somebody wrote first. The store notes each new
   * one as it writes it; this reads those of an older build and of rows written outside this plugin, from where the last
   * start stopped. An entry whose message is archived in a segment is not noted: nothing here says who wrote it.
   */
  static noteInserted(sql: SqlClient.SqlClient) {
    const save = (rowid: number) =>
      sql`INSERT INTO thread_search_backfill (source, last_rowid) VALUES ('authors', ${rowid})
        ON CONFLICT (source) DO UPDATE SET last_rowid = excluded.last_rowid`

    return Effect.gen(function* () {
      const [stored] = yield* sql<{ last_rowid: number }>`SELECT last_rowid FROM thread_search_backfill WHERE source = 'authors'`
      const [newest] = yield* sql<{ last: number | null }>`SELECT max(rowid) AS last FROM thread_search_entries`
      const last = newest?.last ?? 0
      let saved = stored?.last_rowid ?? 0
      for (let after = saved; after < last; after += authorRows) {
        const upTo = Math.min(after + authorRows, last)
        // Read first: a step that notes nothing takes no write lock.
        const inserted = yield* sql<{ entry: number }>`SELECT e.rowid AS entry FROM thread_search_entries e JOIN messages m ON m.id = e.id
          WHERE e.rowid > ${after} AND e.rowid <= ${upTo} AND json_extract(m.author, '$.kind') = 'service'`
        if (inserted.length > 0)
          yield* sql`INSERT OR IGNORE INTO thread_search_inserted (entry)
            SELECT rowid FROM thread_search_entries WHERE ${sql.in(
              'rowid',
              inserted.map(row => row.entry),
            )}`
        if (upTo - saved >= authorSaveRows || upTo === last) {
          yield* save(upTo)
          saved = upTo
        }
        yield* Effect.yieldNow
      }
    }).pipe(Effect.withSpan('threads search-authors fill'))
  }

  /**
   * Fills the entries a row written outside this plugin misses (a database migrated from 001, or a thread adopted by
   * the federation mirror, which writes thread rows directly). It reads before each insert, so a normal database does
   * no work and takes no write lock: an insert of nothing still waits behind another process's transaction, which
   * stalled every one-shot command while a `notre serve` started (apps/cli/test/boot-behind-writer.test.ts).
   *
   * Messages are checked in rowid chunks from a stored watermark, so a start reads only what arrived since the last one:
   * one scan of every message took 0.9 s warm and 20-26 s cold on the owner's database (2026-12-19). The watermark is
   * written with the entries it covers, and at the end: every settings change runs this again, and finds only newer ones.
   * `rest` runs after each chunk, so whoever waits for the server is answered.
   *
   * The watermark follows the order of storing, so a message stored late with an older time is found. It misses a text
   * changed in place, an entry that vanished, and a message under a rowid used before (the newest thread was purged, or
   * a compaction numbered the rows again). `every: 'message'` looks at all of them, with a watermark of its own: a walk
   * cut by a restart goes on, and one that ended starts over the next time. That walk runs for minutes, so it is one span
   * with what it looked at and its longest piece without the rest; a cut one says how far it came.
   */
  static backfill(sql: SqlClient.SqlClient, options: { readonly rest?: Effect.Effect<void>; readonly every?: 'message' } = {}) {
    const rest = options.rest ?? Effect.sleep('100 millis')
    const source = options.every === undefined ? 'messages' : 'every message'
    // Grouped by rowid: by id, SQLite walks the ids of every message to find the few in the range.
    const differentIn = (
      after: number,
      upTo: number,
    ) => sql`SELECT m.id, m.thread_id, 'message' AS kind, group_concat(${sql.literal(shownWordsSql)}, ' ') AS words
      FROM messages m, json_each(m.parts) part
      WHERE m.rowid > ${after} AND m.rowid <= ${upTo} AND json_extract(part.value, '$._tag') = 'Text'
      GROUP BY m.rowid
      HAVING words != '' AND words IS NOT (SELECT entry.text FROM thread_search_entries entry WHERE entry.id = m.id)`
    // whole-table-read: every title is compared with the index once per start.
    const untitledEntries = sql`SELECT 'title:' || threads.id, threads.id, 'title', threads.title FROM threads
      WHERE NOT EXISTS (SELECT 1 FROM thread_search_entries WHERE thread_search_entries.id = 'title:' || threads.id)`
    const saveWatermark = (of: string, rowid: number) =>
      sql`INSERT INTO thread_search_backfill (source, last_rowid) VALUES (${of}, ${rowid})
        ON CONFLICT (source) DO UPDATE SET last_rowid = excluded.last_rowid`
    const indexRange = (after: number, upTo: number) =>
      Effect.gen(function* () {
        // Two plain statements, not an upsert: only a plain update replaces the words of the index. The update first, then the entries still missing.
        const updated = yield* sql<{ id: string }>`UPDATE thread_search_entries
          SET text = (SELECT group_concat(${sql.literal(shownWordsSql)}, ' ') FROM messages m, json_each(m.parts) part
            WHERE m.id = thread_search_entries.id AND json_extract(part.value, '$._tag') = 'Text')
          WHERE id IN (SELECT id FROM (${differentIn(after, upTo)}))
          RETURNING id`
        const added = yield* sql<{ id: string }>`INSERT INTO thread_search_entries (id, thread_id, kind, text) ${differentIn(after, upTo)}
          RETURNING id`
        const written = [...updated, ...added]
        // Noted here: `noteInserted` has run before the weekly walk, and looks at newer entries only.
        yield* sql`INSERT OR IGNORE INTO thread_search_inserted (entry)
          SELECT e.rowid FROM thread_search_entries e JOIN messages m ON m.id = e.id
          WHERE ${sql.in(
            'e.id',
            written.map(row => row.id),
          )} AND json_extract(m.author, '$.kind') = 'service'`
        yield* saveWatermark(source, upTo)

        return written.length
      }).pipe(sql.withTransaction)

    let pieces = 0
    let messages = 0
    let longestMs = 0

    const check = Effect.gen(function* () {
      // whole-table-read: every title is compared with the index once per start.
      const untitled = yield* sql`SELECT 1 FROM threads
        WHERE NOT EXISTS (SELECT 1 FROM thread_search_entries WHERE thread_search_entries.id = 'title:' || threads.id) LIMIT 1`
      // whole-table-read: only when a title is missing from the index.
      if (untitled.length > 0) yield* sql`INSERT INTO thread_search_entries (id, thread_id, kind, text) ${untitledEntries}`

      // A place past the newest message says that rows were numbered again or the newest ones purged: the walk starts over.
      const [stored] = yield* sql<{ last_rowid: number }>`SELECT last_rowid FROM thread_search_backfill
        WHERE source = ${source} AND last_rowid <= (SELECT max(rowid) FROM messages)`
      let saved = stored?.last_rowid ?? 0
      let checked = saved
      let written = 0
      while (true) {
        const started = yield* Clock.currentTimeMillis
        const [chunk] = yield* sql<{ up_to: number | null; messages: number }>`SELECT max(rowid) AS up_to, count(*) AS messages
          FROM (SELECT rowid FROM messages WHERE rowid > ${checked} ORDER BY rowid LIMIT ${backfillChunkRows})`
        const upTo = chunk?.up_to
        if (upTo === undefined || upTo === null) break
        const different = yield* sql`${differentIn(checked, upTo)} LIMIT 1`
        if (different.length > 0) {
          written += yield* indexRange(checked, upTo)
          saved = upTo
        }
        checked = upTo
        if (checked - saved >= walkSaveRows) {
          yield* saveWatermark(source, checked)
          saved = checked
        }
        pieces += 1
        messages += chunk?.messages ?? 0
        longestMs = Math.max(longestMs, (yield* Clock.currentTimeMillis) - started)
        yield* rest
      }
      if (options.every !== undefined) {
        // This walk saw every message, so the next start goes on from here.
        yield* saveWatermark('messages', checked)
        yield* sql`DELETE FROM thread_search_backfill WHERE source = ${source}`
      } else if (checked > saved) yield* saveWatermark(source, checked)
      if (written > 0) yield* Effect.logWarning(`threads: search did not know the present text of ${written} messages; it was added, and search finds them now`)
    })
    if (options.every === undefined) return check

    return check.pipe(
      Effect.ensuring(Effect.suspend(() => Effect.annotateCurrentSpan({ pieces, messages, longestMs }))),
      Effect.withSpan('threads search check'),
    )
  }
}

const wordPattern = /[\p{L}\p{N}]+(?:[._:/-][\p{L}\p{N}]+)*/gu

const wordsOf = (value: string): ReadonlyArray<string> => value.toLowerCase().match(wordPattern) ?? []

/** Writing without spaces between words, where one or two characters are a word that the next ones continue. */
const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u

/** One term as a LIKE pattern, escaping the wildcards so a literal `%` stays literal. */
const likePattern = (term: string): string => `%${term.replace(/[\\%_]/g, match => `\\${match}`)}%`

const occurrences = (haystack: string, needle: string): number => {
  if (needle.length === 0) return 0
  let found = 0
  let index = haystack.indexOf(needle)
  while (index >= 0) {
    found++
    index = haystack.indexOf(needle, index + needle.length)
  }
  return found
}

/** Query parsing, scores and snippets shared by the index and the search without it. */
export class ThreadSearch {
  /**
   * The thread a pasted query may name, as Linear's ⌘K jumps to a pasted issue id or URL: the `thread` of a link to a
   * page (`…/?thread=<id>`), or the query itself when it is one word (a whole id or the prefix a list shows).
   * Undefined for text with spaces, which only full-text search reads.
   */
  static namedThread(query: string): string | undefined {
    const linked = URL.parse(query)?.searchParams.get('thread')
    if (linked !== undefined && linked !== null && linked !== '') return linked
    return /^\S+$/u.test(query) ? query : undefined
  }

  /** The terms a query searches for: lowercased words, identifiers kept whole, deduplicated. */
  static queryTerms(query: string): ReadonlyArray<string> {
    return [...new Set(wordsOf(query))]
  }

  /**
   * What the index is asked for, one word at a time: an entry that holds any of them matches. A word still being typed
   * (`logi`) finds `login`.
   */
  static words(terms: ReadonlyArray<string>): ReadonlyArray<SearchWord> {
    return terms.slice(0, maxQueryWords).map(text => {
      const tokens = ThreadSearch.tokens(text)
      const last = tokens.at(-1) ?? ''
      const short = last.length < 3 && !unspaced.test(last)
      return { text, tokens, short, match: `${ThreadSearch.ftsPhrase(text)}${short ? '' : '*'}` }
    })
  }

  /** What a search with nothing but words of one or two letters leaves out, in words. */
  static leftOut(words: ReadonlyArray<SearchWord>): ReadonlyArray<string> {
    return words.length > 0 && words.every(word => word.short) ? ['beginnings of words in messages (type three letters)'] : []
  }

  /** The words of a text as the index holds them: lowercase, without accents. */
  static tokens(text: string): ReadonlyArray<string> {
    return (
      text
        .normalize('NFD')
        .replace(/\p{M}+/gu, '')
        .toLowerCase()
        .match(/[\p{L}\p{N}\p{Co}]+/gu) ?? []
    )
  }

  /** How often `tokens` hold a word: its last part may be the beginning of a longer one unless it is `short`. */
  static occurrences(tokens: ReadonlyArray<string>, word: Pick<SearchWord, 'tokens' | 'short'>): number {
    const last = word.tokens.length - 1
    const at = (start: number) =>
      word.tokens.every((part, index) => (index === last && !word.short ? tokens[start + index]?.startsWith(part) === true : tokens[start + index] === part))
    let found = 0
    for (let start = 0; start + last < tokens.length; start++) if (at(start)) found++
    return found
  }

  /** How strongly one entry matches the query: occurrences of any of its words, used to pick the snippet. */
  static entryScore(text: string, words: ReadonlyArray<string>): number {
    const haystack = text.toLowerCase()
    return words.reduce((total, word) => total + occurrences(haystack, word), 0)
  }

  /** Text as one FTS5 phrase: its words in that order, whatever quotes or operators it holds. Without a word it matches nothing. */
  static ftsPhrase(text: string): string {
    return `"${text.replaceAll('"', '""')}"`
  }

  static likePattern(term: string): string {
    return likePattern(term)
  }

  /**
   * The words a reader is shown from a message's `Text` parts, as one entry: `shownText` of each, so a part's `redacted`
   * words replace its `text`. Non-text parts are not searchable.
   */
  static textOfParts(parts: ReadonlyArray<MessagePart>): string {
    return parts
      .filter((part): part is Extract<MessagePart, { _tag: 'Text' }> => part._tag === 'Text')
      .map(shownText)
      .join(' ')
  }

  /** One line, trimmed to a window around the first matched word, with ellipses where it was cut. */
  static snippet(options: { readonly text: string; readonly words: ReadonlyArray<string>; readonly maxLength?: number }): string {
    const maxLength = options.maxLength ?? 160
    const text = options.text.replace(/\s+/g, ' ').trim()
    const lower = text.toLowerCase()
    const firstMatch = options.words.reduce((earliest, word) => {
      const index = lower.indexOf(word)
      if (index < 0) return earliest
      return earliest < 0 ? index : Math.min(earliest, index)
    }, -1)
    const start = firstMatch > 60 ? firstMatch - 60 : 0
    const end = Math.min(text.length, start + maxLength)
    const body = text.slice(start, end)
    return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`
  }
}
