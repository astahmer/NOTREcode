import type { Migration } from '@notrecode/storage'
import { calmPause } from '@notrecode/storage/calm-pause'
import { Clock, Duration, Effect, Latch, Schema, Struct } from 'effect'
import { SqlClient } from 'effect/sql'
import { type TurnState, type TurnSummary, TurnWork } from './contracts.ts'
import { ThreadShared } from './thread-shared.ts'

/**
 * The turns of a thread, one short row each, kept once worked out. Messages are only ever added after a thread's newest, so
 * what was folded once never changes: a read folds the few messages that came since and answers from the rows. The history
 * itself is folded beside the reads (`fillTurns`), newest first; until that is done an answer says from where on it is whole.
 */
export const threadTurnsMigration: Migration = {
  id: '022-thread-turns',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.asVoid(
      Effect.all([
        sql`CREATE TABLE thread_turns (
          thread_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          id TEXT NOT NULL,
          at INTEGER NOT NULL,
          label TEXT NOT NULL,
          preview TEXT,
          tools TEXT NOT NULL,
          failed INTEGER NOT NULL,
          PRIMARY KEY (thread_id, seq)
        ) WITHOUT ROWID`,
        // The newest message the rows of a thread cover. Its own row: a thread no person wrote in has no turn to hold it.
        sql`CREATE TABLE thread_turn_reads (thread_id TEXT PRIMARY KEY, read_to INTEGER NOT NULL) WITHOUT ROWID`,
      ]),
    ),
  ),
}

/**
 * How the work after a person's message went on (`TurnWork`). A read mark without `with_work` stands for turns kept without
 * it: before this migration, or after it by the server that still drained. They come from the messages alone, so the next
 * read of the thread works them out again.
 */
export const threadTurnWorkMigration: Migration = {
  id: '024-thread-turn-work',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.asVoid(
      Effect.all([sql`ALTER TABLE thread_turns ADD COLUMN work TEXT`, sql`ALTER TABLE thread_turn_reads ADD COLUMN with_work INTEGER NOT NULL DEFAULT 0`]),
    ),
  ),
}

/**
 * Who sent the message that opens each turn. Read from the message itself, one row meant three or four pages of its text:
 * 264 turns of the longest thread took 941 pages, and a server whose file was not in memory stood still for 0.6 s (2026-12-25).
 * One statement: a home keeps few such rows (298 on the longest-running one), and `rowsOf` reads any it leaves without.
 */
export const turnAuthorsMigration: Migration = {
  // migration-guard-allow: one short row per kept turn, 299 on the longest-running home (2026-12-25), once
  id: '027-turn-authors',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.gen(function* () {
      yield* sql`ALTER TABLE thread_turns ADD COLUMN author_id TEXT`
      yield* sql`UPDATE thread_turns SET author_id = (SELECT json_extract(author, '$.id') FROM messages WHERE messages.id = thread_turns.id)`
    }),
  ),
}

/**
 * Which messages of a thread are folded into its rows: those after `after`, up to and with `upto`. `head` is what the
 * messages at its start add to a turn opened further down, until that one is folded too. A thread read to its end before
 * is one span from its start, so it is never folded again; one with turns kept without their work has none and keeps its
 * short rows meanwhile.
 */
