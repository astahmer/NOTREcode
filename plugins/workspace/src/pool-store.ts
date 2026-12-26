import { Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { Statements } from './store.ts'

/**
 * `making` until its files, its setup and a clean status are all there: a process that dies before that leaves a folder
 * nobody is handed. `taken` once a thread was promised it, until that thread's own workspace record exists.
 */
const PoolState = Schema.Literals(['making', 'ready', 'taken'])

const PoolRow = Schema.Struct({
  name: Schema.String,
  project: Schema.String,
  path: Schema.String,
  commit_id: Schema.String,
  state: PoolState,
  thread_id: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  taken_at: Schema.NullOr(Schema.Number),
})

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(PoolRow))

/** A workspace folder made before a thread needs it. */
export interface PooledFolder {
  readonly name: string
  readonly project: string
  readonly path: string
  /** The commit its files and its setup are from. */
  readonly commit: string
  readonly state: typeof PoolState.Type
  /** The thread it was promised to, once taken. */
  readonly thread: string | null
  readonly createdAt: number
  /** Since when it is taken: a hand-over or a removal that was killed halfway is told from one that still runs by it. */
  readonly takenAt: number | null
}

const toFolder = (row: typeof PoolRow.Type): PooledFolder => ({
  name: row.name,
  project: row.project,
  path: row.path,
  commit: row.commit_id,
  state: row.state,
  thread: row.thread_id,
  createdAt: row.created_at,
  takenAt: row.taken_at,
})

/** The record of the waiting folders. Each change is one statement, so two servers on one database cannot both win it. */
export const makePoolStore = (sql: SqlClient.SqlClient) => {
  const fields = sql.literal('name, project, path, commit_id, state, thread_id, created_at, taken_at')
  const read = (query: Effect.Effect<ReadonlyArray<unknown>, { readonly message: string }>) =>
    query.pipe(
      Effect.flatMap(decodeRows),
      Effect.mapError(Statements.failure),
      Effect.map(rows => rows.map(toFolder)),
    )

  return {
    /** Reserves a place for a folder about to be made; none when the project already has `size` made or in the making. */
    begin: (folder: Pick<PooledFolder, 'name' | 'project' | 'path' | 'commit' | 'createdAt'>, size: number) =>
      read(
        sql`INSERT INTO jj_workspace_pool (${fields})
          SELECT ${folder.name}, ${folder.project}, ${folder.path}, ${folder.commit}, 'making', NULL, ${folder.createdAt}, NULL
          WHERE (SELECT COUNT(*) FROM jj_workspace_pool WHERE project = ${folder.project} AND state <> 'taken') < ${size}
          RETURNING ${fields}`.pipe(Statements.waitForLock),
      ).pipe(Effect.map(rows => Option.fromIterable(rows))),

    /** Its files, setup and clean status were checked: from now on a thread can be handed it. False when it was claimed meanwhile. */
    ready: (name: string) =>
      read(sql`UPDATE jj_workspace_pool SET state = 'ready' WHERE name = ${name} AND state = 'making' RETURNING ${fields}`.pipe(Statements.waitForLock)).pipe(
        Effect.map(rows => rows.length === 1),
      ),

    /** Promises the project's newest ready folder, which is the nearest to main, to one thread. */
    take: (input: { readonly project: string; readonly thread: string; readonly at: number }) =>
      read(
        sql`UPDATE jj_workspace_pool SET state = 'taken', thread_id = ${input.thread}, taken_at = ${input.at}
          WHERE state = 'ready' AND name = (
            SELECT name FROM jj_workspace_pool WHERE project = ${input.project} AND state = 'ready' ORDER BY created_at DESC, name ASC LIMIT 1
          )
          RETURNING ${fields}`.pipe(Statements.waitForLock),
      ).pipe(Effect.map(rows => Option.fromIterable(rows))),

    /** Takes a folder out of the pool to remove it: false when it changed since it was read, so nobody else is using it. */
    claim: (folder: Pick<PooledFolder, 'name' | 'state' | 'takenAt'>, at: number) =>
      read(
        sql`UPDATE jj_workspace_pool SET state = 'taken', thread_id = NULL, taken_at = ${at}
          WHERE name = ${folder.name} AND state = ${folder.state} AND taken_at IS ${folder.takenAt}
          RETURNING ${fields}`.pipe(Statements.waitForLock),
      ).pipe(Effect.map(rows => rows.length === 1)),

    list: () => read(sql`SELECT ${fields} FROM jj_workspace_pool ORDER BY created_at ASC, name ASC`),

    /** Drops the record alone; the folder is the thread's by then, or already removed. */
    forget: (name: string) =>
      sql`DELETE FROM jj_workspace_pool WHERE name = ${name}`.pipe(Statements.waitForLock, Effect.mapError(Statements.failure), Effect.asVoid),
  }
}

export type PoolStore = ReturnType<typeof makePoolStore>
