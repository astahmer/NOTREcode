import { ContentHash } from '@notrecode/kernel/hash'
import { Data, Effect, FileSystem, Option, Schema, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'
import { LandingQueueUnavailable } from './contracts.ts'
import { StoreModel } from './landing-store-model.ts'
import { type DamagedLedgerLine, type FleetEvent, isStatus, type LedgerLine, LandingQueueFiles } from './landing-fleet.ts'

/**
 * R3a: the fleet ledger (`ledger.tsv`) mirrored into plugin storage, read-only. The file stays the source of truth and the
 * only thing the consumer and the landers write; this module copies it, line by line and in file order, into
 * `integration_fleet_events` (store.ts migration 011) so `landing.history` and the verdict by seq can answer from the
 * database instead of parsing the file on every poll.
 *
 * Three claims the import keeps:
 *
 * - **Append-only, never a lock.** It only reads complete lines: it takes no `.qadd.lock`, writes nothing to the queue
 *   folder, and the text after the last newline is a line still being appended, so it waits for the next pass.
 * - **Resumable and honest about a rotation.** The cursor holds how many lines it took and the hash of the last one. A
 *   file that no longer holds that line (truncated, rotated, rewritten) is re-imported from the start, replacing every row
 *   in one transaction, so no reader ever answers a mix of two files.
 * - **A damaged line never blocks the ones after it.** It is skipped, counted and named by ordinal and reason; the rows
 *   after it are imported.
 *
 * A pass imports in bounded batches (one transaction each, yielding between them), so the first run over a large ledger
 * does not hold the event loop the server answers on.
 */

/** One row of `integration_fleet_events`: one ledger line, keyed by its 1-based line number. */
export interface MirrorRow {
  readonly ordinal: number
  readonly seq: number
  readonly time: string
  readonly bookmark: string
  readonly state: string
  readonly detail: string
}

/** What one import pass did, and why it did nothing when it did nothing. */
export interface MirrorReport {
  /** Complete lines the ledger held when the pass read it; the cursor's count when it read nothing. */
  readonly lines: number
  /** Rows this pass wrote. */
  readonly imported: number
  /** True when every row was replaced: the file no longer held the line the cursor named. */
  readonly replaced: boolean
  /** Lines nobody could read, by ordinal and reason. They are skipped, never fatal. */
  readonly damaged: ReadonlyArray<DamagedLedgerLine>
  /** Why the pass imported nothing: the ledger is missing, unreadable or empty. Null when it read the file. */
  readonly reason: string | null
  /** Moves whenever the ledger did: what a reader caches its answer on. */
  readonly version: string
}

/** The ledger's events with the import caught up to the end of the file first. */
interface MirrorEvents {
  readonly events: ReadonlyArray<FleetEvent>
  readonly version: string
  readonly report: MirrorReport
}

/** Whether the file and the rows agree, and the first line they do not. */
interface LedgerComparison {
  readonly agree: boolean
  /** The first ordinal the two sides differ on; null when they agree or the file could not be read. */
  readonly ordinal: number | null
  /** The file's line there, or null when the file is shorter. */
  readonly file: MirrorRow | null
  /** The table's row there, or null when the table is shorter. */
  readonly table: MirrorRow | null
  readonly reason: string | null
}

/** One event to write through (R3b): the time is stamped by the caller, the line's place is the mirror's. */
export interface LedgerWrite {
  readonly seq: number
  readonly at: string
  readonly branch: string
  readonly state: string
  readonly detail: string
}

export interface LedgerMirror {
  readonly importNow: Effect.Effect<MirrorReport, LandingQueueUnavailable>
  /**
   * R3b: one event written into the table and exported to `ledger.tsv` in one transaction. The caller holds the ledger's
   * `.seq.lock`. Answers the row as a reader reads it back.
   */
  readonly write: (event: LedgerWrite) => Effect.Effect<MirrorRow, LandingQueueUnavailable>
  readonly events: Effect.Effect<MirrorEvents, LandingQueueUnavailable>
  readonly rows: Effect.Effect<ReadonlyArray<MirrorRow>, LandingQueueUnavailable>
  readonly compare: Effect.Effect<LedgerComparison, LandingQueueUnavailable>
  /**
   * R3b-2's boot step, before the server consumes: the table is the source of truth, so rows the export lacks past its
   * end are appended to `ledger.tsv`. Run before any import, which would otherwise read the shorter file as a rotation.
   */
  readonly reconcile: Effect.Effect<LedgerReconcile, LandingQueueUnavailable>
}

/** What the boot reconcile did: the lines it appended, and the comparison after them. */
interface LedgerReconcile {
  readonly appended: number
  readonly comparison: LedgerComparison
}

const MirrorRowView = Schema.Struct({
  ordinal: Schema.Number,
  seq: Schema.Number,
  time: Schema.String,
  bookmark: Schema.String,
  state: Schema.String,
  detail: Schema.String,
})
const CursorView = Schema.Struct({ lines: Schema.Number, hash: Schema.String, stamp: Schema.String })
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(MirrorRowView))
const decodeCursor = Schema.decodeUnknownEffect(Schema.Array(CursorView))