export const threadTurnSpansMigration: Migration = {
  // migration-guard-allow: one short row per thread whose turns were read, 6 on the longest-running home (2026-12-25), once
  id: '029-thread-turn-spans',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.gen(function* () {
      yield* sql`CREATE TABLE thread_turn_spans (
        thread_id TEXT NOT NULL,
        upto INTEGER NOT NULL,
        after INTEGER NOT NULL,
        head TEXT,
        PRIMARY KEY (thread_id, upto)
      ) WITHOUT ROWID`
      yield* sql`INSERT INTO thread_turn_spans (thread_id, upto, after) SELECT thread_id, read_to, 0 FROM thread_turn_reads WHERE with_work = 1`
      // The server of the version before still drains and folds from its read mark on. What it adds to a whole thread counts;
      // where a thread is half folded it writes over these rows, so they are folded again.
      yield* sql`CREATE TRIGGER thread_turn_reads_added AFTER INSERT ON thread_turn_reads BEGIN
        UPDATE thread_turn_spans SET upto = NEW.read_to WHERE thread_id = NEW.thread_id AND NEW.with_work = 1 AND after = 0 AND upto < NEW.read_to
          AND NOT EXISTS (SELECT 1 FROM thread_turn_spans other WHERE other.thread_id = NEW.thread_id AND other.after > 0);
        DELETE FROM thread_turn_spans WHERE thread_id = NEW.thread_id AND NOT (NEW.with_work = 1 AND after = 0 AND upto = NEW.read_to);
      END`
    }),
  ),
}

/** Messages one statement of a read folds. A thread no longer than this is read whole at its first read. */
const foldedAtOnce = 32
/** What came since the last read is folded by the read itself up to this many messages; more is the filling's work. */
const foldedByRead = 256

/** The first step of the filling, the most a step takes, and how long one may hold the server. */
const firstFill = 8
const largestFill = 256
const fillMillis = 20

/** When the turns of long threads are worked out, beside the reads. */
export interface TurnFillOptions {
  /** The shortest pause between two steps. Default 100 ms; a step is followed by at least five times what it took. */
  readonly pause?: Duration.Input
  /** How long after a start each pause is three times as long. Default 2 minutes. */
  readonly calm?: Duration.Input
  /** How long after a start the threads a server before left half done go on. Default 1 minute. */
  readonly resumeAfter?: Duration.Input
}

const Tools = Schema.fromJsonString(Schema.Array(Schema.String))
/** The failures are the turn's own column (`failed`). The message's id is kept, not sent: its place names it. */
const Work = Schema.NullOr(Schema.fromJsonString(TurnWork.mapFields(fields => ({ id: Schema.String, ...Struct.omit(fields, ['failures']) }))))

const TurnRow = Schema.Struct({
  /** Null for a turn kept before its author was, once its message is in the archive. */
  by: Schema.NullOr(Schema.String),
  id: Schema.String,
  seq: Schema.Number,
  at: Schema.Number,
  label: Schema.String,
  preview: Schema.NullOr(Schema.String),
  tools: Tools,
  /** How many tool results failed. */
  failed: Schema.Number,
  work: Work,
})
type TurnRow = typeof TurnRow.Type

/** What one message says about its turn; `asked` is a person's message, which opens one. */
const FoldedRow = Schema.Struct({
  id: Schema.String,
  seq: Schema.Number,
  at: Schema.Number,
  asked: Schema.Number,
  by: Schema.String,
  words: Schema.NullOr(Schema.String),
  first: Schema.NullOr(Schema.String),
  last: Schema.NullOr(Schema.String),
  tools: Schema.NullOr(Tools),
  failed: Schema.NullOr(Schema.Number),
})

/** What the messages after a person's add to its turn. */
const TurnPart = TurnRow.mapFields(Struct.pick(['preview', 'tools', 'failed', 'work']))
type TurnPart = typeof TurnPart.Type
const Head = Schema.NullOr(Schema.fromJsonString(TurnPart))

const Span = Schema.Struct({ upto: Schema.Number, after: Schema.Number })
const HeadedSpan = Schema.Struct({ ...Span.fields, head: Head })
/** Messages in a row, folded: the turns they opened, and what they add to the one before. */
interface Piece {
  readonly after: number
  readonly upto: number
  readonly head: TurnPart | null
  readonly turns: ReadonlyArray<TurnRow>
}

/** Which messages of a thread to fold. */
interface FoldAsked {
  readonly thread: string
  readonly after: number
  readonly upto: number
  readonly order: 'ASC' | 'DESC'
  readonly limit: number
}

