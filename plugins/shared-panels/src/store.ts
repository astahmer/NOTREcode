import { type SharedPanelEntry, SharedPanelFailure, SharedPanelRefused, type sharedPanelsSet } from '@notrecode/runtime-contracts/shared-panel-feed'
import type { PanelLimits } from '@notrecode/runtime-contracts/shared-panels'
import type { Migration } from '@notrecode/storage'
import { Array, Effect, Equal, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

/**
 * Panel values in SQLite: one row per key, with a revision counted per panel. A removed key keeps its row without a
 * value, so a client that was away learns of the removal. `shared_panel_write` holds the last call of each client, which
 * is how a call whose answer was lost is known when it comes again.
 *
 * `scope` is always `thread` and `owner` the thread's id: a panel of something larger than a thread fits later without a
 * new table.
 */
export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-shared-panels',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE shared_panel_value (
            scope TEXT NOT NULL,
            owner TEXT NOT NULL,
            kind TEXT NOT NULL,
            panel TEXT NOT NULL,
            key TEXT NOT NULL,
            value TEXT,
            revision INTEGER NOT NULL,
            client TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (scope, owner, kind, panel, key)
          )`,
          sql`CREATE INDEX shared_panel_value_by_revision ON shared_panel_value (scope, owner, kind, panel, revision)`,
          sql`CREATE TABLE shared_panel_write (
            scope TEXT NOT NULL,
            owner TEXT NOT NULL,
            kind TEXT NOT NULL,
            panel TEXT NOT NULL,
            writer TEXT NOT NULL,
            client TEXT NOT NULL,
            count INTEGER NOT NULL,
            gave_way TEXT NOT NULL,
            at INTEGER NOT NULL,
            PRIMARY KEY (scope, owner, kind, panel, writer, client)
          )`,
          sql`CREATE TABLE shared_panel_purging (thread TEXT NOT NULL PRIMARY KEY)`,
        ]),
      ),
    ),
  },
]

/** How long the last call of a client is known: a call sent again after this counts as a new one. */
const writesKept = 30 * 86_400_000

const JsonText = Schema.fromJsonString(Schema.Json)
const encodeValue = Schema.encodeEffect(JsonText)
const decodeValue = Schema.decodeUnknownEffect(JsonText)
const Keys = Schema.fromJsonString(Schema.Array(Schema.String))
const encodeKeys = Schema.encodeEffect(Keys)
const utf8 = new TextEncoder()
const utf8Bytes = (text: string) => utf8.encode(text).length
const numbers = new Intl.NumberFormat('en-US')

// The value stays text here: decoded in the row, SQL's NULL (a removed key) and JSON's `null` (a value) would be one.
const EntryRow = Schema.Struct({ key: Schema.String, value: Schema.NullOr(Schema.String), revision: Schema.Int })
const StoredRow = Schema.Struct({ ...EntryRow.fields, client: Schema.String })
const ListedRow = Schema.Struct({ ...EntryRow.fields, kind: Schema.String, panel: Schema.String, updated_at: Schema.Int })

const decodeEntries = Schema.decodeUnknownEffect(Schema.Array(EntryRow))
const decodeStored = Schema.decodeUnknownEffect(Schema.Array(StoredRow))
const decodeListed = Schema.decodeUnknownEffect(Schema.Array(ListedRow))
const decodeWrites = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ count: Schema.Int, gave_way: Keys })))
const decodeTotals = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ keys: Schema.Int, bytes: Schema.Int, newest: Schema.Int })))
const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread: Schema.String })))

const failureOf = (cause: { readonly _tag: string; readonly message: string }) =>
  cause._tag === 'SchemaError'
    ? new SharedPanelFailure({
        message: 'a stored value of a shared panel is in a form this version does not read',
        hint: 'Update NOTREcode to the version that wrote it, then try again; the stored values are unchanged.',
      })
    : new SharedPanelFailure({
        message: `the shared panels could not be read or written: ${cause.message}`,
        hint: 'Check that the SQLite database file is writable and not locked by another process, then try again; the stored values are unchanged.',
      })

const toEntry = (row: typeof EntryRow.Type) =>
  Effect.map(row.value === null ? Effect.succeed({}) : Effect.map(decodeValue(row.value), value => ({ value })), (value): SharedPanelEntry => ({
    key: row.key,
    ...value,
    revision: row.revision,
  }))

interface PanelAt {
  readonly thread: string
  readonly kind: string
  readonly panel: string
}

type Change = (typeof sharedPanelsSet.input.Type)['changes'][number]

interface WriteInput extends PanelAt {
  /** Who writes, from the invocation. */
  readonly writer: string
  readonly client: string
  readonly count: number
  readonly changes: ReadonlyArray<Change>
  readonly limits: PanelLimits
  readonly at: number
}

const isSame = (entry: SharedPanelEntry, change: Change) =>
  change.value === undefined ? entry.value === undefined : entry.value !== undefined && Equal.equals(entry.value, change.value)

export const makeSharedPanelStore = (sql: SqlClient.SqlClient) => {
  const within = (at: PanelAt) => sql`scope = 'thread' AND owner = ${at.thread} AND kind = ${at.kind} AND panel = ${at.panel}`

  /** Every key whose newest change came after a revision, removed ones too, oldest change first. */
  const entries = Effect.fn('shared-panels entries')(function* (input: PanelAt & { readonly after: number }) {
    const rows = yield* Effect.flatMap(
      sql`SELECT key, value, revision FROM shared_panel_value WHERE ${within(input)} AND revision > ${input.after} ORDER BY revision`,
      decodeEntries,
    )
    return yield* Effect.forEach(rows, toEntry)
  }, Effect.mapError(failureOf))

  /** The panels of a thread that hold a value, with their values. */
  const panels = Effect.fn('shared-panels list')(function* (input: {
    readonly thread: string
    readonly kind?: string | undefined
    readonly panel?: string | undefined
  }) {
    const rows = yield* Effect.flatMap(
      sql`SELECT kind, panel, key, value, revision, updated_at FROM shared_panel_value WHERE ${sql.and([
        sql`scope = 'thread' AND owner = ${input.thread}`,
        ...(input.kind === undefined ? [] : [sql`kind = ${input.kind}`]),
        ...(input.panel === undefined ? [] : [sql`panel = ${input.panel}`]),
      ])} ORDER BY kind, panel, key`,
      decodeListed,
    )
    const found: Array<{ kind: string; panel: string; updatedAt: number; values: Array<readonly [string, Schema.Json]> }> = []
    const values = yield* Effect.forEach(rows, row => (row.value === null ? Effect.undefined : decodeValue(row.value)))

    for (const [index, row] of rows.entries()) {
      let last = found.at(-1)
      if (last === undefined || last.kind !== row.kind || last.panel !== row.panel) {
        last = { kind: row.kind, panel: row.panel, updatedAt: 0, values: [] }
        found.push(last)
      }
      last.updatedAt = Math.max(last.updatedAt, row.updated_at)
      const value = values[index]
      if (value !== undefined) last.values.push([row.key, value])
    }
    return found.filter(each => each.values.length > 0).map(each => ({ ...each, values: Object.fromEntries(each.values) }))
  }, Effect.mapError(failureOf))

  /** Refuses the whole call when the panel would pass a limit; what makes a panel smaller always passes. */
  const checkLimits = Effect.fnUntraced(function* (input: {
    readonly limits: PanelLimits
    readonly before: { readonly keys: number; readonly bytes: number }
    readonly replaced: ReadonlyArray<typeof EntryRow.Type>
    readonly texts: ReadonlyArray<{ readonly key: string; readonly text: string | null }>
  }) {
    const { limits, before } = input
    let { keys, bytes } = before
    for (const row of input.replaced) {
      if (row.value === null) continue
      keys -= 1
      bytes -= utf8Bytes(row.key) + utf8Bytes(row.value)
    }
    for (const { key, text } of input.texts) {
      if (text === null) continue
      const size = utf8Bytes(text)
      if (size > limits.valueBytes) {
        return yield* new SharedPanelRefused({
          reason: 'too-large',
          message: `The value of "${key}" is larger than ${numbers.format(limits.valueBytes)} bytes of JSON text, so nothing of this call was saved.`,
          hint: 'Shorten it, or split it over several keys, one per item.',
        })
      }
      keys += 1
      bytes += utf8Bytes(key) + size
    }
    if (keys > limits.keys && keys > before.keys) {
      return yield* new SharedPanelRefused({
        reason: 'too-many',
        message: `This panel keeps at most ${numbers.format(limits.keys)} keys, so nothing of this call was saved.`,
        hint: 'Remove keys the panel no longer needs, then try again.',
      })
    }
    if (bytes > limits.totalBytes && bytes > before.bytes) {
      return yield* new SharedPanelRefused({
        reason: 'too-large',
        message: `The keys and values of this panel must stay within ${numbers.format(limits.totalBytes)} bytes, so nothing of this call was saved.`,
        hint: 'Remove or shorten values the panel no longer needs, then try again.',
      })
    }
  })

  /** One call, all of it or nothing. `newest` is the revision of its last change, absent when it changed nothing. */
  const write = Effect.fn('shared-panels write')(
    function* (input: WriteInput) {
      const here = within(input)
      // The writer is part of the client: two people who send the same client name are still two.
      const client = yield* encodeKeys([input.writer, input.client])
      const keys = yield* encodeKeys(input.changes.map(change => change.key))
      const rows = yield* Effect.flatMap(
        sql`SELECT key, value, revision, client FROM shared_panel_value WHERE ${here} AND key IN (SELECT value FROM json_each(${keys}))`,
        decodeStored,
      )
      const stored = new Map(yield* Effect.forEach(rows, row => Effect.map(toEntry(row), entry => [row.key, { row, entry }] as const)))
      const entryOf = (key: string): SharedPanelEntry => stored.get(key)?.entry ?? { key, revision: 0 }

      // The answer of this call was lost and it came again. It counted then, so it must not undo what others set since.
      const last = (yield* Effect.flatMap(
        sql`SELECT count, gave_way FROM shared_panel_write WHERE ${here} AND writer = ${input.writer} AND client = ${input.client}`,
        decodeWrites,
      ))[0]
      if (last !== undefined && input.count < last.count) {
        // Only the last call of a client is known, so nobody can say whether this one was ever stored.
        return yield* new SharedPanelRefused({
          reason: 'late',
          message: 'A later call of the same client was stored before this one, so nothing of this call was saved.',
          hint: 'Send one call at a time to a panel, and send a lost one again unchanged before the next. Make the change again with a higher `count`.',
        })
      }
      if (last !== undefined && input.count === last.count) {
        return { changes: input.changes.map(({ key }) => ({ saved: !last.gave_way.includes(key), entry: entryOf(key) })), newest: undefined }
      }

      const gaveWay: Array<string> = []
      const fresh: Array<Change> = []
      for (const change of input.changes) {
        const current = stored.get(change.key)
        if (isSame(entryOf(change.key), change)) continue
        // Made while the connection was gone, and another client changed the key since: the newer change stays.
        if (change.held !== undefined && current !== undefined && current.row.revision > change.held && current.row.client !== client) {
          gaveWay.push(change.key)
        } else fresh.push(change)
      }

      let newest: number | undefined
      if (fresh.length > 0) {
        const before = (yield* Effect.flatMap(
          sql`SELECT COUNT(value) AS keys, COALESCE(MAX(revision), 0) AS newest,
              COALESCE(SUM(CASE WHEN value IS NULL THEN 0 ELSE LENGTH(CAST(key AS BLOB)) + LENGTH(CAST(value AS BLOB)) END), 0) AS bytes
            FROM shared_panel_value WHERE ${here}`,
          decodeTotals,
        ))[0] ?? { keys: 0, bytes: 0, newest: 0 }
        const texts = yield* Effect.forEach(fresh, ({ key, value }) =>
          Effect.map(value === undefined ? Effect.succeed(null) : encodeValue(value), (text: string | null) => ({ key, text })),
        )
        const replaced = fresh.flatMap(({ key }) => stored.get(key)?.row ?? [])
        yield* checkLimits({ limits: input.limits, before, replaced, texts })

        let revision = before.newest
        // One row a statement: some SQLite hosts take only a hundred parameters in one.
        for (const [index, { key, text }] of texts.entries()) {
          revision += 1
          yield* sql`INSERT INTO shared_panel_value (scope, owner, kind, panel, key, value, revision, client, updated_at)
            VALUES ('thread', ${input.thread}, ${input.kind}, ${input.panel}, ${key}, ${text}, ${revision}, ${client}, ${input.at})
            ON CONFLICT (scope, owner, kind, panel, key) DO UPDATE SET
              value = excluded.value, revision = excluded.revision, client = excluded.client, updated_at = excluded.updated_at`
          const value = fresh[index]?.value
          stored.set(key, {
            row: { key, value: text, revision, client },
            entry: { key, ...(value === undefined ? {} : { value }), revision },
          })
        }
        newest = revision

        // Rows of removed keys only tell clients that were away; past the limit on keys the oldest go. The newest always
        // stays, so a revision is never given twice.
        if (texts.some(({ text }) => text === null)) {
          yield* sql`DELETE FROM shared_panel_value WHERE ${here} AND value IS NULL AND revision <= (
            SELECT revision FROM shared_panel_value WHERE ${here} AND value IS NULL ORDER BY revision DESC LIMIT 1 OFFSET ${input.limits.keys})`
        }
      }

      // Also a call that changed nothing: sent again after somebody else's change, it would change something.
      yield* sql`INSERT INTO shared_panel_write (scope, owner, kind, panel, writer, client, count, gave_way, at)
        VALUES ('thread', ${input.thread}, ${input.kind}, ${input.panel}, ${input.writer}, ${input.client}, ${input.count},
          ${yield* encodeKeys(gaveWay)}, ${input.at})
        ON CONFLICT (scope, owner, kind, panel, writer, client) DO UPDATE SET
          count = excluded.count, gave_way = excluded.gave_way, at = excluded.at`
      yield* sql`DELETE FROM shared_panel_write WHERE ${here} AND at < ${input.at - writesKept}`

      return { changes: input.changes.map(({ key }) => ({ saved: !gaveWay.includes(key), entry: entryOf(key) })), newest }
    },
    // The transaction starts as a writer (`BEGIN IMMEDIATE`), before its first read. So a second process on the file waits
    // for this one and then reads what it wrote: no write is lost, no revision is given twice, and none fails as busy.
    sql.withTransaction,
    Effect.mapError(error => (error._tag === 'SharedPanelRefused' ? error : failureOf(error))),
  )

  /** Notes the threads a deletion is about to start on, so a deletion that stops half way is not forgotten. */
  const purging = Effect.fn('shared-panels purging')(function* (threads: ReadonlyArray<string>) {
    if (!Array.isReadonlyArrayNonEmpty(threads)) return
    yield* sql`INSERT INTO shared_panel_purging ${sql.insert(Array.map(threads, thread => ({ thread })))} ON CONFLICT (thread) DO NOTHING`
  }, Effect.mapError(failureOf))

  /** Forgets that a thread's deletion was asked for: its values are gone, or the thread stayed. */
  const settled = Effect.fn('shared-panels settled')(function* (threads: ReadonlyArray<string>) {
    if (!Array.isReadonlyArrayNonEmpty(threads)) return
    yield* sql`DELETE FROM shared_panel_purging WHERE ${sql.in('thread', threads)}`
  }, Effect.mapError(failureOf))

  /** The threads whose deletion never said how it ended. */
  // whole-table-read: it holds only the threads whose purge has not finished, and each of them is asked for
  const unsettled = sql`SELECT thread FROM shared_panel_purging ORDER BY thread`.pipe(
    Effect.flatMap(decodeThreads),
    Effect.map(rows => rows.map(row => row.thread)),
    Effect.mapError(failureOf),
    Effect.withSpan('shared-panels unsettled'),
  )

  /** Removes everything kept for a thread deleted for good, and its note. */
  const remove = Effect.fn('shared-panels remove')(
    function* (thread: string) {
      yield* sql`DELETE FROM shared_panel_value WHERE scope = 'thread' AND owner = ${thread}`
      yield* sql`DELETE FROM shared_panel_write WHERE scope = 'thread' AND owner = ${thread}`
      yield* sql`DELETE FROM shared_panel_purging WHERE thread = ${thread}`
    },
    sql.withTransaction,
    Effect.mapError(failureOf),
  )

  return { entries, panels, write, purging, settled, unsettled, remove }
}

export type SharedPanelStore = ReturnType<typeof makeSharedPanelStore>