/** How many lines one transaction takes: small enough that a first run over a large ledger never blocks the server. */
const importBatch = 1_000

/** Any failure of the database, as the one refusal the landing reads answer with, naming the step that failed. */
const storageFailure = (what: string) => (cause: { readonly message: string }) =>
  new LandingQueueUnavailable({
    message: `the fleet ledger mirror could not ${what}: ${cause.message}`,
    hint: 'Check that the plugin database is writable and not locked by another process, then retry.',
  })

/** Only a newline ends a line: what follows the last one is a line still being appended, and waits for its newline. */
const completeLines = (text: string): ReadonlyArray<string> => text.split('\n').slice(0, -1)

/**
 * The content hash of one line: the cursor keeps it so a file that no longer holds that line is caught rather than
 * trusted. Not a security hash — one file's own bytes, compared to itself one pass later.
 */
const hashOf = ContentHash.short

/** A file's stat as one string: it moves when bytes are appended, and when the file is replaced or truncated. */
const stampOf = (info: FileSystem.File.Info): string =>
  `${String(
    Option.getOrElse(
      Option.map(info.mtime, date => date.getTime()),
      () => 0,
    ),
  )}:${String(info.size)}:${String(Option.getOrElse(info.ino, () => 0n))}`

interface Cursor {
  readonly lines: number
  readonly hash: string
  readonly stamp: string
}

/** One ledger line in file order: its text, and what it decodes to when anybody can read it. */
interface Entry {
  readonly ordinal: number
  readonly raw: string
  readonly line: LedgerLine | undefined
}

/** A write whose export line did not land right after the bytes its catch-up read: someone else appended in between. */
class LedgerMoved extends Data.TaggedError('LedgerMoved')<{}> {}

const sameRow = (left: MirrorRow, right: MirrorRow) =>
  left.ordinal === right.ordinal &&
  left.seq === right.seq &&
  left.time === right.time &&
  left.bookmark === right.bookmark &&
  left.state === right.state &&
  left.detail === right.detail