const Marks = Schema.Struct({
  newest: Schema.Number,
  /** Every message a person wrote up to here has its row, with its work or without. */
  listed: Schema.Number,
  /** Newest first. */
  spans: Schema.fromJsonString(Schema.Array(Span)),
})
type Marks = typeof Marks.Type

const decodeTurns = Schema.decodeUnknownEffect(Schema.Array(TurnRow))
const decodeFolded = Schema.decodeUnknownEffect(Schema.Array(FoldedRow))
const decodeMarks = Schema.decodeUnknownEffect(Schema.Array(Marks))
const decodeSpans = Schema.decodeUnknownEffect(Schema.Array(HeadedSpan))
const decodeThreadIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread_id: Schema.String })))
const encodeHead = Schema.encodeEffect(Head)
const encodeTools = Schema.encodeEffect(Tools)
const encodeWork = Schema.encodeEffect(Work)

/** A turn's title: the person's words in one line, clipped where a list row stops reading. */
const maxLabel = 120
/** The start of a turn's answer, and its last words, clipped where a list row stops reading. */
const maxPreview = 240

/** One line out of a message's text, or `''`: every run of space, tab and newline becomes a single space. */
const oneLine = (text: string | null): string => (text ?? '').replace(/\s+/gu, ' ').trim()

const clipped = (text: string, most: number): string => (text.length > most ? `${text.slice(0, most - 1)}…` : text)

/** The tools that change what they point at, and those that run something, as a list words them (`turnKind`). */
const editTools = /write|edit|patch|move|delete|remove|create/u
const shellTools = /shell|exec|run|command/u
/** The tools a turn asks a person something with. */
const questionTools = new Set(['questions.ask', 'questions_ask', 'AskUserQuestion'])

/** What a turn did, from the tools its answer called. */
const turnState = (tools: ReadonlyArray<string>): TurnState => {
  if (tools.some(tool => editTools.test(tool))) return 'edited'
  if (tools.some(tool => shellTools.test(tool))) return 'commands'
  return tools.length > 0 ? 'tools' : 'answered'
}

/** `whole`: every message of the turn is folded, so its work is known. */
/** A turn as the read answers it. Without `words` its label stays `''`, which a read label never is. */
const toTurn = (row: TurnRow, whole: boolean, words: boolean): TurnSummary => ({
  seq: row.seq,
  at: row.at,
  ...(row.by === null ? {} : { by: row.by }),
  label: !words ? '' : row.label === '' ? 'User message' : row.label,
  preview: row.preview ?? '',
  state: turnState(row.tools),
  failed: row.failed !== 0,
  question: row.tools.some(tool => questionTools.has(tool)),
  ...(whole ? { work: row.work === null ? null : { ...Struct.omit(row.work, ['id']), failures: row.failed } } : {}),
})

const partOf = (row: typeof FoldedRow.Type): TurnPart => ({
  preview: row.first === null ? null : clipped(oneLine(row.first), maxPreview),
  tools: [...new Set(row.tools ?? [])],
  failed: row.failed ?? 0,
  work: {
    id: row.id,
    seq: row.seq,
    until: row.at,
    messages: 1,
    edits: (row.tools ?? []).filter(tool => editTools.test(tool)).length,
    last: clipped(oneLine(row.last), maxPreview),
  },
})

/** The work of both: the newest message that says something is the one a jump lands on, else the newest. */
const workOf = (older: TurnRow['work'], newer: TurnRow['work']): TurnRow['work'] => {
  if (older === null || newer === null) return older ?? newer
  const { id, seq, last } = newer.last !== '' || older.last === '' ? newer : older
  return { id, seq, last, until: newer.until, messages: older.messages + newer.messages, edits: older.edits + newer.edits }
}

