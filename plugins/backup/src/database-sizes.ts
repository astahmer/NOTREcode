import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { BackupFailed, type DatabaseSizes } from './backup-contracts.ts'
import { aloneName } from './copy-verify.ts'

/**
 * How large each table and index is, measured once per gate backup on the copy that backup just made.
 *
 * SQLite answers this through `dbstat`, which reads every page of the file and holds its connection meanwhile: on the
 * server's own connection that would stop the server. The backup's child (`backup-main.ts`) has a copy nobody else uses
 * and reads all of it anyway. The copy is not compacted: a size counts the used part of each page, and the free pages are
 * asked of the live file.
 */

const Entry = Schema.Struct({
  name: Schema.String,
  /** The table it belongs to: its own name, or the indexed table's. */
  table: Schema.String,
  /** `null` for an index. */
  rows: Schema.NullOr(Schema.Int),
  bytes: Schema.Int,
})
const Measurement = Schema.Struct({ at: Schema.Int, fileBytes: Schema.Int, freeBytes: Schema.Int, entries: Schema.Array(Entry) })
type Measurement = typeof Measurement.Type

const decodeEntries = Schema.decodeUnknownEffect(Schema.Array(Entry))
const decodeFile = Schema.decodeUnknownEffect(Schema.NonEmptyArray(Schema.Struct({ fileBytes: Schema.Int, freeBytes: Schema.Int })))
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Measurement))

/** About a year of daily backups, some 7 MB with 200 tables and indexes. */
const kept = 400

const day = 86_400_000

/** Growth is read over at most this long, so a table that stopped growing last season does not look busy. */
const growthWindow = 30 * day

/** Two measurements closer than this say more about one busy hour than about a day. */
const growthMinimum = day / 2

const fileOf = Effect.fnUntraced(function* (home: string) {
  const path = yield* Path.Path

  return path.join(home, 'backups', 'database-sizes.jsonl')
})

const measurementsIn = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(file))) return []

  return (yield* fs.readFileString(file)).split('\n').flatMap(line => Option.toArray(decodeLine(line)))
})

/** Every table and index of an SQLite file nobody writes to. A table's rows are the cells of its leaves; without a rowid, of all its pages. */
const entriesOf = Effect.fnUntraced(function* (database: string) {
  return yield* Effect.flatMap(SqlClient.SqlClient, sql =>
    Effect.flatMap(
      sql`SELECT d.name AS name, coalesce(s.tbl_name, d.name) AS "table", sum(d.pgsize - d.unused) AS bytes,
            CASE WHEN s.type = 'index' THEN NULL ELSE sum(CASE WHEN l.wr = 1 OR d.pagetype = 'leaf' THEN d.ncell ELSE 0 END) END AS rows
          FROM dbstat d
          LEFT JOIN sqlite_schema s ON s.name = d.name
          LEFT JOIN pragma_table_list l ON l.schema = 'main' AND l.name = d.name
          GROUP BY d.name ORDER BY d.name`,
      decodeEntries,
    ),
  ).pipe(Effect.provide(SqlitePlatform.plain({ filename: aloneName(database), readonly: true })))
})

/**
 * Measures `snapshot` and adds the result to the installation's measurements. The live file's own size and free pages
 * come from the connection in the context.
 */
const record = Effect.fn('database sizes measure')(function* (input: { readonly home: string; readonly snapshot: string }) {
  const fs = yield* FileSystem.FileSystem
  const sql = yield* SqlClient.SqlClient
  const file = yield* fileOf(input.home)
  const [live] = yield* Effect.flatMap(
    sql`SELECT page_count * page_size AS "fileBytes", freelist_count * page_size AS "freeBytes"
        FROM pragma_page_count, pragma_page_size, pragma_freelist_count`,
    decodeFile,
  )
  const entries = yield* entriesOf(input.snapshot)
  const measured: Measurement = { at: yield* Clock.currentTimeMillis, ...live, entries }
  const all = [...(yield* measurementsIn(file)), measured].slice(-kept)
  // Written beside and renamed: a child killed here leaves the earlier measurements whole.
  const next = `${file}.next`
  yield* fs.writeFileString(next, all.map(each => `${JSON.stringify(each)}\n`).join(''))
  yield* fs.rename(next, file)
  yield* Effect.annotateCurrentSpan({ entries: entries.length, fileBytes: live.fileBytes })
})

/** A table's bytes with those of its indexes, in one measurement. */
const totalsOf = (measurement: Measurement) => {
  const totals = new Map<string, number>()
  for (const entry of measurement.entries) totals.set(entry.table, (totals.get(entry.table) ?? 0) + entry.bytes)

  return totals
}

/** The newest measurement, with the growth since the oldest one that is recent enough to mean something. */
const summary = (measurements: ReadonlyArray<Measurement>): DatabaseSizes => {
  const latest = measurements.at(-1)
  if (latest === undefined)
    return {
      measuredAt: null,
      since: null,
      fileBytes: null,
      freeBytes: null,
      tables: [],
      next: 'Not measured yet: the next automatic backup does it. `notre backup recent --max-age-hours 1` takes one now, unless the newest is under an hour old.',
    }
  const earlier = measurements.find(each => latest.at - each.at <= growthWindow && latest.at - each.at >= growthMinimum)
  const before = earlier === undefined ? undefined : totalsOf(earlier)
  const totals = totalsOf(latest)
  const tables = latest.entries
    .flatMap(entry => {
      if (entry.rows === null) return []
      const total = totals.get(entry.table) ?? entry.bytes

      return {
        name: entry.name,
        rows: entry.rows,
        bytes: entry.bytes,
        indexBytes: total - entry.bytes,
        // A table the earlier measurement does not know took nothing then.
        bytesPerDay:
          before === undefined || earlier === undefined ? null : Math.round(((total - (before.get(entry.table) ?? 0)) / (latest.at - earlier.at)) * day),
        indexes: latest.entries
          .filter(index => index.rows === null && index.table === entry.name)
          .map(index => ({ name: index.name, bytes: index.bytes }))
          .toSorted((a, b) => b.bytes - a.bytes),
      }
    })
    .toSorted((a, b) => b.bytes + b.indexBytes - (a.bytes + a.indexBytes))

  return {
    measuredAt: latest.at,
    since: earlier?.at ?? null,
    fileBytes: latest.fileBytes,
    freeBytes: latest.freeBytes,
    tables,
    ...(earlier === undefined ? { next: 'Growth per day shows once a second backup, at least half a day later, was measured.' } : {}),
  }
}

/** What `notre backup sizes` answers: only this small file is read, never the database. */
const report = Effect.fn('database sizes report')(function* (home: string) {
  const file = yield* fileOf(home)

  return summary(
    yield* measurementsIn(file).pipe(
      Effect.mapError(
        error => new BackupFailed({ message: `could not read ${file}: ${error.message}`, hint: 'Check the permissions of the backups folder, then retry.' }),
      ),
    ),
  )
})

export class DatabaseSizeLog {
  static readonly record = record
  static readonly report = report
  static readonly summary = summary
}
