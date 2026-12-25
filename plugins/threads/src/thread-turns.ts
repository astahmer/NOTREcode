import type { Migration } from '@notrecode/storage'
import { Effect, Schema, Semaphore, Struct } from 'effect'
import { SqlClient } from 'effect/sql'
import { type TurnState, type TurnSummary, TurnWork } from './contracts.ts'

/**
 * The turns of a thread, one short row each, kept once worked out. Messages are only ever added after a thread's newest, so
 * what a read already folded never changes: each read folds the messages that came since and answers from the rows. Before,
 * every page that opened a thread read all its bodies in one statement while the server waited (2026-12-24: 5 to 14 s).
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
  id: '027-turn-authors',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.gen(function* () {
      yield* sql`ALTER TABLE thread_turns ADD COLUMN author_id TEXT`
      yield* sql`UPDATE thread_turns SET author_id = (SELECT json_extract(author, '$.id') FROM messages WHERE messages.id = thread_turns.id)`
    }),
  ),
}

/** Messages one statement folds: a few milliseconds of bodies, then the server answers whoever else asked. */
const foldedAtOnce = 256

const Tools = Schema.fromJsonString(Schema.Array(Schema.String))
/** The failures are the turn's own column (`failed`). */
const Work = Schema.NullOr(Schema.fromJsonString(TurnWork.mapFields(Struct.omit(['failures']))))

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

const ReadTo = Schema.Struct({ read_to: Schema.Number, newest: Schema.Number })

const decodeTurns = Schema.decodeUnknownEffect(Schema.Array(TurnRow))
const decodeFolded = Schema.decodeUnknownEffect(Schema.Array(FoldedRow))
const decodeReadTo = Schema.decodeUnknownEffect(Schema.Array(ReadTo))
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

const toTurn = (row: TurnRow): TurnSummary => ({
  id: row.id,
  seq: row.seq,
  at: row.at,
  ...(row.by === null ? {} : { by: row.by }),
  label: row.label === '' ? 'User message' : row.label,
  preview: row.preview ?? '',
  state: turnState(row.tools),
  failed: row.failed !== 0,
  question: row.tools.some(tool => questionTools.has(tool)),
  work: row.work === null ? null : { ...row.work, failures: row.failed },
})

/** The work of a turn with one more message: the newest that says something is the one a jump lands on, else the newest. */
const worked = (work: TurnRow['work'], row: typeof FoldedRow.Type): NonNullable<TurnRow['work']> => {
  const said = clipped(oneLine(row.last), maxPreview)
  const end = work === null || said !== '' || work.last === '' ? { id: row.id, seq: row.seq, last: said } : { id: work.id, seq: work.seq, last: work.last }
  return {
    ...end,
    until: row.at,
    messages: (work?.messages ?? 0) + 1,
    edits: (work?.edits ?? 0) + (row.tools ?? []).filter(tool => editTools.test(tool)).length,
  }
}

/** The turns `rows` changed: `open`, the thread's newest so far, with what they add to it, and those they opened. */
const fold = (open: TurnRow | undefined, rows: ReadonlyArray<typeof FoldedRow.Type>): ReadonlyArray<TurnRow> => {
  const turns: Array<TurnRow> = open === undefined ? [] : [open]
  for (const row of rows) {
    if (row.asked === 1) {
      turns.push({
        by: row.by,
        id: row.id,
        seq: row.seq,
        at: row.at,
        label: clipped(oneLine(row.words), maxLabel),
        preview: null,
        tools: [],
        failed: 0,
        work: null,
      })
      continue
    }
    const turn = turns.at(-1)
    // Before a person's first message there is no turn to add to.
    if (turn === undefined) continue
    turns[turns.length - 1] = {
      ...turn,
      preview: turn.preview ?? (row.first === null ? null : clipped(oneLine(row.first), maxPreview)),
      tools: row.tools === null ? turn.tools : [...new Set([...turn.tools, ...row.tools])],
      failed: turn.failed + (row.failed ?? 0),
      work: worked(turn.work, row),
    }
  }

  return turns
}