/** Two neighbouring parts of one turn. How a turn is cut into parts, and which are joined first, changes nothing. */
const joined = (older: TurnPart | null, newer: TurnPart): TurnPart => ({
  preview: older?.preview ?? newer.preview,
  tools: [...new Set([...(older?.tools ?? []), ...newer.tools])],
  failed: (older?.failed ?? 0) + newer.failed,
  work: workOf(older?.work ?? null, newer.work),
})

const fold = (rows: ReadonlyArray<typeof FoldedRow.Type>): Pick<Piece, 'head' | 'turns'> => {
  let head: TurnPart | null = null
  const turns: Array<TurnRow> = []
  for (const row of rows) {
    const { id, seq, at, by } = row
    const turn = turns.at(-1)
    if (row.asked === 1) turns.push({ by, id, seq, at, label: clipped(oneLine(row.words), maxLabel), preview: null, tools: [], failed: 0, work: null })
    else if (turn === undefined) head = joined(head, partOf(row))
    else turns[turns.length - 1] = { ...turn, ...joined(turn, partOf(row)) }
  }
  return { head, turns }
}

/** Whether every message a person wrote has its row, with its work or without. */
const allListed = ({ listed, newest, spans }: Marks): boolean => {
  let at = newest
  while (at > listed) {
    const span = spans.find(each => each.after < at && each.upto >= at)
    if (span === undefined) return false
    at = span.after
  }
  return true
}

/** The seq from which on every turn is here and whole; undefined when all of them are. */
const missingBefore = ({ newest, spans }: Marks): number | undefined => {
  const top = spans[0]
  if ((top?.upto ?? 0) < newest) return newest + 1
  return top === undefined || top.after === 0 ? undefined : top.after + 1
}