export const makeLedgerMirror = Effect.fn('fleet ledger mirror open')(function* (input: { readonly ledger: string }) {
  const fs = yield* FileSystem.FileSystem
  const sql = yield* SqlClient.SqlClient
  // One import pass at a time in this process: the settle pass and every reader ask for one, and they share the cursor.
  const importing = yield* Semaphore.make(1)
  // The ledger's size as the last import pass's stat saw it (0 when missing). Only read under `importing`, by the writer
  // right after its own catch-up, so it is always that catch-up's size, never a second stat taken later.
  let seenSize = 0n

  // Every statement is built where it runs, never once at setup: the client a plugin holds is the one its current
  // generation provides, and one captured in a closure outlives the context it was prepared in.
  const rows = () =>
    sql`SELECT ordinal, seq, time, bookmark, state, detail FROM integration_fleet_events ORDER BY ordinal`.pipe(
      Effect.flatMap(found => decodeRows(found)),
      Effect.mapError(storageFailure('read its rows')),
    )

  const cursor = () =>
    sql`SELECT lines, hash, stamp FROM integration_fleet_import WHERE id = 1`.pipe(
      Effect.flatMap(found => decodeCursor(found)),
      Effect.map(found => found[0]),
      Effect.mapError(storageFailure('read its cursor')),
    )

  const writeCursor = (next: Cursor) =>
    sql`INSERT INTO integration_fleet_import (id, lines, hash, stamp) VALUES (1, ${next.lines}, ${next.hash}, ${next.stamp})
      ON CONFLICT (id) DO UPDATE SET lines = excluded.lines, hash = excluded.hash, stamp = excluded.stamp`.pipe(
      Effect.mapError(storageFailure('write its cursor')),
    )

  /**
   * A line already in the table is left alone: two processes on one database file (a server and a one-shot command) each
   * import the same append, and the second writes nothing twice. A rotation racing another writer heals on the next pass,
   * which compares the cursor's line to the file rather than trusting it.
   */
  const insertLine = (line: LedgerLine | undefined) =>
    line === undefined
      ? Effect.void
      : sql`INSERT OR IGNORE INTO integration_fleet_events (ordinal, seq, time, bookmark, state, detail)
        VALUES (${line.ordinal}, ${line.n}, ${line.at}, ${line.bookmark}, ${line.state}, ${line.detail})`

  /** One batch, one transaction: its rows and the cursor that names its last line commit together, or neither does. */
  const writeBatch = (batch: ReadonlyArray<Entry>, stamp: string) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* Effect.forEach(batch, entry => insertLine(entry.line), { discard: true, concurrency: 1 })
          const last = batch.at(-1)
          if (last !== undefined) yield* writeCursor({ lines: last.ordinal, hash: hashOf(last.raw), stamp })
        }),
      )
      .pipe(Effect.mapError(storageFailure('write a batch of rows')))

  /** The whole file again, replacing every row: one transaction, so a rotation is never half-visible. */
  const replaceAll = (lines: ReadonlyArray<string>, stamp: string) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM integration_fleet_events`
          const parsed = LandingQueueFiles.parseLedgerReport(lines.length === 0 ? '' : `${lines.join('\n')}\n`)
          yield* Effect.forEach(parsed.lines, line => insertLine(line), { discard: true, concurrency: 1 })
          yield* writeCursor({ lines: lines.length, hash: hashOf(lines.at(-1) ?? ''), stamp })

          return parsed
        }),
      )
      .pipe(Effect.mapError(storageFailure('replace its rows')))

  const skipped = (current: Cursor | undefined, reason: string): MirrorReport => ({
    lines: current?.lines ?? 0,
    imported: 0,
    replaced: false,
    damaged: [],
    reason,
    version: current?.stamp ?? '',
  })

  const importPass = Effect.fn('fleet ledger mirror import')(function* () {
    const current = yield* cursor()
    const info = yield* fs.stat(input.ledger).pipe(Effect.option)
    seenSize = Option.match(info, { onNone: () => 0n, onSome: found => BigInt(found.size) })
    if (Option.isNone(info)) return skipped(current, `the ledger ${input.ledger} is missing`)
    const stamp = stampOf(info.value)
    // The same stat as the last pass: no byte was appended or rewritten, so there is nothing to read.
    if (current !== undefined && current.stamp === stamp)
      return { lines: current.lines, imported: 0, replaced: false, damaged: [], reason: null, version: stamp } satisfies MirrorReport
    const text = yield* fs.readFileString(input.ledger).pipe(Effect.option)
    if (Option.isNone(text)) return skipped(current, `the ledger ${input.ledger} could not be read`)
    const lines = completeLines(text.value)
    if (lines.length === 0) return skipped(current, `the ledger ${input.ledger} is empty`)
    // The cursor's line is still the file's line: this is that file, longer. A line that moved is another file.
    const resumable = current !== undefined && current.lines <= lines.length && hashOf(lines[current.lines - 1] ?? '') === current.hash
    // A first import (no cursor yet) takes the batched path from line 1, so a large ledger never holds the server in one
    // transaction; only a file that no longer holds the cursor's line is replaced whole.
    if (current !== undefined && !resumable) {
      const parsed = yield* replaceAll(lines, stamp)

      return {
        lines: lines.length,
        imported: parsed.lines.length,
        replaced: current !== undefined,
        damaged: parsed.damaged,
        reason: null,
        version: stamp,
      } satisfies MirrorReport
    }
    const resumeAt = current?.lines ?? 0
    if (resumeAt === lines.length) {
      yield* writeCursor({ lines: resumeAt, hash: hashOf(lines[resumeAt - 1] ?? ''), stamp })

      return { lines: lines.length, imported: 0, replaced: false, damaged: [], reason: null, version: stamp } satisfies MirrorReport
    }
    const parsed = LandingQueueFiles.parseLedgerReport(lines.slice(resumeAt).join('\n') + '\n', { firstOrdinal: resumeAt + 1 })
    const byOrdinal = new Map(parsed.lines.map(line => [line.ordinal, line]))
    const appended: Array<Entry> = lines
      .slice(resumeAt)
      .map((raw, index) => ({ ordinal: resumeAt + index + 1, raw, line: byOrdinal.get(resumeAt + index + 1) }))
    const batches: Array<ReadonlyArray<Entry>> = []
    for (let start = 0; start < appended.length; start += importBatch) batches.push(appended.slice(start, start + importBatch))
    // Only the last batch records the file's stat: a pass cut short after an earlier batch must not look up to date to
    // the next one, which would then skip the lines this pass never wrote.
    yield* Effect.forEach(batches, (batch, index) => writeBatch(batch, index === batches.length - 1 ? stamp : '').pipe(Effect.andThen(Effect.yieldNow)), {
      discard: true,
      concurrency: 1,
    })

    return {
      lines: lines.length,
      imported: appended.filter(entry => entry.line !== undefined).length,
      replaced: false,
      damaged: parsed.damaged,
      reason: null,
      version: stamp,
    } satisfies MirrorReport
  })

  const importNow = importing.withPermits(1)(importPass())

  /** Whether the ledger's last byte (at `size`) ends a line: a cut-short append (disk full) leaves half a line. */
  const endsLine = (size: bigint) =>
    size === 0n
      ? Effect.succeed(true)
      : Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fs.open(input.ledger, { flag: 'r' })
            yield* file.seek(size - 1n, 'start')
            const last = new Uint8Array(1)
            const read = yield* file.read(last)

            return read === 1 && last[0] === 10
          }),
        ).pipe(Effect.mapError(storageFailure(`read the end of ${input.ledger}`)))

  /**
   * R3b's writer. The table is the source of truth and `ledger.tsv` its export, written in the same transaction:
   *
   * - It catches up first, so a line another writer appended (`landq.sh` until the cutover's canary) takes its ordinal
   *   before this one, and the two never claim the same line number.
   * - The export line is appended before the commit: a failed append rolls the row back, and a commit that fails after
   *   the append leaves a file one line longer than the cursor, which the next catch-up imports like any other append.
   * - The shell writer takes no lock for `append`, so a line can land between the catch-up and this append. The file's
   *   size after the append must be the catch-up's size plus this line's bytes; any other size rolls the row and cursor
   *   back (the export line stays in the file) and a second catch-up reads every line in file order, this one included.
   * - A ledger whose last line was cut short (no newline) gets one first, so this line never glues onto it: the half line
   *   becomes a damaged line the import reports, and this line keeps its own.
   */
  const writePass = Effect.fn('fleet ledger write')(function* (event: LedgerWrite) {
    const text = StoreModel.ledgerLine({ seq: event.seq, at: event.at, branch: event.branch, state: event.state, detail: event.detail })
    const attempt = sql
      .withTransaction(
        Effect.gen(function* () {
          yield* importPass()
          const current = yield* cursor()
          const ordinal = (current?.lines ?? 0) + 1
          // The row is the line read back by the one parser, so the table and the export never disagree on a byte.
          const line = LandingQueueFiles.parseLedgerReport(text, { firstOrdinal: ordinal }).lines[0]
          if (line === undefined)
            return yield* new LandingQueueUnavailable({
              message: `the ledger event ${String(event.seq)} ${event.branch} ${event.state} is not a line the ledger can read back`,
              hint: 'Name a non-empty branch and one of the ledger’s states.',
            })
          const clean = yield* endsLine(seenSize)
          yield* insertLine(line).pipe(Effect.mapError(storageFailure('write its row')))
          yield* fs.writeFileString(input.ledger, clean ? text : `\n${text}`, { flag: 'a' }).pipe(Effect.mapError(storageFailure(`append to ${input.ledger}`)))
          const info = yield* fs.stat(input.ledger).pipe(Effect.mapError(storageFailure(`read ${input.ledger} back`)))
          if (!clean || BigInt(info.size) !== seenSize + BigInt(new TextEncoder().encode(text).length)) return yield* new LedgerMoved()
          yield* writeCursor({ lines: ordinal, hash: hashOf(text.slice(0, -1)), stamp: stampOf(info) })

          return { ordinal, seq: line.n, time: line.at, bookmark: line.bookmark, state: line.state, detail: line.detail } satisfies MirrorRow
        }),
      )
      .pipe(Effect.catchTag('SqlError', error => Effect.fail(storageFailure('commit its row')(error))))

    return yield* attempt.pipe(
      Effect.catchTag('LedgerMoved', () =>
        Effect.gen(function* () {
          const before = (yield* cursor())?.lines ?? 0
          yield* importPass()
          // The same line as the file holds it: the one parser's reading, compared field by field.
          const own = LandingQueueFiles.parseLedgerReport(text).lines[0]
          const found = (yield* rows()).findLast(
            row =>
              own !== undefined &&
              row.ordinal > before &&
              row.seq === own.n &&
              row.time === own.at &&
              row.bookmark === own.bookmark &&
              row.state === own.state &&
              row.detail === own.detail,
          )
          if (found === undefined)
            return yield* new LandingQueueUnavailable({
              message: `the ledger ${input.ledger} moved under the write of ${String(event.seq)} ${event.branch} ${event.state}, and its line was not found after`,
              hint: 'Read the ledger with landq.sh status; the next landing write imports whatever the file holds.',
            })

          return found
        }),
      ),
    )
  })

  const write = (event: LedgerWrite) => importing.withPermits(1)(writePass(event))

  // The events of the last version read: every landing trigger polls landing.history, and an unchanged ledger must cost
  // one stat, not a read and decode of every row.
  let cached: { readonly version: string; readonly events: ReadonlyArray<FleetEvent> } | undefined

  const events = Effect.gen(function* () {
    const report = yield* importNow
    if (cached !== undefined && report.version !== '' && cached.version === report.version)
      return { events: cached.events, version: report.version, report } satisfies MirrorEvents
    const found = yield* rows()
    const readable = found.flatMap((row): ReadonlyArray<FleetEvent> =>
      isStatus(row.state) ? [{ n: row.seq, at: row.time, bookmark: row.bookmark, state: row.state, detail: row.detail.trim() }] : [],
    )
    cached = { version: report.version, events: readable }

    return { events: readable, version: report.version, report } satisfies MirrorEvents
  })

  /**
   * R3b's cutover check: the file and the rows, row for row, in file order. The first ordinal they differ on comes back
   * with both sides, so a mismatch names itself instead of hiding behind a count.
   */
  const compareRead = Effect.fn('fleet ledger mirror compare')(function* () {
    const text = yield* fs.readFileString(input.ledger).pipe(Effect.option)
    if (Option.isNone(text))
      return { agree: false, ordinal: null, file: null, table: null, reason: `the ledger ${input.ledger} could not be read` } satisfies LedgerComparison

    return yield* compareText(text.value)
  })

  const compareText = Effect.fn('fleet ledger mirror compare text')(function* (text: string) {
    const found = yield* rows()
    const lines = completeLines(text)
    const parsed = LandingQueueFiles.parseLedgerReport(lines.length === 0 ? '' : `${lines.join('\n')}\n`)
    const file: ReadonlyArray<MirrorRow> = parsed.lines.map(line => ({
      ordinal: line.ordinal,
      seq: line.n,
      time: line.at,
      bookmark: line.bookmark,
      state: line.state,
      detail: line.detail,
    }))
    const shared = Math.min(file.length, found.length)
    for (let index = 0; index < shared; index += 1) {
      const left = file[index]
      const right = found[index]
      if (left === undefined || right === undefined) break
      if (!sameRow(left, right)) return { agree: false, ordinal: left.ordinal, file: left, table: right, reason: null } satisfies LedgerComparison
    }
    if (file.length === found.length) return { agree: true, ordinal: null, file: null, table: null, reason: null } satisfies LedgerComparison
    if (file.length > found.length)
      return { agree: false, ordinal: file[shared]?.ordinal ?? null, file: file[shared] ?? null, table: null, reason: null } satisfies LedgerComparison

    return { agree: false, ordinal: found[shared]?.ordinal ?? null, file: null, table: found[shared] ?? null, reason: null } satisfies LedgerComparison
  })

  /**
   * The table ahead of the export (the file restored from a backup, or cut short): the rows past the file's last line are
   * appended in ordinal order and the cursor moves to them, so the import that follows resumes instead of replacing the
   * table with the shorter file. It appends only when the shared lines agree, the missing rows follow the file's last
   * line with no gap, and the file ends on a newline; anything else changes nothing and the comparison names it.
   */
  const reconcilePass = Effect.fn('fleet ledger mirror reconcile')(function* () {
    const text = yield* fs
      .readFileString(input.ledger)
      .pipe(
        Effect.catchTag('PlatformError', error =>
          error.reason._tag === 'NotFound' ? Effect.succeed('') : Effect.fail(storageFailure(`read ${input.ledger}`)(error)),
        ),
      )
    const before = yield* compareText(text)
    const lines = completeLines(text).length
    const missing = (yield* rows()).filter(row => row.ordinal > lines)
    const contiguous = missing.every((row, index) => row.ordinal === lines + index + 1)
    const clean = text === '' || text.endsWith('\n')
    if (before.agree || before.file !== null || missing.length === 0 || !contiguous || !clean)
      return { appended: 0, comparison: before } satisfies LedgerReconcile
    const appended = missing.map(row => StoreModel.ledgerLine({ seq: row.seq, at: row.time, branch: row.bookmark, state: row.state, detail: row.detail }))
    yield* fs.writeFileString(input.ledger, appended.join(''), { flag: 'a' }).pipe(Effect.mapError(storageFailure(`append to ${input.ledger}`)))
    const info = yield* fs.stat(input.ledger).pipe(Effect.mapError(storageFailure(`read ${input.ledger} back`)))
    const last = missing.at(-1)
    if (last !== undefined) yield* writeCursor({ lines: last.ordinal, hash: hashOf((appended.at(-1) ?? '').slice(0, -1)), stamp: stampOf(info) })
    const after = yield* fs.readFileString(input.ledger).pipe(Effect.mapError(storageFailure(`read ${input.ledger} back`)))

    return { appended: appended.length, comparison: yield* compareText(after) } satisfies LedgerReconcile
  })

  const reconcile = importing.withPermits(1)(reconcilePass())

  return { importNow, write, events, rows: rows(), compare: compareRead(), reconcile } satisfies LedgerMirror
})
