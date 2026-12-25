import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'
import type { Fragment } from 'effect/sql/Statement'
import { type SearchWord, ThreadSearch } from './search.ts'

/**
 * The reads of `threads.search`, in pieces. SQLite answers a statement in one go and the server does nothing else
 * meanwhile: one statement for a whole search held it for 4.1 s (live, 2026-12-25: 16,000 waits for the disk). So a search
 * asks for one word at a time, ranks on row numbers alone, and reads the text only of the threads it shows. Between two
 * statements other work runs, and a search nobody waits for any more ends there.
 *
 * Measured in verification/bench/thread-search.
 */

/**
 * Matched entries a search of one word ranks at most, those of the most recently updated threads: a bound on a very common
 * word. Several words have no such bound: it left out the older threads that hold the rare one.
 */
const maxEntries = 1_000

/** Entries of one thread its snippet is picked from when the query has several words: the newest of those that hold most. */
const snippetEntries = 50

/** Places at the top the order alone decides; the best threads that hold the rarest word take as many places after them. */
const openPlaces = 10

/**
 * What one statement reads at most. A page of row numbers is large because each one collects the words of a beginning
 * again; a page of entries is small because each entry may lie elsewhere on the disk.
 */
const pages = { matches: 20_000, threads: 500, rows: 5_000, entries: 100, scanned: 100, bytes: 250_000 }

/** Characters of one message its rank is counted over: more would hold the server for the length of one message. */
const rankedCharacters = 200_000

/** The weights of FTS5's `bm25`: how fast a repeated word stops counting, and how much a long message loses. */
const bm25 = { k1: 1.2, b: 0.75 }

interface MatchedThread {
  readonly id: string
  readonly updatedAt: number
  readonly entries: ReadonlyArray<number>
}

/** A thread as it is ranked: `entries` are those that decide its place, `matches` counts every one that holds a word. */
interface RankedThread extends MatchedThread {
  readonly matches: number
}

/** A thread a search found, with the entry its snippet comes from: `message` is absent for the title. */
interface FoundThread {
  readonly thread: string
  readonly matches: number
  readonly text: string
  readonly message?: string | undefined
}

interface EntryText {
  readonly entry: number
  readonly id: string
  readonly kind: string
  readonly text: string
}

/** One text of row numbers instead of a row for each: 20,000 rows take longer to hand over than to find. */
const numbers = (joined: string | null | undefined): ReadonlyArray<number> => (joined === null || joined === undefined ? [] : joined.split(',').map(Number))

/** Which words each entry holds, a bit per word: a `Map` of 170,000 numbers takes longer to fill than the index to answer. */
class Marks {
  private readonly held: Uint32Array
  size = 0

  constructor(newest: number) {
    this.held = new Uint32Array(newest + 1)
  }

  readonly add = (entry: number, words = 1): void => {
    // An entry written since the search began is not in it.
    if (entry >= this.held.length) return
    const before = this.held[entry] ?? 0
    if (before === 0) this.size++
    this.held[entry] = before | words
  }

  readonly wordsOf = (entry: number): number => this.held[entry] ?? 0

  readonly has = (entry: number): boolean => this.wordsOf(entry) !== 0

  entries(): ReadonlyArray<number> {
    const entries: Array<number> = []
    for (let entry = 0; entry < this.held.length; entry++) if (this.held[entry] !== 0) entries.push(entry)
    return entries
  }
}

/**
 * What FTS5 keeps for `bm25` in the first row of its data: the number of entries, then the words of the one column, each a
 * SQLite varint (seven bits a byte, highest first). To count them would read every entry.
 */
const indexTotals = (block: Uint8Array | undefined) => {
  const values: Array<number> = []
  let value = 0
  for (const byte of block ?? []) {
    value = value * 128 + (byte & 127)
    if (byte < 128) {
      values.push(value)
      value = 0
    }
  }

  return { entries: values[0] ?? 0, words: values[1] ?? 0 }
}

/** The most recently updated thread first, then the id, so the order never depends on how the threads were read. */
const newestFirst = (left: MatchedThread, right: MatchedThread): number =>
  right.updatedAt - left.updatedAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)