export const makeThreadTurns = (
  sql: SqlClient.SqlClient,
  /** False where nothing runs `fillTurns` (a one-shot command): a read there works the thread out itself, and nobody waits. */
  options: { readonly filled?: boolean } = {},
) => {
  /** The threads a read found unfinished, the last one asked for at the end. */
  const unfinished = new Set<string>()
  const wanted = Latch.makeUnsafe(false)
  const ask = (thread: string) => {
    unfinished.delete(thread)
    unfinished.add(thread)
    wanted.openUnsafe()
  }

  const marksOf = (thread: string) =>
    Effect.map(
      Effect.flatMap(
        sql`SELECT max(COALESCE((SELECT MAX(seq) FROM messages WHERE thread_id = ${thread}), 0),
              COALESCE((SELECT MAX(upto_seq) FROM thread_shared WHERE thread_id = ${thread}), 0)) AS newest,
            COALESCE((SELECT read_to FROM thread_turn_reads WHERE thread_id = ${thread}), 0) AS listed,
            (SELECT json_group_array(json_object('upto', upto, 'after', after)) FROM (SELECT upto, after FROM thread_turn_spans WHERE thread_id = ${thread} ORDER BY upto DESC)) AS spans
          FROM threads WHERE id = ${thread}`,
        decodeMarks,
      ),
      ([row]) => row,
    )

  /** The messages after `after`, up to and with `upto`, each read once. The `LIKE`s skip parsing the ones that hold no words or name no tool. */
  const foldable = (input: FoldAsked) =>
    ThreadShared.settled(
      sql,
      Effect.flatMap(ThreadShared.stretchesOf(sql, input.thread), stretches =>
        stretches === undefined
          ? foldableOwn(input)
          : ThreadShared.acrossStretches(
              input.thread,
              ThreadShared.within(stretches, input, input.order === 'ASC' ? 'asc' : 'desc'),
              input.limit,
              (stretch, limit) => foldableOwn({ ...stretch, order: input.order, limit }),
            ),
      ),
    )

  const foldableOwn = (input: FoldAsked) =>
    Effect.flatMap(
      sql`SELECT id, seq, at, json_extract(author, '$.kind') = 'human' AS asked, json_extract(author, '$.id') AS by,
          CASE WHEN json_extract(author, '$.kind') = 'human' THEN
            (SELECT group_concat(json_extract(part.value, '$.text'), ' ') FROM json_each(parts) part WHERE json_extract(part.value, '$._tag') = 'Text')
          END AS words,
          CASE WHEN json_extract(author, '$.kind') <> 'human' AND parts LIKE '%"Text"%' THEN
            (SELECT json_extract(part.value, '$.text') FROM json_each(parts) part WHERE json_extract(part.value, '$._tag') = 'Text' ORDER BY part.key LIMIT 1)
          END AS first,
          CASE WHEN json_extract(author, '$.kind') <> 'human' AND parts LIKE '%"Text"%' THEN
            (SELECT json_extract(part.value, '$.text') FROM json_each(parts) part
              WHERE json_extract(part.value, '$._tag') = 'Text' AND trim(json_extract(part.value, '$.text')) <> '' ORDER BY part.key DESC LIMIT 1)
          END AS last,
          CASE WHEN parts LIKE '%"ToolCall"%' THEN
            (SELECT json_group_array(json_extract(part.value, '$.tool')) FROM json_each(parts) part WHERE json_extract(part.value, '$._tag') = 'ToolCall')
          END AS tools,
          CASE WHEN parts LIKE '%"ToolResult"%' THEN
            (SELECT SUM(COALESCE(json_extract(part.value, '$.isError'), 0)) FROM json_each(parts) part WHERE json_extract(part.value, '$._tag') = 'ToolResult')
          END AS failed
        FROM messages WHERE thread_id = ${input.thread} AND seq > ${input.after} AND seq <= ${input.upto} ORDER BY seq ${sql.literal(input.order)} LIMIT ${input.limit}`,
      decodeFolded,
    )

  // Without `words` the database leaves the label, the preview and the work's last words out: nothing reads or sends them.
  // A server of the version before writes turns without their author while this one starts: only those read the message.
  const rowsOf = (thread: string, from: number, last: number, to = Number.MAX_SAFE_INTEGER, words = true) =>
    Effect.flatMap(
      sql`SELECT id, seq, at, ${sql.literal(words ? 'label, preview' : "'' AS label, '' AS preview")}, tools, failed,
          ${sql.literal(words ? 'work' : "CASE WHEN work IS NULL THEN NULL ELSE json_set(work, '$.last', '') END AS work")},
          COALESCE(author_id, (SELECT json_extract(author, '$.id') FROM messages WHERE messages.id = thread_turns.id)) AS by FROM thread_turns
        WHERE thread_id = ${thread} AND seq >= ${from} AND seq <= ${to} ORDER BY seq DESC LIMIT ${last}`,
      decodeTurns,
    )

  const keepTurn = (thread: string, turn: TurnRow) =>
    Effect.flatMap(
      Effect.all([encodeTools(turn.tools), encodeWork(turn.work)]),
      ([tools, work]) => sql`INSERT OR REPLACE INTO thread_turns (thread_id, seq, id, at, label, preview, tools, failed, work, author_id)
        VALUES (${thread}, ${turn.seq}, ${turn.id}, ${turn.at}, ${turn.label}, ${turn.preview}, ${tools}, ${turn.failed}, ${work}, ${turn.by})`,
    )

  /** Keeps a piece and joins it to the spans it touches, unless another read kept some of it first or the thread is gone. */
  const keep = (thread: string, piece: Piece) =>
    Effect.gen(function* () {
      const now = yield* marksOf(thread)
      // `newest` is behind when the messages moved to the thread's archive meanwhile.
      if (now === undefined || now.newest < piece.upto) return
      const spans = yield* Effect.flatMap(sql`SELECT upto, after, head FROM thread_turn_spans WHERE thread_id = ${thread}`, decodeSpans)
      if (spans.some(span => span.after < piece.upto && span.upto > piece.after)) return
      const above = spans.find(span => span.after === piece.upto)
      const below = spans.find(span => span.upto === piece.after)
      const turns = [...piece.turns]
      let { head } = piece
      if (above !== undefined && above.head !== null) {
        const last = turns.at(-1)
        if (last === undefined) head = joined(head, above.head)
        else turns[turns.length - 1] = { ...last, ...joined(last, above.head) }
      }
      if (below !== undefined) {
        const [open] = yield* rowsOf(thread, below.after + 1, 1, below.upto)
        if (head !== null && open !== undefined) turns.unshift({ ...open, ...joined(open, head) })
        if (open !== undefined || head === null) head = below.head
        else head = joined(below.head, head)
      }
      yield* Effect.forEach(turns, turn => keepTurn(thread, turn), { discard: true })
      const upto = above?.upto ?? piece.upto
      const after = below?.after ?? piece.after
      yield* sql`DELETE FROM thread_turn_spans WHERE thread_id = ${thread} AND upto >= ${piece.after} AND upto <= ${upto} AND after >= ${after}`
      // Before a person's first message there is no turn to add to.
      const kept = yield* encodeHead(after === 0 ? null : head)
      yield* sql`INSERT INTO thread_turn_spans (thread_id, upto, after, head) VALUES (${thread}, ${upto}, ${after}, ${kept})`
      // The read mark says up to where every turn is listed, and with its work only for a thread that is one span.
      if (after === 0 && upto >= Math.max(now.listed, now.spans[0]?.upto ?? 0))
        yield* sql`INSERT INTO thread_turn_reads (thread_id, read_to, with_work) VALUES (${thread}, ${upto}, 1)
          ON CONFLICT (thread_id) DO UPDATE SET read_to = excluded.read_to, with_work = 1`
      else yield* sql`UPDATE thread_turn_reads SET with_work = 0 WHERE thread_id = ${thread} AND with_work = 1`
    }).pipe(sql.withTransaction)

  /** Folds the newest messages no span covers, at most `size`; undefined when none are left. */
  const fillStep = Effect.fn('thread turns fill')(function* (thread: string, size: number) {
    const now = yield* marksOf(thread)
    if (now === undefined) return undefined
    const [top, second] = now.spans
    const above = top === undefined || top.upto < now.newest
    const upto = above ? now.newest : top.after
    const after = (above ? top : second)?.upto ?? 0
    // Without messages the thread went to its archive, and its turns are asked for again once it is back.
    if (now.newest === 0 || upto <= after) return undefined
    const [took, found] = yield* Effect.timed(foldable({ thread, after, upto, order: 'DESC', limit: size }))
    const rows = found.toReversed()
    const [first] = rows
    yield* keep(thread, { after: first === undefined || rows.length < size ? after : first.seq - 1, upto, ...fold(rows) })
    yield* Effect.annotateCurrentSpan({ thread, messages: rows.length })

    return Duration.toMillis(took)
  })

  const nextSize = (size: number, took: number) => Math.max(1, Math.min(size * 2, largestFill, Math.floor((size * fillMillis) / Math.max(took, 0.01))))

  /** Folds what came since the last read, when that is little. The rest is asked of `fillTurns`: a read never waits for a history. */
  const catchUp = Effect.fnUntraced(function* (thread: string) {
    let now = yield* marksOf(thread)
    const begun = now?.newest ?? 0
    while (now !== undefined) {
      const top = now.spans[0]
      const read = top?.upto ?? 0
      if (read >= begun || begun - read > (top === undefined ? foldedAtOnce : foldedByRead)) break
      const rows = yield* foldable({ thread, after: read, upto: begun, order: 'ASC', limit: foldedAtOnce })
      const last = rows.at(-1)
      if (last === undefined) break
      yield* keep(thread, { after: read, upto: last.seq, ...fold(rows) })
      if (last.seq < begun) yield* Effect.yieldNow
      now = yield* marksOf(thread)
    }
    if (now === undefined || missingBefore({ ...now, newest: begun }) === undefined) return now && { ...now, newest: begun }
    if (options.filled !== false) {
      ask(thread)
      return { ...now, newest: begun }
    }
    let size = firstFill
    let took = yield* fillStep(thread, size)
    while (took !== undefined) {
      size = nextSize(size, took)
      yield* Effect.yieldNow
      took = yield* fillStep(thread, size)
    }
    return yield* marksOf(thread)
  })

  /**
   * Works out the threads that need it, one small step at a time with a pause after each, the one asked for last first.
   * Every step is kept, so a restart goes on where it was. Runs until it is interrupted.
   */
  const fillTurns = Effect.fnUntraced(function* (fill: TurnFillOptions) {
    const pause = Duration.toMillis(fill.pause ?? Duration.millis(100))
    const calmUntil = (yield* Clock.currentTimeMillis) + Duration.toMillis(fill.calm ?? Duration.minutes(2))
    const wait = Effect.fnUntraced(function* (took: number) {
      if (pause === 0) return yield* Effect.yieldNow
      yield* calmPause(Math.max(pause, took * 5) * ((yield* Clock.currentTimeMillis) < calmUntil ? 3 : 1))
    })
    const resume = Effect.sleep(fill.resumeAfter ?? Duration.minutes(1)).pipe(
      Effect.andThen(
        Effect.flatMap(
          // whole-table-read: a few short rows per thread whose turns were read, once per start, a minute after it
          sql`SELECT DISTINCT thread_id FROM thread_turn_spans WHERE after > 0`,
          decodeThreadIds,
        ),
      ),
      Effect.map(rows => {
        const asked = [...unfinished]
        for (const row of rows) ask(row.thread_id)
        // What a reader waits for goes first.
        for (const thread of asked) ask(thread)
      }),
      Effect.catchCause(cause =>
        Effect.logWarning('threads: the threads whose turns are half worked out could not be read; opening one goes on with it', cause),
      ),
    )
    const work = Effect.gen(function* () {
      let size = firstFill
      while (true) {
        yield* wanted.await
        const thread = [...unfinished].at(-1)
        if (thread === undefined) {
          wanted.closeUnsafe()
          continue
        }
        const took = yield* fillStep(thread, size).pipe(
          Effect.catchCause(cause =>
            Effect.as(Effect.logWarning(`threads: the turns of ${thread} are not worked out yet; the next read of it tries again`, cause), undefined),
          ),
        )
        if (took === undefined) unfinished.delete(thread)
        else size = nextSize(size, took)
        yield* wait(took ?? 0)
      }
    })
    return yield* Effect.all([resume, work], { concurrency: 'unbounded', discard: true })
  })

  const listTurns = Effect.fnUntraced(function* (input: {
    readonly thread: string
    readonly from?: number | undefined
    readonly last?: number | undefined
    readonly words?: boolean | undefined
  }) {
    const marks = yield* catchUp(input.thread)
    const words = input.words !== false
    const rows = yield* rowsOf(input.thread, input.from ?? 0, input.last ?? -1, Number.MAX_SAFE_INTEGER, words)
    const missing = marks && missingBefore(marks)
    const isWhole = (row: TurnRow, newer: TurnRow | undefined): boolean => {
      if (marks === undefined || missing === undefined || row.seq >= missing) return true
      const span = marks.spans.find(each => each.after < row.seq && each.upto >= row.seq)
      // The newest turn of a span goes on in the messages above it, which are not folded yet.
      return span !== undefined && newer !== undefined && newer.seq <= span.upto
    }
    const turns: ReadonlyArray<TurnSummary> = rows.map((row, index) => toTurn(row, isWhole(row, rows[index - 1]), words)).reverse()

    return { turns, ...(missing === undefined ? {} : { missingBefore: missing }) }
  })

  /** Whether the rows name every message a person wrote in the thread; what is missing is asked for. */
  const listsPeople = (thread: string) => Effect.map(catchUp(thread), marks => marks === undefined || allListed(marks))

  return { listTurns, listsPeople, fillTurns }
}
