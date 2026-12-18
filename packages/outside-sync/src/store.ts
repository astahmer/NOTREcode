import type { Migration } from '@notrecode/storage'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { Fields, Intent, Link, type Plan, Proposal, SyncStoreFailure, type Written } from './contracts.ts'
import { SyncReconcile } from './reconcile.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The sync state of one consumer, in that consumer's own SQLite (packages/outside-sync/README.md): links
 * with their agreed base values, the outbox of frozen writes, the proposals waiting on a person, and the last scanned
 * commit. Tables carry the consumer's prefix and run inside the consumer's own `migrate`, so two consumers in one
 * database never share a table. Written against Effect `SqlClient` only: the same code runs on a Node file database and
 * on a Durable Object's SQLite.
 */

const prefixPattern = /^[a-z][a-z0-9_]{0,39}$/u

const tablesOf = (prefix: string) => {
  if (!prefixPattern.test(prefix)) throw new Error(`sync table prefix must match ${String(prefixPattern)}, got ${JSON.stringify(prefix)}`)
  return { link: `${prefix}_sync_link`, outbox: `${prefix}_sync_outbox`, proposal: `${prefix}_sync_proposal`, state: `${prefix}_sync_state` }
}

/** The engine's tables for one consumer, to run inside the consumer's own `migrate({ plugin, migrations })`. */
const migrations = (options: { readonly prefix: string }): ReadonlyArray<Migration> => {
  const tables = tablesOf(options.prefix)
  return [
    {
      id: 'sync-001-tables',
      run: Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE ${sql(tables.link)} (
          binding TEXT NOT NULL,
          local_id TEXT NOT NULL,
          remote_id TEXT,
          remote_version TEXT,
          base_json TEXT,
          archived INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (binding, local_id)
        )`
        yield* sql`CREATE UNIQUE INDEX ${sql(`${tables.link}_remote`)} ON ${sql(tables.link)} (binding, remote_id) WHERE remote_id IS NOT NULL`
        yield* sql`CREATE TABLE ${sql(tables.outbox)} (
          id TEXT PRIMARY KEY,
          binding TEXT NOT NULL,
          local_id TEXT NOT NULL,
          op TEXT NOT NULL,
          remote_id TEXT,
          patch_json TEXT NOT NULL,
          expected_base_json TEXT NOT NULL,
          idempotency_key TEXT NOT NULL UNIQUE,
          state TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_at INTEGER NOT NULL,
          last_error TEXT,
          remote_result_json TEXT,
          resolved_by TEXT
        )`
        // One unresolved write per entity: a newer scan replaces a pending patch, and waits behind a send in flight.
        yield* sql`CREATE UNIQUE INDEX ${sql(`${tables.outbox}_unresolved`)} ON ${sql(tables.outbox)} (binding, local_id)
          WHERE state IN ('pending', 'sending', 'uncertain')`
        yield* sql`CREATE TABLE ${sql(tables.proposal)} (
          id TEXT PRIMARY KEY,
          binding TEXT NOT NULL,
          local_id TEXT NOT NULL,
          remote_id TEXT NOT NULL,
          field TEXT NOT NULL,
          from_json TEXT NOT NULL,
          to_json TEXT NOT NULL,
          remote_version TEXT NOT NULL,
          state TEXT NOT NULL,
          generation INTEGER NOT NULL,
          decided_by TEXT
        )`
        yield* sql`CREATE UNIQUE INDEX ${sql(`${tables.proposal}_waiting`)} ON ${sql(tables.proposal)} (binding, local_id, field)
          WHERE state IN ('open', 'accepted')`
        yield* sql`CREATE TABLE ${sql(tables.state)} (
          binding TEXT PRIMARY KEY,
          scanned_commit TEXT,
          cursor TEXT,
          last_error TEXT,
          last_run_at INTEGER
        )`
      }),
    },
    {
      id: 'sync-002-promotion',
      run: Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`ALTER TABLE ${sql(tables.link)} ADD COLUMN promoted INTEGER NOT NULL DEFAULT 0`
      }),
    },
    {
      id: 'sync-003-intent-generation',
      run: Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`ALTER TABLE ${sql(tables.outbox)} ADD COLUMN generation INTEGER NOT NULL DEFAULT 1`
      }),
    },
    {
      // A binding is keyed on the remote's immutable id (a team id, not its renameable key); the label is what a person reads.
      id: 'sync-004-binding-label',
      run: Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`ALTER TABLE ${sql(tables.state)} ADD COLUMN label TEXT`
      }),
    },
  ]
}

const FieldsJson = Schema.fromJsonString(Fields)
const JsonText = Schema.fromJsonString(Schema.Json)
const encodeFields = Schema.encodeSync(FieldsJson)
const encodeJson = Schema.encodeSync(JsonText)

const LinkRow = Schema.Struct({
  localId: Schema.String,
  remoteId: Schema.NullOr(Schema.String),
  remoteVersion: Schema.NullOr(Schema.String),
  base: Schema.NullOr(FieldsJson),
  archived: Schema.Number,
  promoted: Schema.Number,
})
const decodeLinks = Schema.decodeUnknownEffect(Schema.Array(LinkRow))

const IntentRow = Schema.Struct({
  ...Intent.fields,
  patch: FieldsJson,
  expectedBase: FieldsJson,
})
const decodeIntents = Schema.decodeUnknownEffect(Schema.Array(IntentRow))

const ProposalRow = Schema.Struct({ ...Proposal.fields, from: JsonText, to: JsonText })
const decodeProposals = Schema.decodeUnknownEffect(Schema.Array(ProposalRow))

const failure = (cause: { readonly message: string }) =>
  new SyncStoreFailure({
    message: `the sync state could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database is writable and not locked by another process, then run the sync again; nothing was sent for a write that failed here.',
  })

const newId = Effect.sync(() => WallClock.randomId())

/** The answer of the writer's fence (`runs.fence`), run inside the write's own transaction. */
type Guard = Effect.Effect<boolean, { readonly message: string }>

const superseded = new SyncStoreFailure({
  message: 'superseded: another drive holds this sync now, so this one wrote nothing',
  hint: 'Nothing to do: the newer pass carries on; `runs.list` shows it.',
})

const fenced = (guard: Guard | undefined) =>
  guard === undefined ? Effect.void : Effect.flatMap(Effect.mapError(guard, failure), held => (held ? Effect.void : Effect.fail(superseded)))

const keepOwn = (error: SyncStoreFailure | { readonly message: string }) => (error instanceof SyncStoreFailure ? error : failure(error))

/** The name of the run activity that sends an intent: its entity and its generation, so a replaced patch never replays an old receipt. */
const activityName = (intent: Pick<Intent, 'localId' | 'generation'>) => `write:${intent.localId}:${intent.generation}`

/** The sync state of one binding (one local tree paired with one remote) in the consumer's prefixed tables. */
export const makeSyncStore = (options: { readonly sql: SqlClient.SqlClient; readonly prefix: string; readonly binding: string }) => {
  const sql = options.sql
  const binding = options.binding
  const tables = tablesOf(options.prefix)
  const link = sql(tables.link)
  const outbox = sql(tables.outbox)
  const proposal = sql(tables.proposal)
  const state = sql(tables.state)

  const links = sql`SELECT local_id AS "localId", remote_id AS "remoteId", remote_version AS "remoteVersion", base_json AS base, archived, promoted
    FROM ${link} WHERE binding = ${binding} ORDER BY local_id`.pipe(
    Effect.flatMap(decodeLinks),
    Effect.map(rows => rows.map((row): Link => ({ ...row, archived: row.archived === 1, promoted: row.promoted === 1 }))),
    Effect.mapError(failure),
  )

  const intents = sql`SELECT id, local_id AS "localId", op, remote_id AS "remoteId", patch_json AS patch, expected_base_json AS "expectedBase",
      idempotency_key AS "idempotencyKey", state, generation, last_error AS "lastError"
    FROM ${outbox} WHERE binding = ${binding} ORDER BY rowid`.pipe(Effect.flatMap(decodeIntents), Effect.mapError(failure))

  const proposals = sql`SELECT id, local_id AS "localId", remote_id AS "remoteId", field, from_json AS "from", to_json AS "to",
      remote_version AS "remoteVersion", state, generation, decided_by AS "decidedBy"
    FROM ${proposal} WHERE binding = ${binding} ORDER BY rowid`.pipe(Effect.flatMap(decodeProposals), Effect.mapError(failure))

  const blocked = proposals.pipe(
    Effect.map(rows => new Map(rows.filter(row => row.state === 'open' || row.state === 'accepted').map(row => [SyncReconcile.blockKey(row), row.to]))),
  )

  const baseOf = (localId: string) => Effect.map(links, rows => rows.find(row => row.localId === localId)?.base ?? {})

  const mergeBase = (localId: string, fields: Fields) =>
    Effect.gen(function* () {
      const merged = encodeFields({ ...(yield* baseOf(localId)), ...fields })
      yield* sql`UPDATE ${link} SET base_json = ${merged} WHERE binding = ${binding} AND local_id = ${localId}`
    })

  const enqueue = (write: {
    readonly localId: string
    readonly op: Intent['op']
    readonly remoteId: string | null
    readonly patch: Fields
    readonly expectedBase: Fields
    readonly now: number
  }) =>
    Effect.gen(function* () {
      const waiting = yield* sql<{ readonly id: string; readonly state: string }>`SELECT id, state FROM ${outbox}
        WHERE binding = ${binding} AND local_id = ${write.localId} AND state = 'pending'`
      const current = waiting[0]
      if (current !== undefined && current.state !== 'pending') return
      const patch = encodeFields(write.patch)
      const expectedBase = encodeFields(write.expectedBase)
      if (current !== undefined) {
        yield* sql`UPDATE ${outbox} SET op = ${write.op}, remote_id = ${write.remoteId}, patch_json = ${patch}, expected_base_json = ${expectedBase},
          generation = generation + CASE WHEN patch_json = ${patch} THEN 0 ELSE 1 END
          WHERE id = ${current.id}`
        return
      }
      // A create planned again keeps the client id of the earlier one that never confirmed: if that one reached the
      // remote before its answer was lost, the read-back by id finds it instead of a second issue appearing.
      if (write.op === 'create') {
        const earlier = yield* sql<{ readonly id: string }>`SELECT id FROM ${outbox}
          WHERE binding = ${binding} AND local_id = ${write.localId} AND op = 'create' AND state = 'cancelled' ORDER BY rowid DESC LIMIT 1`
        const reused = earlier[0]
        if (reused !== undefined) {
          yield* sql`UPDATE ${outbox} SET state = 'pending', patch_json = ${patch}, expected_base_json = ${expectedBase}, generation = generation + 1,
            next_at = ${write.now}, last_error = NULL WHERE id = ${reused.id}`
          return
        }
      }
      yield* sql`INSERT INTO ${outbox} (id, binding, local_id, op, remote_id, patch_json, expected_base_json, idempotency_key, state, next_at)
        VALUES (${yield* newId}, ${binding}, ${write.localId}, ${write.op}, ${write.remoteId}, ${patch}, ${expectedBase}, ${yield* newId}, 'pending', ${write.now})`
    })

  const closeProposals = (localId: string, fields: ReadonlyArray<string>, to: 'applied' | 'withdrawn') =>
    fields.length === 0
      ? Effect.void
      : Effect.asVoid(
          sql`UPDATE ${proposal} SET state = ${to} WHERE binding = ${binding} AND local_id = ${localId} AND ${sql.in('field', fields)}
            AND state IN ('open', 'accepted')`,
        )

  const upsertProposal = (row: Plan['proposals'][number]) =>
    Effect.gen(function* () {
      const from = encodeJson(row.from)
      const to = encodeJson(row.to)
      const waiting = yield* sql<{ readonly id: string; readonly state: string }>`SELECT id, state FROM ${proposal}
        WHERE binding = ${binding} AND local_id = ${row.localId} AND field = ${row.field} AND state IN ('open', 'accepted')`
      const current = waiting[0]
      if (current === undefined) {
        yield* sql`INSERT INTO ${proposal} (id, binding, local_id, remote_id, field, from_json, to_json, remote_version, state, generation)
          VALUES (${yield* newId}, ${binding}, ${row.localId}, ${row.remoteId}, ${row.field}, ${from}, ${to}, ${row.remoteVersion}, 'open', 1)`
        return
      }
      // A newer remote value refreshes an open proposal, and reopens an accepted one whose work-file edit has not landed:
      // the person decided on a value the tracker no longer holds.
      yield* sql`UPDATE ${proposal} SET from_json = ${from}, to_json = ${to}, remote_version = ${row.remoteVersion}, generation = generation + 1,
          state = 'open', decided_by = NULL
        WHERE id = ${current.id}`
    })

  /**
   * Writes what one reconcile decided, in one transaction with the commit it scanned: new writes enter the outbox frozen,
   * a pending write nobody plans any more is cancelled, the base advances where the sides agree, proposals open or
   * refresh in place.
   */
  const record = Effect.fn('sync record')(function* (input: {
    readonly plan: Plan
    readonly commit: string
    readonly now: number
    /** The pull cursor after the pages this plan read; kept as it was when absent. */
    readonly cursor?: string | undefined
    /** The writer's fence (`runs.fence`), answered inside this transaction: false records nothing. */
    readonly guard?: Guard | undefined
    /** The local entities this pass read: only their pending writes the plan no longer wants are cancelled. */
    readonly considered: ReadonlySet<string>
    /** What a person calls the binding (`Linear team ENG`); kept as it was when absent. */
    readonly label?: string | undefined
  }) {
    const plan = input.plan
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* fenced(input.guard)
          const writes = [
            ...plan.creates.map(each => ({ localId: each.localId, op: 'create' as const, remoteId: null, patch: each.patch, expectedBase: {} })),
            ...plan.updates.map(each => ({ ...each, op: 'update' as const })),
            ...plan.archives.map(each => ({ ...each, op: 'archive' as const, patch: {}, expectedBase: {} })),
          ]
          const planned = writes.map(write => write.localId)
          // Only entities this pass looked at: a pending write of an entity another page or pass owns is left alone.
          const stale = [...input.considered].filter(localId => !planned.includes(localId))
          if (stale.length > 0)
            yield* sql`UPDATE ${outbox} SET state = 'cancelled' WHERE binding = ${binding} AND state = 'pending' AND ${sql.in('local_id', stale)}`
          yield* Effect.forEach(writes, write => enqueue({ ...write, now: input.now }), { discard: true })
          yield* Effect.forEach(
            plan.adopts,
            each =>
              sql`UPDATE ${link} SET base_json = ${encodeFields(each.base)}, remote_version = ${each.version}
                WHERE binding = ${binding} AND local_id = ${each.localId}`,
            { discard: true },
          )
          yield* Effect.forEach(plan.applies, each => mergeBase(each.localId, each.fields), { discard: true })
          yield* Effect.forEach(
            plan.settles,
            each => Effect.andThen(mergeBase(each.localId, each.fields), closeProposals(each.localId, Object.keys(each.fields), 'applied')),
            { discard: true },
          )
          yield* Effect.forEach(plan.proposals, upsertProposal, { discard: true })
          yield* Effect.forEach(plan.withdrawals, each => closeProposals(each.localId, [each.field], 'withdrawn'), { discard: true })
          yield* sql`INSERT INTO ${state} (binding, scanned_commit, cursor, label, last_run_at)
            VALUES (${binding}, ${input.commit}, ${input.cursor ?? null}, ${input.label ?? null}, ${input.now})
            ON CONFLICT (binding) DO UPDATE SET scanned_commit = excluded.scanned_commit, last_run_at = excluded.last_run_at,
              cursor = COALESCE(excluded.cursor, ${state}.cursor), label = COALESCE(excluded.label, ${state}.label)`
        }),
      )
      .pipe(Effect.mapError(keepOwn))
  })

  /** The remote confirmed a write: its answer becomes the base, so the echo of our own write plans nothing. */
  const confirm = Effect.fn('sync confirm')(function* (input: {
    readonly id: string
    /** The generation the run activity sent: an answer to a patch a newer scan replaced confirms nothing. */
    readonly generation: number
    readonly remote: Written
    readonly guard?: Guard | undefined
  }) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* fenced(input.guard)
          const sent = (yield* intents).find(intent => intent.id === input.id)
          // A run activity sends a `pending` write and confirms it with the generation it sent.
          if (sent === undefined || sent.state !== 'pending' || sent.generation !== input.generation) return false
          const archived = sent.op === 'archive' ? 1 : 0
          yield* sql`UPDATE ${outbox} SET state = 'done', remote_result_json = ${encodeFields(input.remote.fields)} WHERE id = ${input.id}`
          yield* sql`INSERT INTO ${link} (binding, local_id, remote_id, remote_version, base_json, archived, promoted)
            VALUES (${binding}, ${sent.localId}, ${input.remote.remoteId}, ${input.remote.version}, ${encodeFields({})}, ${archived}, 1)
            ON CONFLICT (binding, local_id) DO UPDATE SET remote_id = excluded.remote_id, remote_version = excluded.remote_version,
              archived = excluded.archived`
          yield* mergeBase(sent.localId, input.remote.fields)

          return true
        }),
      )
      .pipe(Effect.mapError(keepOwn))
  })

  /**
   * A person's decision on a proposal. Reject takes the reviewed remote value as the base, so the next reconcile pushes
   * the local value back over it. Accept waits: the base advances only once a scanned commit holds the remote value.
   */
  const decide = Effect.fn('sync decide')(function* (input: {
    readonly id: string
    readonly decision: 'accept' | 'reject'
    readonly actor: string
    /** The generation the person saw: a proposal refreshed since then is refused, so nobody accepts a value they never saw. */
    readonly generation: number
  }) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const waiting = (yield* proposals).find(row => row.id === input.id && row.state === 'open')
          if (waiting === undefined) return
          if (waiting.generation !== input.generation)
            return yield* new SyncStoreFailure({
              message: `the proposal changed since it was shown: it now proposes ${JSON.stringify(waiting.to)} for ${waiting.field}`,
              hint: 'Read the proposal again and decide on what it proposes now.',
            })
          const to = input.decision === 'accept' ? 'accepted' : 'rejected'
          yield* sql`UPDATE ${proposal} SET state = ${to}, decided_by = ${input.actor} WHERE id = ${input.id}`
          if (input.decision === 'reject') yield* mergeBase(waiting.localId, { [waiting.field]: waiting.to })
        }),
      )
      .pipe(Effect.mapError(keepOwn))
  })

  /** A person confirms an attached link: from the next reconcile its local-owned fields push and it may be archived. */
  const promote = Effect.fn('sync promote')(function* (input: { readonly localId: string }) {
    yield* sql`UPDATE ${link} SET promoted = 1 WHERE binding = ${binding} AND local_id = ${input.localId}`.pipe(Effect.mapError(failure))
  })

  /** Pairs a local entity with a remote one that already exists; the next reconcile adopts its values as the base. */
  const attach = Effect.fn('sync attach')(function* (input: { readonly localId: string; readonly remoteId: string }) {
    yield* sql`INSERT INTO ${link} (binding, local_id, remote_id) VALUES (${binding}, ${input.localId}, ${input.remoteId})
      ON CONFLICT (binding, local_id) DO NOTHING`.pipe(Effect.mapError(failure))
  })

  /** The recorded binding: its label, the last scanned commit and the pull cursor; none before its first pass. */
  const bindingState = sql<{ readonly binding: string; readonly label: string | null; readonly scannedCommit: string | null; readonly cursor: string | null }>`
    SELECT binding, label, scanned_commit AS "scannedCommit", cursor FROM ${state} WHERE binding = ${binding}`.pipe(
    Effect.map(rows => Option.fromNullishOr(rows[0])),
    Effect.mapError(failure),
  )

  const cursor = sql<{ readonly cursor: string | null }>`SELECT cursor FROM ${state} WHERE binding = ${binding}`.pipe(
    Effect.map(rows => Option.fromNullishOr(rows[0]?.cursor)),
    Effect.mapError(failure),
  )

  return { links, intents, proposals, blocked, cursor, state: bindingState, attach, promote, record, confirm, decide }
}

/** The engine's tables for one consumer (run inside its own `migrate`) and the activity name of an intent's send. */
export const SyncStore = { migrations, activityName }