const chunksOf = <A>(values: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size))

/**
 * The order of a search for several words (council of 2026-12-25, plans/work/find-in-long-thread.md). The words one message
 * or the title holds decide first, because a very long thread holds nearly every common word somewhere; then those the whole
 * thread holds. Words count by how few threads hold them, so all of them lead and the most common one is missed least, as in
 * Meilisearch's `frequency`. Then the messages as good as the best one, three at most, the last update, and the id.
 *
 * Many common words together can still outweigh a rare one, so its best threads never stand behind the first twenty places.
 */
const inOrder = (input: {
  readonly threads: ReadonlyArray<RankedThread>
  readonly wordsOf: (entry: number) => number
  readonly words: number
  readonly all: number
}) => {
  const read = input.threads
    .map(thread => ({ thread, held: thread.entries.map(input.wordsOf) }))
    .map(({ thread, held }) => ({ thread, held, anywhere: held.reduce((all, words) => all | words, 0) }))
  const weights = Array.from({ length: input.words }, (_, word) => {
    const holding = read.reduce((count, { anywhere }) => count + ((anywhere >> word) & 1), 0)
    return holding === 0 ? 0 : Math.log(1 + (Math.max(input.all, holding) - holding + 0.5) / (holding + 0.5))
  })
  const known = new Map<number, number>()
  const weigh = (held: number): number => {
    const weight = known.get(held) ?? weights.reduce((sum, word, index) => sum + ((held >> index) & 1) * word, 0)
    known.set(held, weight)
    return weight
  }
  const ranked = read
    .map(({ thread, held, anywhere }) => {
      const together = held.reduce((most, words) => Math.max(most, weigh(words)), 0)
      return {
        ...thread,
        held: anywhere,
        anywhere: weigh(anywhere),
        together,
        fullest: thread.entries.filter((_, index) => weigh(held[index] ?? 0) === together),
      }
    })
    .toSorted(
      (left, right) =>
        right.together - left.together ||
        right.anywhere - left.anywhere ||
        Math.min(right.fullest.length, 3) - Math.min(left.fullest.length, 3) ||
        newestFirst(left, right),
    )
  const rarest = weights.indexOf(Math.max(...weights))
  const holdRarest = ranked.filter(({ held }) => ((held >> rarest) & 1) === 1).slice(0, openPlaces)

  return [...new Set([...ranked.slice(0, openPlaces), ...holdRarest, ...ranked])].map(thread => ({ ...thread, fullest: thread.fullest.slice(-snippetEntries) }))
}

/**
 * The threads where a person or an agent wrote a word of the query, ranked on those entries alone, and the threads that
 * hold one only in text a service inserted. An instruction file repeated in many threads holds nearly every common word:
 * on the longest-running home such files took up to nine of the first ten places (2026-12-25).
 */
const byWriter = (threads: ReadonlyArray<MatchedThread>, inserted: ReadonlySet<number>) => {
  const written: Array<RankedThread> = []
  const others: Array<RankedThread> = []
  for (const thread of threads) {
    const matches = thread.entries.length
    const entries = inserted.size === 0 ? thread.entries : thread.entries.filter(entry => !inserted.has(entry))
    if (entries.length > 0) written.push({ ...thread, entries, matches })
    else others.push({ ...thread, matches })
  }

  return [written, others]
}