export const makeThreadTurns = (sql: SqlClient.SqlClient) => {
  /** One long read for the whole server: after a restart several threads open at once, and their parts together would stop it. */
  const longRead = Semaphore.makeUnsafe(1)

  const readTo = (thread: string) =>
    Effect.map(
      Effect.flatMap(
        sql`SELECT COALESCE((SELECT read_to FROM thread_turn_reads WHERE thread_id = ${thread} AND with_work = 1), 0) AS read_to,
            COALESCE((SELECT MAX(seq) FROM messages WHERE thread_id = ${thread}), 0) AS newest
          FROM threads WHERE id = ${thread}`,
        decodeReadTo,
      ),
      ([row]) => row,
    )

  /** The next messages after `after`, each read once. The `LIKE`s skip parsing the ones that hold no words or name no tool. */
  const foldable = (thread: string, after: number) =>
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
        FROM messages WHERE thread_id = ${thread} AND seq > ${after} ORDER BY seq LIMIT ${foldedAtOnce}`,
      decodeFolded,
    )

  // A server of the version before writes turns without their author while this one starts: only those read the message.
  const rowsOf = (thread: string, from: number, last: number) =>
    Effect.flatMap(
      sql`SELECT id, seq, at, label, preview, tools, failed, work,
          COALESCE(author_id, (SELECT json_extract(author, '$.id') FROM messages WHERE messages.id = thread_turns.id)) AS by FROM thread_turns
        WHERE thread_id = ${thread} AND seq >= ${from} ORDER BY seq DESC LIMIT ${last}`,
      decodeTurns,
    )

  /** Keeps what one batch changed, unless another read moved on first or the thread was deleted meanwhile. */
  const keep = (thread: string, after: number, to: number, turns: ReadonlyArray<TurnRow>) =>
    Effect.gen(function* () {
      const now = yield* readTo(thread)
      if (now === undefined || now.read_to !== after) return
      // From the start: what is kept has no work, or is not there.
      if (after === 0) yield* sql`DELETE FROM thread_turns WHERE thread_id = ${thread}`
      yield* Effect.forEach(
        turns,
        turn =>
          Effect.flatMap(
            Effect.all([encodeTools(turn.tools), encodeWork(turn.work)]),
            ([tools, work]) => sql`INSERT OR REPLACE INTO thread_turns (thread_id, seq, id, at, label, preview, tools, failed, work, author_id)
              VALUES (${thread}, ${turn.seq}, ${turn.id}, ${turn.at}, ${turn.label}, ${turn.preview}, ${tools}, ${turn.failed}, ${work}, ${turn.by})`,
          ),
        { discard: true },
      )
      yield* sql`INSERT OR REPLACE INTO thread_turn_reads (thread_id, read_to, with_work) VALUES (${thread}, ${to}, 1)`
    }).pipe(sql.withTransaction)

  /** Folds the messages that came since the last read, up to the newest when this one began: a busy thread never holds it. */
  const foldAll = Effect.fnUntraced(function* (thread: string) {
    const begun = yield* readTo(thread)
    let after = begun?.read_to ?? 0
    while (begun !== undefined && after < begun.newest) {
      const [open] = after === 0 ? [] : yield* rowsOf(thread, 0, 1)
      const rows = yield* foldable(thread, after)
      const last = rows.at(-1)
      if (last === undefined) return
      const turns = fold(open, rows)
      yield* keep(
        thread,
        after,
        last.seq,
        turns.filter(turn => turn !== open),
      )
      yield* Effect.yieldNow
      const now = yield* readTo(thread)
      if (now === undefined) return
      after = now.read_to
    }
  })

  /** What one part covers is read at once; a longer way waits for the long read before it, and finds it done when that was the same thread. */
  const catchUp = Effect.fnUntraced(function* (thread: string) {
    const now = yield* readTo(thread)
    if (now === undefined || now.newest <= now.read_to) return
    yield* now.newest - now.read_to <= foldedAtOnce ? foldAll(thread) : Semaphore.withPermit(longRead)(foldAll(thread))
  })

  const listTurns = (input: { readonly thread: string; readonly from?: number | undefined; readonly last?: number | undefined }) =>
    catchUp(input.thread).pipe(
      Effect.andThen(rowsOf(input.thread, input.from ?? 0, input.last ?? -1)),
      Effect.map((rows): ReadonlyArray<TurnSummary> => rows.map(toTurn).reverse()),
    )

  return { listTurns, catchUp }
}
