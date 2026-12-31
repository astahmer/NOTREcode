import {
  type PanelOwner,
  type SharedPanelEntry,
  SharedPanelFailure,
  SharedPanelRefused,
  type sharedPanelsSet,
} from '@notrecode/runtime-contracts/shared-panel-feed'
import type { PanelCondition, PanelLimits } from '@notrecode/runtime-contracts/shared-panels'
import type { Migration } from '@notrecode/storage'
import { Array, Effect, Equal, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

/**
 * Panel values in SQLite: one row per key, with a revision counted per panel. A removed key keeps its row without a
 * value, so a client that was away learns of the removal. `shared_panel_write` holds the last call of each client, which
 * is how a call whose answer was lost is known when it comes again. `shared_panel_change` is the log of every accepted
 * change, one row per key with the inverse that gives the key back as it was, so resume, history and undo read one log.
 *
 * `scope` is whose panel it is: `thread` or `project` with its id in `owner`, or `installation` with an empty `owner`.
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
  {
    // Who stands behind `person/<id>/`, so a reader learns whose values they are.
    id: '002-shared-panel-person',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE shared_panel_person (
          scope TEXT NOT NULL,
          owner TEXT NOT NULL,
          person TEXT NOT NULL,
          participant TEXT NOT NULL,
          installation TEXT,
          PRIMARY KEY (scope, owner, person)
        )`,
      ),
    ),
  },
  {
    // A change no person pressed for, which the page open in their browser made on its own: an agent is told so.
    id: '003-shared-panel-unpressed',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`ALTER TABLE shared_panel_value ADD COLUMN unpressed INTEGER NOT NULL DEFAULT 0`),
    ),
  },
  {
    // Every change a write or a seed accepted. The revision is the panel's own, so it is the log's sequence; a removal has no value.
    id: '004-shared-panel-change',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE shared_panel_change (
          scope TEXT NOT NULL,
          owner TEXT NOT NULL,
          kind TEXT NOT NULL,
          panel TEXT NOT NULL,
          revision INTEGER NOT NULL,
          key TEXT NOT NULL,
          value TEXT,
          before TEXT,
          before_revision INTEGER NOT NULL,
          client TEXT NOT NULL,
          count INTEGER,
          unpressed INTEGER NOT NULL DEFAULT 0,
          at INTEGER NOT NULL,
          PRIMARY KEY (scope, owner, kind, panel, revision)
        )`,
      ),
    ),
  },
  {
    id: '005-shared-panel-text',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(Effect.all([sql`ALTER TABLE shared_panel_value ADD COLUMN state TEXT`, sql`ALTER TABLE shared_panel_change ADD COLUMN text_update TEXT`])),
    ),
  },
  {
    id: '006-shared-panel-restored',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE shared_panel_change ADD COLUMN restored INTEGER`)),
  },
  {
    id: '007-shared-panel-run',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE shared_panel_change ADD COLUMN run_id TEXT`)),
  },
  {
    id: '008-shared-panel-cut',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE shared_panel_cut (
 scope TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL, panel TEXT NOT NULL,
 run_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(scope,owner,kind,panel,run_id))`),
    ),
  },
]

/** How long the last call of a client is known: a call sent again after this counts as a new one. */
const writesKept = 30 * 86_400_000

const JsonText = Schema.fromJsonString(Schema.Json)
const encodeValue = Schema.encodeEffect(JsonText)
const decodeValue = Schema.decodeUnknownEffect(JsonText)
const Keys = Schema.fromJsonString(Schema.Array(Schema.String))
const decodeHistory = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ seq: Schema.Int, writer: Schema.String, runId: Schema.NullOr(Schema.String), at: Schema.Int, keys: Keys })),
)
const encodeKeys = Schema.encodeEffect(Keys)
const utf8 = new TextEncoder()
const utf8Bytes = (text: string) => utf8.encode(text).length
const numbers = new Intl.NumberFormat('en-US')

