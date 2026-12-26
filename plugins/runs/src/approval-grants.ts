import { type Migration, migrate } from '@notrecode/storage'
import { Clock, Effect, Option } from 'effect'
import { SqlClient } from 'effect/sql'

/**
 * "Allow for this thread" grants, by thread, agent, tool and the person whose turn asked. A grant is a stored row, not
 * drive memory: a server that took the thread over (a restart, a keeper handed to the next server) reads the row and
 * honours an approval its predecessor was given instead of asking again (plans/work/runtime-hardening.md R7, QR#6).
 */
const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-approval-grants',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE IF NOT EXISTS approval_grants (grant_key TEXT PRIMARY KEY, approved_by TEXT NOT NULL, kept_at INTEGER NOT NULL) WITHOUT ROWID`,
      ),
    ),
  },
]

/** One kept answer: its key, who gave it and when (epoch milliseconds). */
export interface KeptGrant {
  readonly key: string
  readonly by: string
  readonly at: number
}

export interface ApprovalGrantsShape {
  /** Who approved this thread, agent, tool and person with "Allow for this thread", when anyone did. */
  readonly find: (key: string) => Effect.Effect<string | undefined>
  /** Keeps the grant a person gave with "Allow for this thread", for this installation's later turns. */
  readonly keep: (key: string, by: string) => Effect.Effect<void>
  /** Everything kept, newest first. */
  readonly list: Effect.Effect<ReadonlyArray<KeptGrant>>
  /** Forgets one, so the next call it answered asks again. */
  readonly remove: (key: string) => Effect.Effect<void>
}

/**
 * A kernel with no storage (a bare test kernel) or a database the table cannot be made in keeps grants for this
 * process only, as before R7: the next turn of the same thread is still answered unasked, a restart asks again.
 */
const inProcess = (): ApprovalGrantsShape => {
  const grants = new Map<string, KeptGrant>()
  return {
    find: key => Effect.sync(() => grants.get(key)?.by),
    keep: (key, by) =>
      Effect.map(Clock.currentTimeMillis, at => {
        grants.set(key, { key, by, at })
      }),
    list: Effect.sync(() => [...grants.values()].toSorted((left, right) => right.at - left.at)),
    remove: key =>
      Effect.sync(() => {
        grants.delete(key)
      }),
  }
}

/**
 * The store both turn loops read. The runtime always opens the installation's database, so a real boot's grants outlive
 * the server that took them. A failed read or write of a stored grant falls back to asking, never to allowing.
 */
export const makeApprovalGrants = Effect.gen(function* () {
  const client = yield* Effect.serviceOption(SqlClient.SqlClient)
  if (Option.isNone(client)) return inProcess()
  const sql = client.value
  const ready = yield* migrate({ plugin: 'runs-approval-grants', migrations }).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.as(true),
    Effect.catchCause(cause =>
      Effect.as(Effect.logWarning('approval grants are not stored: "Allow for this thread" will ask again after a restart', { cause }), false),
    ),
  )

  if (!ready) return inProcess()
  const find: ApprovalGrantsShape['find'] = key =>
    sql<{ readonly approved_by: string }>`SELECT approved_by FROM approval_grants WHERE grant_key = ${key}`.pipe(
      Effect.map(rows => rows[0]?.approved_by),
      Effect.orElseSucceed(() => undefined),
    )
  const keep: ApprovalGrantsShape['keep'] = (key, by) =>
    Effect.flatMap(
      Clock.currentTimeMillis,
      keptAt =>
        sql`INSERT INTO approval_grants (grant_key, approved_by, kept_at) VALUES (${key}, ${by}, ${keptAt})
        ON CONFLICT (grant_key) DO UPDATE SET approved_by = excluded.approved_by, kept_at = excluded.kept_at`,
    ).pipe(
      Effect.asVoid,
      Effect.orElseSucceed(() => undefined),
    )
  // whole-table-read: a person opens the list of everything they allowed; one row per "Allow for this thread" that was not taken back.
  const list: ApprovalGrantsShape['list'] = sql<{ readonly grant_key: string; readonly approved_by: string; readonly kept_at: number }>`
    SELECT grant_key, approved_by, kept_at FROM approval_grants ORDER BY kept_at DESC, grant_key`.pipe(
    Effect.map(rows => rows.map(row => ({ key: row.grant_key, by: row.approved_by, at: row.kept_at }))),
    Effect.orDie,
  )
  const remove: ApprovalGrantsShape['remove'] = key => Effect.asVoid(Effect.orDie(sql`DELETE FROM approval_grants WHERE grant_key = ${key}`))
  return { find, keep, list, remove } satisfies ApprovalGrantsShape
})