export const makeSearchReads = (options: { readonly sql: SqlClient.SqlClient; readonly titleEntryId: (thread: string) => string }) => {
  const { sql, titleEntryId } = options

  const newestEntry = Effect.map(
    sql<{ readonly entry: number | null }>`SELECT max(rowid) AS entry FROM thread_search_entries`,
    ([newest]) => newest?.entry ?? 0,
  )

  /** The entries whose text a service inserted, as an instruction file is: one short row each. */
  const insertedEntries = Effect.map(
    // whole-table-read: it holds nothing else, 118 numbers on the longest-running home (2026-12-25).
    sql<{ readonly entries: string | null }>`SELECT group_concat(entry) AS entries FROM thread_search_inserted`,
    ([row]) => new Set(numbers(row?.entries)),
  )

  /** How many threads there are, or a few more: a row number is not used again while a later one exists. */
  const threadCount = Effect.map(sql<{ readonly last: number | null }>`SELECT max(rowid) AS last FROM threads`, ([row]) => row?.last ?? 0)

  /** Every entry that holds `word`, a page at a time. */
  const eachMatch = (word: SearchWord, take: (entries: ReadonlyArray<number>) => void) =>
    Effect.gen(function* () {
      for (let after = 0; ;) {
        const [page] = yield* sql<{ readonly entries: string | null }>`SELECT group_concat(entry) AS entries FROM (
          SELECT rowid AS entry FROM thread_search_words WHERE thread_search_words MATCH ${word.match} AND rowid > ${after} ORDER BY rowid LIMIT ${pages.matches})`
        yield* Effect.yieldNow
        const entries = numbers(page?.entries)
        take(entries)
        yield* Effect.yieldNow
        if (entries.length < pages.matches) return
        after = entries.at(-1) ?? after
      }
    })

  /** Every entry of one thread, a page at a time, from its index alone. */
  const entriesOf = (thread: string, keep: (entry: number) => boolean) =>
    Effect.gen(function* () {
      const kept: Array<number> = []
      for (let after = 0; ;) {
        const [page] = yield* sql<{ readonly entries: string | null }>`SELECT group_concat(entry) AS entries FROM (
          SELECT rowid AS entry FROM thread_search_entries WHERE thread_id = ${thread} AND rowid > ${after} ORDER BY rowid LIMIT ${pages.rows})`
        const entries = numbers(page?.entries)
        for (const entry of entries) if (keep(entry)) kept.push(entry)
        yield* Effect.yieldNow
        if (entries.length < pages.rows) return kept
        after = entries.at(-1) ?? after
      }
    })

  /** Without the index: the entries of one thread whose text holds a word are marked, a page at a time until `room` are found. */
  const scannedOf = (thread: string, words: ReadonlyArray<SearchWord>, room: number, marks: Marks) =>
    Effect.gen(function* () {
      const kept: Array<number> = []
      // Bits, each in its own brackets: SQLite reads `|` and `<<` from left to right. A word of one or two letters stands
      // alone, here as in the index: `lower` and the class know ASCII letters only.
      const holds = sql.join(
        ' | ',
        false,
      )(
        words.map((word, index) =>
          word.short
            ? sql`((lower(' ' || text || ' ') GLOB ${`*[^a-z0-9]${word.text}[^a-z0-9]*`}) << ${index})`
            : sql`((text LIKE ${ThreadSearch.likePattern(word.text)} ESCAPE '\\') << ${index})`,
        ),
      )
      for (let after = 0; ;) {
        const page = yield* sql<{ readonly entry: number; readonly held: number }>`SELECT rowid AS entry, ${holds} AS held
          FROM thread_search_entries WHERE thread_id = ${thread} AND rowid > ${after} ORDER BY rowid LIMIT ${pages.scanned}`
        for (const { entry, held } of page) {
          if (held === 0) continue
          marks.add(entry, held)
          kept.push(entry)
        }
        yield* Effect.yieldNow
        if (page.length < pages.scanned || kept.length >= room) return kept
        after = page.at(-1)?.entry ?? after
      }
    })

  /** The threads `filter` keeps, most recently updated first, a page at a time, until `visit` answers `false`. */
  const eachThread = (
    filter: Fragment,
    visit: (page: ReadonlyArray<{ readonly id: string; readonly title: string; readonly updatedAt: number }>) => Effect.Effect<boolean, SqlError>,
  ) =>
    Effect.gen(function* () {
      let after = { updatedAt: Number.MAX_SAFE_INTEGER, id: '' }
      while (true) {
        const page = yield* sql<{
          readonly id: string
          readonly title: string
          readonly updatedAt: number
        }>`SELECT id, title, updated_at AS updatedAt FROM threads
          WHERE ${filter} AND (updated_at, id) < (${after.updatedAt}, ${after.id}) ORDER BY updated_at DESC, id DESC LIMIT ${pages.threads}`
        yield* Effect.yieldNow
        const last = page.at(-1)
        if (last === undefined || !(yield* visit(page)) || page.length < pages.threads) return
        after = last
      }
    })

  /** Marks the titles that hold the beginning of a word of one or two letters, which the index is not asked for. */
  const markTitles = (filter: Fragment, words: ReadonlyArray<SearchWord>, marks: Marks) =>
    eachThread(filter, page =>
      Effect.gen(function* () {
        const held = new Map<string, number>()
        for (const thread of page) {
          const tokens = ThreadSearch.tokens(thread.title)
          const inTitle = words.reduce(
            (all, word, index) => (word.short && ThreadSearch.occurrences(tokens, { ...word, short: false }) > 0 ? all | (1 << index) : all),
            0,
          )
          if (inTitle !== 0) held.set(titleEntryId(thread.id), inTitle)
        }
        for (const chunk of chunksOf([...held.keys()], pages.entries)) {
          const rows = yield* sql<{
            readonly entry: number
            readonly id: string
          }>`SELECT rowid AS entry, id FROM thread_search_entries WHERE ${sql.in('id', chunk)}`
          for (const { entry, id } of rows) marks.add(entry, held.get(id))
          yield* Effect.yieldNow
        }

        return true
      }),
    )

  /** The threads of a few matches: their entries name them, so no other thread is looked at. */
  const threadsOfFew = (filter: Fragment, matched: Marks) =>
    Effect.gen(function* () {
      const byThread = new Map<string, Array<number>>()
      for (const chunk of chunksOf(matched.entries(), pages.entries)) {
        const rows = yield* sql<{ readonly entry: number; readonly thread: string }>`SELECT rowid AS entry, thread_id AS thread
          FROM thread_search_entries WHERE ${sql.in('rowid', chunk)} ORDER BY rowid`
        for (const { entry, thread } of rows) {
          const entries = byThread.get(thread)
          if (entries === undefined) byThread.set(thread, [entry])
          else entries.push(entry)
        }
        yield* Effect.yieldNow
      }
      const threads: Array<MatchedThread> = []
      for (const chunk of chunksOf([...byThread.keys()], pages.entries)) {
        const rows = yield* sql<{
          readonly id: string
          readonly updatedAt: number
        }>`SELECT id, updated_at AS updatedAt FROM threads WHERE ${filter} AND ${sql.in('id', chunk)}`
        for (const row of rows) threads.push({ ...row, entries: byThread.get(row.id) ?? [] })
        yield* Effect.yieldNow
      }

      return threads
    })

  /** The threads of many matches, most recently updated first, until `most` are found. */
  const threadsOfMany = (filter: Fragment, most: number, matchesOf: (thread: string, room: number) => Effect.Effect<ReadonlyArray<number>, SqlError>) =>
    Effect.gen(function* () {
      const threads = new Map<string, MatchedThread>()
      let room = most
      yield* eachThread(filter, page =>
        Effect.gen(function* () {
          for (const { id, updatedAt } of page) {
            // A thread written meanwhile may come twice: its first place counts.
            if (threads.has(id)) continue
            const entries = (yield* matchesOf(id, room)).slice(0, room)
            if (entries.length === 0) continue
            threads.set(id, { id, updatedAt, entries })
            room -= entries.length
            if (room === 0) return false
          }

          return true
        }),
      )

      return [...threads.values()]
    })

  /** Every thread that holds a match, however many there are: the index by thread is read once, across threads. */
  const threadsOfAll = (filter: Fragment, matched: Marks) =>
    Effect.gen(function* () {
      const threads = new Map<string, MatchedThread & { readonly entries: Array<number> }>()
      yield* eachThread(filter, page =>
        Effect.sync(() => {
          for (const { id, updatedAt } of page) if (!threads.has(id)) threads.set(id, { id, updatedAt, entries: [] })
          return true
        }),
      )
      for (let after = { thread: '', entry: 0 }; ;) {
        const page = yield* sql<{ readonly thread: string; readonly entries: string }>`SELECT thread, group_concat(entry) AS entries FROM (
          SELECT thread_id AS thread, rowid AS entry FROM thread_search_entries
          WHERE (thread_id, rowid) > (${after.thread}, ${after.entry}) ORDER BY thread_id, rowid LIMIT ${pages.rows}) GROUP BY thread ORDER BY thread`
        yield* Effect.yieldNow
        let read = 0
        for (const { thread, entries: joined } of page) {
          const entries = numbers(joined)
          const held = threads.get(thread)?.entries
          for (const entry of entries) if (matched.has(entry)) held?.push(entry)
          read += entries.length
          after = { thread, entry: entries.reduce((last, entry) => Math.max(last, entry), 0) }
        }
        yield* Effect.yieldNow
        if (read < pages.rows) return [...threads.values()].filter(thread => thread.entries.length > 0)
      }
    })

  /** The text of these entries, a few or one large one at a time. */
  const eachText = (entries: ReadonlyArray<number>, take: (texts: ReadonlyArray<EntryText>) => void) =>
    Effect.gen(function* () {
      const read = (chunk: ReadonlyArray<number>) =>
        Effect.gen(function* () {
          if (chunk.length === 0) return
          take(yield* sql<EntryText>`SELECT rowid AS entry, id, kind, text FROM thread_search_entries WHERE ${sql.in('rowid', chunk)} ORDER BY rowid`)
          yield* Effect.yieldNow
        })
      for (const chunk of chunksOf(entries, pages.entries)) {
        // `octet_length` knows a text's size without reading it.
        const sizes = yield* sql<{ readonly entry: number; readonly bytes: number }>`SELECT rowid AS entry, octet_length(text) AS bytes
          FROM thread_search_entries WHERE ${sql.in('rowid', chunk)} ORDER BY rowid`
        yield* Effect.yieldNow
        let batch: Array<number> = []
        let bytes = 0
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one text page at a time is the point: other work runs between two.
        for (const size of sizes) {
          if (bytes + size.bytes > pages.bytes) {
            yield* read(batch)
            batch = []
            bytes = 0
          }
          batch.push(size.entry)
          bytes += size.bytes
        }
        yield* read(batch)
      }
    })

  return {
    /**
     * The threads that hold a word of the query, best first: `inOrder` for several words; for one, more matched entries win,
     * then the most recently updated thread, then the id. Threads that hold the words only in text a service inserted come
     * after all others, and such text is shown for no other thread (`byWriter`). The order never depends on `limit`, so a longer list continues a
     * shorter one. The snippet comes from the entry that repeats the words most, among those that hold the most words.
     */
    threads: (input: {
      readonly terms: ReadonlyArray<string>
      readonly words: ReadonlyArray<SearchWord>
      readonly indexed: boolean
      readonly filter: Fragment
      readonly limit: number
    }) =>
      Effect.gen(function* () {
        const { words, filter } = input
        const several = words.length > 1
        const matched = new Marks(yield* newestEntry)
        const titled = words.some(word => word.short)
        if (titled) yield* markTitles(filter, words, matched)
        if (input.indexed)
          for (const [index, word] of words.entries())
            yield* eachMatch(word, entries => {
              for (const entry of entries) matched.add(entry, 1 << index)
            })
        const scanned = (thread: string, room: number) =>
          Effect.gen(function* () {
            const inTitle = titled ? yield* entriesOf(thread, matched.has) : []
            const inText = yield* scannedOf(thread, words, room, matched)

            return [...new Set([...inTitle, ...inText])].toSorted((left, right) => left - right)
          })
        const find = () => {
          if (!input.indexed) return threadsOfMany(filter, several ? Number.POSITIVE_INFINITY : maxEntries, scanned)
          if (matched.size <= maxEntries) return threadsOfFew(filter, matched)

          return several ? threadsOfAll(filter, matched) : threadsOfMany(filter, maxEntries, thread => entriesOf(thread, matched.has))
        }
        const threads = yield* find()
        const all = several ? yield* threadCount : 0
        const order = (group: ReadonlyArray<RankedThread>) =>
          several
            ? inOrder({ threads: group, wordsOf: matched.wordsOf, words: words.length, all })
            : group
                .toSorted((left, right) => right.entries.length - left.entries.length || newestFirst(left, right))
                .map(thread => ({ ...thread, fullest: thread.entries }))
        const best = byWriter(threads, yield* insertedEntries)
          .flatMap(order)
          .slice(0, input.limit)

        return yield* Effect.forEach(
          best,
          thread =>
            Effect.gen(function* () {
              let found: { readonly score: number; readonly row: EntryText } | undefined
              yield* eachText(thread.fullest, rows => {
                for (const row of rows) {
                  const score = ThreadSearch.entryScore(row.text, input.terms)
                  if (found === undefined || score > found.score) found = { score, row }
                }
              })
              if (found === undefined) return []
              const { kind, id, text } = found.row

              return [{ thread: thread.id, matches: thread.matches, text, ...(kind === 'title' ? {} : { message: id }) } satisfies FoundThread]
            }),
          { concurrency: 1 },
        ).pipe(Effect.map(found => found.flat()))
      }),

    /**
     * The messages of one thread that hold a word of the query, best first as FTS5's `bm25` ranks them: rare words first,
     * then those that repeat a word, then the newest. `bm25` itself reads a word's whole list twice in one statement.
     */
    messages: (input: { readonly thread: string; readonly words: ReadonlyArray<SearchWord>; readonly limit: number }) =>
      Effect.gen(function* () {
        const [title] = yield* sql<{ readonly entry: number }>`SELECT rowid AS entry FROM thread_search_entries WHERE id = ${titleEntryId(input.thread)}`
        const inThread = new Marks(yield* newestEntry)
        const [data] = yield* sql<{ readonly block: Uint8Array }>`SELECT block FROM thread_search_words_data WHERE id = 1`
        const totals = indexTotals(data?.block)
        const usual = Math.max(1, totals.words / Math.max(1, totals.entries))
        for (const entry of yield* entriesOf(input.thread, entry => entry !== title?.entry)) inThread.add(entry)
        const weights = new Map<number, number>()
        const words: Array<{ readonly word: SearchWord; readonly weight: number }> = []
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one word at a time is the point: other work runs between two.
        for (const word of input.words) {
          const held: Array<number> = []
          let everywhere = 0
          yield* eachMatch(word, entries => {
            everywhere += entries.length
            for (const entry of entries) if (inThread.has(entry)) held.push(entry)
          })
          const weight = Math.max(1e-6, Math.log((totals.entries - everywhere + 0.5) / (everywhere + 0.5)))
          words.push({ word, weight })
          for (const entry of held) weights.set(entry, (weights.get(entry) ?? 0) + weight)
        }
        const candidates = [...weights].toSorted((left, right) => right[1] - left[1] || right[0] - left[0]).slice(0, maxEntries)
        const counted: Array<{ readonly entry: number; readonly id: string; readonly length: number; readonly times: ReadonlyArray<number> }> = []
        yield* eachText(
          candidates.map(([entry]) => entry),
          rows => {
            for (const { entry, id, text } of rows) {
              const tokens = ThreadSearch.tokens(text.slice(0, rankedCharacters))
              counted.push({ entry, id, length: tokens.length, times: words.map(({ word }) => ThreadSearch.occurrences(tokens, word)) })
            }
          },
        )
        const score = (message: (typeof counted)[number]) =>
          words.reduce((sum, { weight }, index) => {
            const times = message.times[index] ?? 0
            return sum + (weight * times * (bm25.k1 + 1)) / (times + bm25.k1 * (1 - bm25.b + (bm25.b * message.length) / usual))
          }, 0)
        const best = counted
          .map(message => ({ id: message.id, entry: message.entry, score: score(message) }))
          .toSorted((left, right) => right.score - left.score || right.entry - left.entry)
          .slice(0, input.limit)

        return { ids: best.map(message => message.id), matches: weights.size }
      }),
  }
}