// The value stays text here: decoded in the row, SQL's NULL (a removed key) and JSON's `null` (a value) would be one.
const decodeOrigins = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ restored: Schema.NullOr(Schema.Int) })))
const decodeClient = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])))
const decodeRevisions = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ revision: Schema.Int })))
const decodeWriter = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.NullOr(Schema.String)])))
const EntryRow = Schema.Struct({
  state: Schema.optionalKey(Schema.NullOr(Schema.String)),
  key: Schema.String,
  value: Schema.NullOr(Schema.String),
  revision: Schema.Int,
})
const StoredRow = Schema.Struct({ ...EntryRow.fields, client: Schema.String })
const ListedRow = Schema.Struct({ ...EntryRow.fields, kind: Schema.String, panel: Schema.String, updated_at: Schema.Int })

const ChangeRow = Schema.Struct({
  run_id: Schema.NullOr(Schema.String),
  has_text: Schema.Int,
  revision: Schema.Int,
  key: Schema.String,
  value: Schema.NullOr(Schema.String),
  before: Schema.NullOr(Schema.String),
  before_revision: Schema.Int,
  writer: Schema.String,
  count: Schema.NullOr(Schema.Int),
  at: Schema.Int,
})

const HeardRow = Schema.Struct({
  kind: Schema.String,
  panel: Schema.String,
  key: Schema.String,
  revision: Schema.Int,
  writer: Schema.String,
  /** 1 when no person pressed for the change: the page in their browser made it. */
  unpressed: Schema.Int,
  updated_at: Schema.Int,
})
export type HeardRow = typeof HeardRow.Type

const decodeEntries = Schema.decodeUnknownEffect(Schema.Array(EntryRow))
const decodeChanges = Schema.decodeUnknownEffect(Schema.Array(ChangeRow))
const decodeHeard = Schema.decodeUnknownEffect(Schema.Array(HeardRow))
const decodeStored = Schema.decodeUnknownEffect(Schema.Array(StoredRow))
const decodeListed = Schema.decodeUnknownEffect(Schema.Array(ListedRow))
const decodeWrites = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ count: Schema.Int, gave_way: Keys })))
const decodeTotals = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ keys: Schema.Int, bytes: Schema.Int, newest: Schema.Int })))
const decodeNewest = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ newest: Schema.Int })))
const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread: Schema.String })))
const decodePeople = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ person: Schema.String, participant: Schema.String, installation: Schema.NullOr(Schema.String) })),
)

const failureOf = (cause: { readonly _tag: string; readonly message: string }) =>
  cause._tag === 'SchemaError'
    ? new SharedPanelFailure({
        message: 'a stored value of a shared panel is in a form this version does not read',
        hint: 'Update NOTREcode to the version that wrote it, then retry; the stored values are unchanged.',
      })
    : new SharedPanelFailure({
        message: `the shared panels could not be read or written: ${cause.message}`,
        hint: 'Check that the SQLite database file is writable and not locked by another process, then retry; the stored values are unchanged.',
      })

const toEntry = (row: typeof EntryRow.Type) =>
  Effect.map(row.value === null ? Effect.succeed({}) : Effect.map(decodeValue(row.value), value => ({ value })), (value): SharedPanelEntry => ({
    key: row.key,
    ...value,
    ...(row.state ? { state: row.state } : {}),
    revision: row.revision,
  }))

interface PanelAt extends PanelOwner {
  readonly kind: string
  readonly panel: string
}

type Change = (typeof sharedPanelsSet.input.Type)['changes'][number] & { readonly state?: string }

