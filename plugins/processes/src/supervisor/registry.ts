import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { type Process, ProcessStorageFailure, processStatuses, type RestartPolicy } from '../contracts.ts'

type ProcessStatus = (typeof processStatuses)[number]

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-processes',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE processes (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          command TEXT NOT NULL,
          cwd TEXT NOT NULL,
          env TEXT NOT NULL,
          ports TEXT NOT NULL,
          restart_policy TEXT NOT NULL,
          max_restarts INTEGER NOT NULL,
          status TEXT NOT NULL,
          pid INTEGER,
          exit_code INTEGER,
          restarts INTEGER NOT NULL,
          started_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          log_path TEXT NOT NULL,
          note TEXT
        )`,
      ),
    ),
  },
  {
    id: '002-processes-thread',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE processes ADD COLUMN thread TEXT`)),
  },
  {
    id: '003-processes-terminal',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE processes ADD COLUMN terminal INTEGER NOT NULL DEFAULT 0`)),
  },
]

const Row = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  command: Schema.String,
  cwd: Schema.String,
  thread: Schema.NullOr(Schema.String),
  env: Schema.String,
  ports: Schema.String,
  restart_policy: Schema.String,
  max_restarts: Schema.Number,
  status: Schema.String,
  pid: Schema.NullOr(Schema.Number),
  exit_code: Schema.NullOr(Schema.Number),
  restarts: Schema.Number,
  started_at: Schema.Number,
  updated_at: Schema.Number,
  log_path: Schema.String,
  note: Schema.NullOr(Schema.String),
  terminal: Schema.Number,
})
type ProcessRow = typeof Row.Type

const Rows = Schema.Array(Row)
const Env = Schema.Record(Schema.String, Schema.String)
const Ports = Schema.Record(Schema.String, Schema.Number)
const CountRow = Schema.Struct({ total: Schema.Number })
const decodeCountRows = Schema.decodeUnknownEffect(Schema.Array(CountRow))

const storageFailure = (cause: { readonly message: string }) =>
  new ProcessStorageFailure({
    message: `process storage failed: ${cause.message}`,
    hint: 'Check that the processes folder under NOTRECODE_HOME is writable and that no other program holds the database, then retry.',
  })

const decodeRows = (query: Effect.Effect<ReadonlyArray<unknown>, { readonly message: string }>) =>
  Effect.mapError(
    Effect.flatMap(query, rows => Schema.decodeUnknownEffect(Rows)(rows)),
    storageFailure,
  )

const parseJson = <A>(schema: Schema.Codec<A, unknown, never, never>, text: string): Effect.Effect<A, ProcessStorageFailure> =>
  Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text), storageFailure)

const isStatus = (value: string): value is ProcessStatus => processStatuses.some(status => status === value)

const toProcess = Effect.fn('to process')(function* (row: ProcessRow): Effect.fn.Return<Process, ProcessStorageFailure> {
  const status: ProcessStatus = isStatus(row.status) ? row.status : 'failed'
  const policy: RestartPolicy['policy'] = row.restart_policy === 'on-failure' || row.restart_policy === 'always' ? row.restart_policy : 'never'
  return {
    name: row.name,
    command: row.command,
    cwd: row.cwd,
    thread: row.thread,
    env: yield* parseJson(Env, row.env),
    ports: yield* parseJson(Ports, row.ports),
    restart: { policy, maxRestarts: Math.trunc(row.max_restarts) },
    status,
    pid: row.pid === null ? null : Math.trunc(row.pid),
    exitCode: row.exit_code === null ? null : Math.trunc(row.exit_code),
    restarts: Math.trunc(row.restarts),
    startedAt: Math.trunc(row.started_at),
    updatedAt: Math.trunc(row.updated_at),
    log: row.log_path,
    note: row.note,
    terminal: row.terminal === 1,
  }
})

const columns =
  'id, name, command, cwd, env, ports, restart_policy, max_restarts, status, pid, exit_code, restarts, started_at, updated_at, log_path, note, thread, terminal'
const literal = (sql: SqlClient.SqlClient) => sql.literal(columns)

export interface StoredSpec {
  readonly name: string
  readonly command: string
  readonly cwd: string
  readonly thread: string | null
  readonly env: Readonly<Record<string, string>>
  readonly ports: Readonly<Record<string, number>>
  readonly restart: RestartPolicy
  readonly terminal: boolean
}

/**
 * The supervisor's process table. Only the supervisor writes it, so a record and its live session never disagree.
 * `changed` runs after each write, once the row is there (`table-mark.ts`).
 */
export const makeRegistry = (sql: SqlClient.SqlClient, changed: Effect.Effect<void>) => {
  const all = (query: Effect.Effect<ReadonlyArray<unknown>, { readonly message: string }>) =>
    Effect.flatMap(decodeRows(query), rows => Effect.forEach(rows, toProcess, { concurrency: 'unbounded' }))

  const one = (query: Effect.Effect<ReadonlyArray<unknown>, { readonly message: string }>) => Effect.flatMap(all(query), rows => Effect.succeed(rows[0]))

  const written = (query: Effect.Effect<ReadonlyArray<unknown>, { readonly message: string }>) => Effect.tap(one(query), () => changed)

  const count = (query: Effect.Effect<ReadonlyArray<unknown>, { readonly message: string }>) =>
    Effect.map(
      Effect.mapError(
        Effect.flatMap(query, rows => decodeCountRows(rows)),
        storageFailure,
      ),
      rows => rows[0]?.total ?? 0,
    )

  const find = (name: string) => one(sql`SELECT ${literal(sql)} FROM processes WHERE name = ${name}`)

  /** Inserts a first record for `name`; `undefined` when another one already holds the name. */
  const insert = (id: string, spec: StoredSpec, log: string, at: number) =>
    written(sql`INSERT INTO processes (id, name, command, cwd, env, ports, restart_policy, max_restarts, status, pid, exit_code, restarts, started_at, updated_at, log_path, note, thread, terminal)
      VALUES (${id}, ${spec.name}, ${spec.command}, ${spec.cwd}, ${JSON.stringify(spec.env)}, ${JSON.stringify(spec.ports)},
        ${spec.restart.policy}, ${spec.restart.maxRestarts}, 'running', NULL, NULL, 0, ${at}, ${at}, ${log}, NULL, ${spec.thread}, ${spec.terminal ? 1 : 0})
      ON CONFLICT (name) DO NOTHING
      RETURNING ${literal(sql)}`)

  /** Reuses a dead record for a new run with the spec the caller just gave. */
  const reuse = (spec: StoredSpec, log: string, at: number) =>
    written(sql`UPDATE processes
      SET command = ${spec.command}, cwd = ${spec.cwd}, thread = ${spec.thread}, env = ${JSON.stringify(spec.env)}, ports = ${JSON.stringify(spec.ports)},
        restart_policy = ${spec.restart.policy}, max_restarts = ${spec.restart.maxRestarts}, terminal = ${spec.terminal ? 1 : 0},
        status = 'running', pid = NULL, exit_code = NULL, restarts = 0, started_at = ${at}, updated_at = ${at}, log_path = ${log}, note = NULL
      WHERE name = ${spec.name}
      RETURNING ${literal(sql)}`)

  const markRunning = (name: string, pid: number, at: number) =>
    written(sql`UPDATE processes SET status = 'running', pid = ${pid}, exit_code = NULL, note = NULL, started_at = ${at}, updated_at = ${at}
      WHERE name = ${name} RETURNING ${literal(sql)}`)

  const markRestarting = (name: string, restarts: number, at: number) =>
    written(sql`UPDATE processes SET restarts = ${restarts}, status = 'running', pid = NULL, exit_code = NULL, updated_at = ${at}, note = NULL
      WHERE name = ${name} RETURNING ${literal(sql)}`)

  const markFinished = (name: string, status: ProcessStatus, exitCode: number | null, note: string, at: number) =>
    written(sql`UPDATE processes SET status = ${status}, exit_code = ${exitCode}, note = ${note}, updated_at = ${at}
      WHERE name = ${name} RETURNING ${literal(sql)}`)

  const markStopped = (name: string, note: string, at: number) =>
    written(sql`UPDATE processes SET status = 'stopped', note = ${note}, updated_at = ${at} WHERE name = ${name} RETURNING ${literal(sql)}`)

  return {
    list: () =>
      all(
        sql`SELECT ${literal(sql)} FROM processes
          ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'orphaned' THEN 1 ELSE 2 END, name ASC`,
      ),
    find,
    insert,
    reuse,
    markRunning,
    markRestarting,
    markFinished,
    markStopped,
    count: () => count(sql`SELECT COUNT(*) AS total FROM processes`),
    countRunning: () => count(sql`SELECT COUNT(*) AS total FROM processes WHERE status IN ('running', 'orphaned')`),
  }
}

export type Registry = ReturnType<typeof makeRegistry>