interface WriteInput extends PanelAt {
  readonly runId?: string | undefined
  readonly reach?: { readonly seq: number } | { readonly run: string } | undefined
  readonly restoreHead?: number | undefined
  readonly revert?: boolean
  readonly undo?: { readonly revision: number; readonly key: string; readonly beforeRevision: number }
  /** Who writes, from the invocation. */
  readonly writer: string
  readonly client: string
  readonly count: number
  readonly changes: ReadonlyArray<Change>
  /** When one change gives way, none is saved. */
  readonly together: boolean
  /** The start of the keys a change of which is taken only from the revision it names; null for none. */
  readonly startsFrom: string | null
  /** What must hold before anything of the call is saved, checked in its transaction. */
  readonly conditions: ReadonlyArray<PanelCondition & { readonly inverse?: true }>
  /** The person the call writes for under `person/<id>/`, when it does. */
  readonly person?: { readonly id: string; readonly participant: string; readonly installation: string | null } | undefined
  readonly limits: PanelLimits
  readonly at: number
}

const isSame = (entry: SharedPanelEntry, change: Change) =>
  change.value === undefined ? entry.value === undefined : entry.value !== undefined && Equal.equals(entry.value, change.value)

export const makeSharedPanelStore = (sql: SqlClient.SqlClient) => {
  const within = (at: PanelAt) => sql`scope = ${at.scope} AND owner = ${at.owner} AND kind = ${at.kind} AND panel = ${at.panel}`

  /** Every key whose newest change came after a revision, removed ones too, oldest change first. */
  const entries = Effect.fn('shared-panels entries')(function* (input: PanelAt & { readonly after: number; readonly keys?: ReadonlyArray<string> }) {
    const filter = input.keys === undefined ? sql`1` : sql`key IN (SELECT value FROM json_each(${yield* encodeKeys(input.keys)}))`
    const rows = yield* Effect.flatMap(
      sql`SELECT key, value, revision, state FROM shared_panel_value WHERE ${within(input)} AND ${filter} AND revision > ${input.after} ORDER BY revision`,
      decodeEntries,
    )
    return yield* Effect.forEach(rows, toEntry)
  }, Effect.mapError(failureOf))

  // The empty run id holds the floor. Remember only ids of affected runs so a later
  // revert cannot silently apply just the surviving suffix of a run.
  const reach = (at: PanelAt, target: { readonly seq: number } | { readonly run: string }) =>
    Effect.gen(function* () {
      const [cut] = yield* sql<{
        seq: number
      }>`SELECT MAX(seq) AS seq FROM shared_panel_cut WHERE ${within(at)} AND run_id IN ('',${'run' in target ? target.run : ''}) HAVING COUNT(*) > 0 AND ${'run' in target ? sql`MAX(run_id) <> ''` : sql`MAX(seq) > ${target.seq}`}`
      if (cut)
        return yield* new SharedPanelRefused({
          reason: 'condition',
          message: 'Earlier panel history was removed.',
          hint: `Choose a change from sharedPanels.history at sequence ${cut.seq} or later. Only complete runs can be reverted.`,
        })
    }).pipe(Effect.mapError(error => (error._tag === 'SharedPanelRefused' ? error : failureOf(error))))

  const compact = (input: PanelAt & { readonly seq: number; readonly confirm?: boolean }) =>
    Effect.gen(function* () {
      const here = within(input)
      const [boundary] = yield* sql<{ first: number }>`SELECT MIN(revision) AS first FROM shared_panel_change WHERE ${here}
    GROUP BY client,count,at,run_id HAVING MAX(revision)=${input.seq}`
      if (!boundary)
        return yield* new SharedPanelRefused({
          reason: 'condition',
          message: 'This sequence is unavailable.',
          hint: 'Choose a saved sequence from sharedPanels.history.',
        })
      const older = sql`${here} AND revision < ${boundary.first}`
      // UTF-8 payload bytes, including inverses, independent of SQLite page allocation.
      const [stats] = yield* sql<{ changes: number; bytes: number }>`SELECT COUNT(*) AS changes, COALESCE(SUM(length(CAST(
     key || COALESCE(value,'') || COALESCE(before,'') || COALESCE(text_update,'') AS BLOB))),0) AS bytes FROM shared_panel_change WHERE ${older}`
      const changes = stats?.changes ?? 0
      if (input.confirm && changes > 0) {
        yield* sql`INSERT OR REPLACE INTO shared_panel_cut(scope,owner,kind,panel,run_id,seq)
      SELECT DISTINCT scope,owner,kind,panel,run_id,${input.seq} FROM shared_panel_change WHERE ${older} AND run_id IS NOT NULL`
        yield* sql`INSERT OR REPLACE INTO shared_panel_cut VALUES(${input.scope},${input.owner},${input.kind},${input.panel},'',${input.seq})`
        yield* sql`DELETE FROM shared_panel_change WHERE ${older}`
      }

      return { changes, bytes: stats?.bytes ?? 0 }
    }).pipe(
      sql.withTransaction,
      Effect.mapError(error => (error._tag === 'SharedPanelRefused' ? error : failureOf(error))),
    )

  // Read only metadata. Page by the last revision of a whole write, never by row offset.
  const history = Effect.fn('shared-panels history')(function* (input: PanelAt & { readonly before?: number; readonly limit?: number }) {
    const limit = input.limit ?? 50
    const rows = yield* sql`SELECT MAX(revision) AS seq,
      json_extract(json_extract(client, '$[0]'), '$[0]') AS writer, run_id AS runId, at, json_group_array(key) AS keys
      FROM shared_panel_change WHERE ${within(input)}
      GROUP BY client,count,at,run_id HAVING MAX(revision) < ${input.before ?? Number.MAX_SAFE_INTEGER}
      ORDER BY seq DESC LIMIT ${limit + 1}`
    const changes = yield* decodeHistory(rows.slice(0, limit))

    return { changes, nextBefore: rows.length > limit ? (changes.at(-1)?.seq ?? null) : null }
  }, Effect.mapError(failureOf))

  const includesText = Effect.fn('shared-panels text check')(function* (input: PanelAt & { readonly revision: number }) {
    const rows = yield* sql`SELECT 1 FROM shared_panel_change WHERE ${within(input)} AND text_update IS NOT NULL
      AND (client, count) IN (SELECT client, count FROM shared_panel_change WHERE ${within(input)} AND revision = ${input.revision}) LIMIT 1`

    return rows.length > 0
  }, Effect.mapError(failureOf))

  /**
   * The log of a panel after a revision: every accepted change, one row per key, with the inverse that gives the key back as
   * it was. `value` and `before` are absent when NULL: a removal has no value, a key that had no row has no `before`.
   */
  const changes = Effect.fn('shared-panels changes')(function* (input: PanelAt & { readonly after: number; readonly through?: number }) {
    const rows = yield* Effect.flatMap(
      sql`SELECT run_id, text_update IS NOT NULL AS has_text, revision, key, value, before, before_revision, json_extract(client, '$[0]') AS writer, count, at
        FROM shared_panel_change WHERE ${within(input)} AND revision > ${input.after} AND revision <= ${input.through ?? Number.MAX_SAFE_INTEGER} ORDER BY revision`,
      decodeChanges,
    )
    const text = (json: string | null) => (json === null ? Effect.succeed(undefined) : decodeValue(json))
    return yield* Effect.forEach(rows, row =>
      Effect.map(Effect.all([text(row.value), text(row.before)]), ([value, before]) => ({
        revision: row.revision,
        key: row.key,
        ...(value === undefined ? {} : { value }),
        ...(before === undefined ? {} : { before }),
        beforeRevision: row.before_revision,
        runId: row.run_id,
        hasText: row.has_text === 1,
        writer: row.writer,
        count: row.count,
        at: row.at,
      })),
    )
  }, Effect.mapError(failureOf))

  /** The newest revision of a panel, 0 when it holds nothing. A removed key keeps its row, so the newest never goes back. */
  const newest = Effect.fn('shared-panels newest')(function* (input: PanelAt) {
    const found = yield* Effect.flatMap(sql`SELECT COALESCE(MAX(revision), 0) AS newest FROM shared_panel_value WHERE ${within(input)}`, decodeNewest)

    return found[0]?.newest ?? 0
  }, Effect.mapError(failureOf))

  /** The panels of an owner that hold a value, with their values. */
  const panels = Effect.fn('shared-panels list')(function* (
    input: PanelOwner & {
      readonly kind?: string | undefined
      readonly panel?: string | undefined
    },
  ) {
    const rows = yield* Effect.flatMap(
      sql`SELECT kind, panel, key, value, revision, updated_at FROM shared_panel_value WHERE ${sql.and([
        sql`scope = ${input.scope} AND owner = ${input.owner}`,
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
        hint: 'Remove keys the panel no longer needs, then retry.',
      })
    }
    if (bytes > limits.totalBytes && bytes > before.bytes) {
      return yield* new SharedPanelRefused({
        reason: 'too-large',
        message: `The keys and values of this panel must stay within ${numbers.format(limits.totalBytes)} bytes, so nothing of this call was saved.`,
        hint: 'Remove or shorten values the panel no longer needs, then retry.',
      })
    }
  })

  // The log links a forward undo to the revision it restored. Compare identities, never values:
  // a fresh write of the same value by another client still blocks the next undo.
  const origin = Effect.fnUntraced(function* (at: PanelAt, revision: number) {
    const rows = yield* sql`SELECT restored FROM shared_panel_change WHERE ${within(at)} AND revision=${revision}`

    return decodeOrigins(rows)[0]?.restored ?? revision
  })

  /** One call, all of it or nothing. `newest` is the revision of its last change, absent when it changed nothing. */
  const write = Effect.fn('shared-panels write')(
    function* (input: WriteInput) {
      const here = within(input)
      if (input.reach) yield* reach(input, input.reach)
      if (input.restoreHead !== undefined && (yield* newest(input)) !== input.restoreHead)
        return yield* new SharedPanelRefused({ reason: 'condition', message: 'The panel changed during restore.', hint: 'Read its history and try again.' })
      // The writer is part of the client: two people who send the same client name are still two.
      const client = yield* encodeKeys([input.writer, input.client])
      const keys = yield* encodeKeys(input.changes.map(change => change.key))
      const rows = yield* Effect.flatMap(
        sql`SELECT key, value, revision, state, client FROM shared_panel_value WHERE ${here} AND key IN (SELECT value FROM json_each(${keys}))`,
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
        const revisions = decodeRevisions(
          yield* sql`SELECT revision FROM shared_panel_change WHERE ${here} AND client=${client} AND count=${input.count} ORDER BY revision`,
        )

        return {
          changes: input.changes.map(({ key }) => ({ saved: !last.gave_way.includes(key), entry: entryOf(key) })),
          newest: undefined,
          revisions: revisions.map(row => row.revision),
        }
      }

      // Check the actual head under the write lock, including for keys without startsFrom.
      const { undo } = input
      let restored: number | null = null
      let inverseHead: number | undefined
      if (undo) {
        const head = stored.get(undo.key)?.row
        if (!head) return yield* new SharedPanelRefused({ reason: 'condition', message: 'The key is no longer available.', hint: 'Check the current panel.' })
        const [author] = decodeClient(head.client)
        if (head.revision !== undo.revision && (author !== input.writer || (yield* origin(input, head.revision)) !== (yield* origin(input, undo.revision)))) {
          const [writer] = decodeWriter(author)

          return yield* new SharedPanelRefused({
            reason: 'condition',
            conflict: { key: undo.key, writer },
            message: `${writer} changed ${undo.key} since that revision.`,
            hint: 'Check the current value in the panel.',
          })
        }
        inverseHead = head.revision
        restored = yield* origin(input, undo.beforeRevision)
      }

      // Read in this transaction, which already holds the write lock: nobody changes these keys before this call is stored.
      if (input.conditions.length > 0) {
        const named = yield* encodeKeys(input.conditions.map(({ key }) => key))
        const held = yield* Effect.flatMap(
          sql`SELECT key, value, revision, state FROM shared_panel_value WHERE ${here} AND key IN (SELECT value FROM json_each(${named}))`,
          decodeEntries,
        )
        const now = new Map(yield* Effect.forEach(held, row => Effect.map(toEntry(row), entry => [row.key, entry] as const)))
        const failed = input.conditions.find(condition => {
          // The inverse alone accepts an equivalent restored head, checked under the lock above.
          const entry = now.get(condition.key)
          if (condition._tag === 'Revision') return (entry?.revision ?? 0) !== (condition.inverse ? inverseHead : condition.revision)
          const { value } = entry ?? {}
          return value !== undefined && !condition.or.some(allowed => Equal.equals(allowed, value))
        })
        if (failed !== undefined) {
          return yield* new SharedPanelRefused({
            reason: 'condition',
            message: `${failed.refused} Nothing of this call was saved.`,
            hint: 'Use the panel as the thread shows it now.',
          })
        }
      }

      const gaveWay: Array<string> = []
      const fresh: Array<Change> = []
      const { startsFrom } = input
      for (const change of input.changes) {
        const current = stored.get(change.key)
        if (input.revert && current?.row.revision !== change.from) {
          gaveWay.push(change.key)
          continue
        }
        if (change.state === current?.entry.state && isSame(entryOf(change.key), change)) continue
        if (startsFrom !== null && change.key.startsWith(startsFrom)) {
          // Made on a revision somebody replaced since, or on a key that is new to it: what was stored first stays.
          if (undo === undefined && (current?.row.revision ?? 0) !== change.from) gaveWay.push(change.key)
          else fresh.push(change)
        } else if (change.held !== undefined && current !== undefined && current.row.revision > change.held && current.row.client !== client) {
          // Made while the connection was gone, and another client changed the key since: the newer change stays.
          gaveWay.push(change.key)
        } else fresh.push(change)
      }
      // Changes that belong together are saved all or none.
      if (input.together && gaveWay.length > 0) {
        gaveWay.push(...fresh.map(({ key }) => key))
        fresh.length = 0
      }

      let lastRevision: number | undefined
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
          const unpressed = fresh[index]?.pressed === false ? 1 : 0
          // Taken before the row is replaced: it is the inverse the log keeps for this change.
          const state = fresh[index]?.state
          const previous = stored.get(key)?.row
          yield* sql`INSERT INTO shared_panel_value (scope, owner, kind, panel, key, value, revision, client, unpressed, updated_at, state)
            VALUES (${input.scope}, ${input.owner}, ${input.kind}, ${input.panel}, ${key}, ${text}, ${revision}, ${client}, ${unpressed}, ${input.at}, ${state ?? null})
            ON CONFLICT (scope, owner, kind, panel, key) DO UPDATE SET
              state = excluded.state, value = excluded.value, revision = excluded.revision, client = excluded.client, unpressed = excluded.unpressed,
              updated_at = excluded.updated_at`
          yield* sql`INSERT INTO shared_panel_change (scope, owner, kind, panel, revision, key, value, before, before_revision, restored, client, count, unpressed, at, text_update, run_id)
            VALUES (${input.scope}, ${input.owner}, ${input.kind}, ${input.panel}, ${revision}, ${key}, ${text},
              ${previous?.value ?? null}, ${previous?.revision ?? 0}, ${restored}, ${client}, ${input.count}, ${unpressed}, ${input.at}, ${fresh[index]?.update ?? null}, ${input.runId ?? null})`
          const value = fresh[index]?.value
          stored.set(key, {
            row: { key, value: text, revision, client },
            entry: { key, ...(state ? { state } : {}), ...(value === undefined ? {} : { value }), revision },
          })
        }
        lastRevision = revision
        if (input.person !== undefined) {
          yield* sql`INSERT INTO shared_panel_person (scope, owner, person, participant, installation)
            VALUES (${input.scope}, ${input.owner}, ${input.person.id}, ${input.person.participant}, ${input.person.installation})
            ON CONFLICT (scope, owner, person) DO NOTHING`
        }

        // Rows of removed keys only tell clients that were away; past the limit on keys the oldest go. The newest always
        // stays, so a revision is never given twice.
        if (texts.some(({ text }) => text === null)) {
          yield* sql`DELETE FROM shared_panel_value WHERE ${here} AND value IS NULL AND revision <= (
            SELECT revision FROM shared_panel_value WHERE ${here} AND value IS NULL ORDER BY revision DESC LIMIT 1 OFFSET ${input.limits.keys})`
        }
      }

      // Also a call that changed nothing: sent again after somebody else's change, it would change something.
      yield* sql`INSERT INTO shared_panel_write (scope, owner, kind, panel, writer, client, count, gave_way, at)
        VALUES (${input.scope}, ${input.owner}, ${input.kind}, ${input.panel}, ${input.writer}, ${input.client}, ${input.count},
          ${yield* encodeKeys(gaveWay)}, ${input.at})
        ON CONFLICT (scope, owner, kind, panel, writer, client) DO UPDATE SET
          count = excluded.count, gave_way = excluded.gave_way, at = excluded.at`
      yield* sql`DELETE FROM shared_panel_write WHERE ${here} AND at < ${input.at - writesKept}`

      return {
        changes: input.changes.map(({ key }) => ({ saved: !gaveWay.includes(key), entry: entryOf(key) })),
        newest: lastRevision,
        revisions: fresh.map(({ key }) => entryOf(key).revision),
      }
    },
    // The transaction starts as a writer (`BEGIN IMMEDIATE`), before its first read. So a second process on the file waits
    // for this one and then reads what it wrote: no write is lost, no revision is given twice, and none fails as busy.
    sql.withTransaction,
    Effect.mapError(error => (error._tag === 'SharedPanelRefused' ? error : failureOf(error))),
  )

  /**
   * The first values of a panel that holds nothing yet, all in one transaction, each with its own revision. A panel with
   * a row already, a removed key too, is left alone: the copy was made before, or somebody wrote meanwhile.
   */
  const seed = Effect.fn('shared-panels seed')(
    function* (
      input: PanelAt & {
        readonly writer: string
        readonly values: ReadonlyArray<{ readonly key: string; readonly value: Schema.Json }>
        readonly limits: PanelLimits
        readonly at: number
      },
    ) {
      const here = within(input)
      const held = (yield* Effect.flatMap(
        sql`SELECT COUNT(*) AS keys, COALESCE(MAX(revision), 0) AS newest, 0 AS bytes FROM shared_panel_value WHERE ${here}`,
        decodeTotals,
      ))[0] ?? { keys: 0, bytes: 0, newest: 0 }
      if (held.keys > 0) return { seeded: false, revision: held.newest }

      const texts = yield* Effect.forEach(input.values, ({ key, value }) => Effect.map(encodeValue(value), (text: string | null) => ({ key, text })))
      yield* checkLimits({ limits: input.limits, before: { keys: 0, bytes: 0 }, replaced: [], texts })
      const client = yield* encodeKeys([input.writer, 'seed'])
      let revision = 0
      for (const { key, text } of texts) {
        revision += 1
        yield* sql`INSERT INTO shared_panel_value (scope, owner, kind, panel, key, value, revision, client, updated_at)
          VALUES (${input.scope}, ${input.owner}, ${input.kind}, ${input.panel}, ${key}, ${text}, ${revision}, ${client}, ${input.at})`
        // A seed has no call, so no count; the key had no row before, so its inverse removes it.
        yield* sql`INSERT INTO shared_panel_change (scope, owner, kind, panel, revision, key, value, before, before_revision, client, count, unpressed, at)
          VALUES (${input.scope}, ${input.owner}, ${input.kind}, ${input.panel}, ${revision}, ${key}, ${text}, NULL, 0, ${client}, NULL, 0, ${input.at})`
      }

      return { seeded: true, revision }
    },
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

  /**
   * Removes everything kept for a thread deleted for good, and its note. The panels of the kinds named in `moved` go to
   * the installation instead, with their values and revisions, before the rest is removed.
   */
  const remove = Effect.fn('shared-panels remove')(
    function* (thread: string, moved: ReadonlyArray<string>) {
      if (Array.isReadonlyArrayNonEmpty(moved)) {
        yield* sql`UPDATE shared_panel_value SET scope = 'installation', owner = ''
          WHERE scope = 'thread' AND owner = ${thread} AND ${sql.in('kind', moved)}`
        yield* sql`UPDATE shared_panel_cut SET scope = 'installation', owner = ''
          WHERE scope = 'thread' AND owner = ${thread} AND ${sql.in('kind', moved)}`
        yield* sql`UPDATE shared_panel_change SET scope = 'installation', owner = ''
          WHERE scope = 'thread' AND owner = ${thread} AND ${sql.in('kind', moved)}`
        // The values that moved still say whose they are. An id stands for one person everywhere, so one row is enough.
        yield* sql`INSERT INTO shared_panel_person (scope, owner, person, participant, installation)
          SELECT 'installation', '', person, participant, installation FROM shared_panel_person WHERE scope = 'thread' AND owner = ${thread}
          ON CONFLICT (scope, owner, person) DO NOTHING`
      }
      yield* sql`DELETE FROM shared_panel_value WHERE scope = 'thread' AND owner = ${thread}`
      yield* sql`DELETE FROM shared_panel_cut WHERE scope = 'thread' AND owner = ${thread}`
      yield* sql`DELETE FROM shared_panel_change WHERE scope = 'thread' AND owner = ${thread}`
      yield* sql`DELETE FROM shared_panel_person WHERE scope = 'thread' AND owner = ${thread}`
      yield* sql`DELETE FROM shared_panel_write WHERE scope = 'thread' AND owner = ${thread}`
      yield* sql`DELETE FROM shared_panel_purging WHERE thread = ${thread}`
    },
    sql.withTransaction,
    Effect.mapError(failureOf),
  )

  /**
   * The newest changes of an owner's panels that somebody other than `not` made, at most `each` per panel, newest first.
   * The writer is the first part of the stored client, which a write and a seed both start with who wrote.
   */
  const changedByOthers = Effect.fn('shared-panels changed by others')(function* (input: PanelOwner & { readonly not: string; readonly each: number }) {
    return yield* Effect.flatMap(
      sql`SELECT kind, panel, key, revision, writer, unpressed, updated_at FROM (
          SELECT kind, panel, key, revision, json_extract(client, '$[0]') AS writer, unpressed, updated_at,
            ROW_NUMBER() OVER (PARTITION BY kind, panel ORDER BY revision DESC) AS place
          FROM shared_panel_value WHERE scope = ${input.scope} AND owner = ${input.owner} AND json_extract(client, '$[0]') <> ${input.not}
        ) WHERE place <= ${input.each} ORDER BY kind, panel, revision DESC`,
      decodeHeard,
    )
  }, Effect.mapError(failureOf))

  /** Who stands behind each `person/<id>/` of an owner's panels. */
  const people = Effect.fn('shared-panels people')(function* (input: PanelOwner) {
    return yield* Effect.flatMap(
      sql`SELECT person, participant, installation FROM shared_panel_person WHERE scope = ${input.scope} AND owner = ${input.owner} ORDER BY person`,
      decodePeople,
    )
  }, Effect.mapError(failureOf))

  return { entries, compact, reach, history, changes, includesText, newest, panels, people, changedByOthers, write, seed, purging, settled, unsettled, remove }
}

export type SharedPanelStore = ReturnType<typeof makeSharedPanelStore>
