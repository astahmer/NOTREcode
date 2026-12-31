import type { Migration } from '@notrecode/storage'
import { Effect, Option, Schedule, Schema } from 'effect'
import { SqlClient, SqlError } from 'effect/sql'
import { type Workspace, WorkspaceExists, WorkspaceNotFound, type WorkspaceRepo, WorkspaceStorageFailure } from './contracts.ts'
import type { RecipeDefinition } from './recipe.ts'

/**
 * The ledger key these tables were created under while the plugin was `workspace-jj`: an installation that already has
 * them must not run their `CREATE TABLE` again, so the key outlives the rename.
 */
export const migrationLedger = 'workspace-jj'

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-jj-workspaces',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE jj_workspaces (
            thread_id TEXT PRIMARY KEY,
            project TEXT NOT NULL,
            name TEXT NOT NULL,
            path TEXT NOT NULL UNIQUE,
            base TEXT NOT NULL,
            created_at INTEGER NOT NULL
          )`,
          sql`CREATE INDEX jj_workspaces_by_project ON jj_workspaces (project)`,
        ]),
      ),
    ),
  },
  {
    id: '002-jj-workspace-recipes',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE jj_workspace_recipes (
          thread_id TEXT PRIMARY KEY,
          project TEXT NOT NULL,
          slot INTEGER NOT NULL,
          definition TEXT NOT NULL,
          files TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE (project, slot)
        )`,
      ),
    ),
  },
  {
    // Multi-repo projects: what the workspace branches, one row per member repository. A single-repo workspace keeps
    // zero rows and pays no query: the parent row's own fields describe it.
    id: '003-jj-workspace-repos',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE jj_workspaces ADD COLUMN vcs TEXT NOT NULL DEFAULT 'jj'`,
          sql`CREATE TABLE jj_workspace_repos (
            thread_id TEXT NOT NULL,
            name TEXT NOT NULL,
            project TEXT NOT NULL,
            path TEXT NOT NULL,
            vcs TEXT NOT NULL,
            base TEXT NOT NULL,
            role TEXT NOT NULL,
            PRIMARY KEY (thread_id, name)
          )`,
        ]),
      ),
    ),
  },
  {
    // What a copy rule matched and a secret deny-list kept out: a workspace provisioned before this column existed
    // withheld nothing, so the default is an empty list.
    id: '004-jj-workspace-recipe-withheld',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`ALTER TABLE jj_workspace_recipes ADD COLUMN withheld TEXT NOT NULL DEFAULT '[]'`),
    ),
  },
  {
    // Where new threads in a project work (`workspaces.startDefault`): one row per project a person chose for.
    id: '005-jj-start-defaults',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE jj_start_defaults (
          project TEXT PRIMARY KEY,
          mode TEXT NOT NULL,
          base TEXT,
          updated_at INTEGER NOT NULL
        )`,
      ),
    ),
  },
  {
    // The projects whose thread workspaces land on their own once ready: a row only for a project someone turned on.
    id: '006-jj-auto-land',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE jj_auto_land (project TEXT PRIMARY KEY, updated_at INTEGER NOT NULL)`),
    ),
  },
  {
    // The revision an agent's message was written against, under the key the message carries (`workspace.anchor`).
    id: '007-jj-message-anchors',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE jj_message_anchors (
          key TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          change_id TEXT NOT NULL,
          commit_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        ) WITHOUT ROWID`,
      ),
    ),
  },
  {
    // Folders made ahead of the threads that will use them (`pool-store.ts`). Never in `jj_workspaces`: no thread has one yet.
    id: '008-jj-workspace-pool',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE jj_workspace_pool (
          name TEXT PRIMARY KEY,
          project TEXT NOT NULL,
          path TEXT NOT NULL UNIQUE,
          commit_id TEXT NOT NULL,
          state TEXT NOT NULL,
          thread_id TEXT UNIQUE,
          created_at INTEGER NOT NULL,
          taken_at INTEGER
        )`,
      ),
    ),
  },
]

const WorkspaceRow = Schema.Struct({
  thread_id: Schema.String,
  project: Schema.String,
  name: Schema.String,
  path: Schema.String,
  base: Schema.String,
  vcs: Schema.String,
  created_at: Schema.Number,
})

const RepoRow = Schema.Struct({
  name: Schema.String,
  project: Schema.String,
  path: Schema.String,
  vcs: Schema.String,
  base: Schema.String,
  role: Schema.String,
})

const decodeWorkspaces = Schema.decodeUnknownEffect(Schema.Array(WorkspaceRow))
const decodeRepos = Schema.decodeUnknownEffect(Schema.Array(RepoRow))

const decodeAnchors = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ change_id: Schema.String, commit_id: Schema.String })))

const decodeAutoLand = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ project: Schema.String })))

const toWorkspace = (row: typeof WorkspaceRow.Type): Workspace => ({
  thread: row.thread_id,
  project: row.project,
  name: row.name,
  path: row.path,
  base: row.base,
  vcs: row.vcs === 'git' ? 'git' : row.vcs === 'multi' ? 'multi' : 'jj',
  createdAt: row.created_at,
  repos: [],
})

const toRepo = (row: typeof RepoRow.Type): WorkspaceRepo => ({
  name: row.name,
  project: row.project,
  path: row.path,
  vcs: row.vcs === 'git' ? 'git' : 'jj',
  base: row.base,
  role: row.role === 'submodule' ? 'submodule' : 'member',
})

const storageFailure = (cause: { readonly message: string }) =>
  new WorkspaceStorageFailure({
    message: `workspace storage failed: ${cause.message}`,
    hint: 'Check that the database file is writable and not held by another process, then retry.',
  })

const failStorage = (cause: { readonly message: string }) => Effect.fail(storageFailure(cause))

/**
 * A server that boots beside the one serving migrates in one transaction, and an index build there held the write lock
 * for 20 s, past each attempt's 5 s busy timeout: a create retries until a minute has passed rather than failing the
 * delegation that asked for the workspace.
 */
const busyRetry = Schedule.min([Schedule.exponential('100 millis'), Schedule.spaced('2 seconds')]).pipe(Schedule.upTo({ duration: '1 minute' }))

const isBusy = (error: { readonly _tag: string }) => error instanceof SqlError.SqlError && error.reason._tag === 'LockTimeoutError'

/** What every table of this plugin does with a held write lock and a failed statement. */
export class Statements {
  static readonly failure = storageFailure

  /** Runs one statement again while another connection holds the write lock. */
  static waitForLock<A, R>(statement: Effect.Effect<A, SqlError.SqlError, R>) {
    return statement.pipe(Effect.retry({ while: isBusy, schedule: busyRetry }))
  }
}

const notFound = (thread: string) =>
  new WorkspaceNotFound({ thread, hint: 'Create one with `workspaces.create`, or check the thread id with `workspaces.list`.' })

/** SQL for the workspace records. Errors are the contract's: storage and row-shape failures become `WorkspaceStorageFailure`. */
export const makeStore = (sql: SqlClient.SqlClient) => {
  const fields = sql.literal('thread_id, project, name, path, base, vcs, created_at')
  const repoFields = sql.literal('name, project, path, vcs, base, role')

  const workspaces = (query: Effect.Effect<ReadonlyArray<unknown>, { readonly message: string }>) =>
    query.pipe(
      Effect.flatMap(decodeWorkspaces),
      Effect.mapError(storageFailure),
      Effect.map(rows => rows.map(toWorkspace)),
    )

  const find = (thread: string) =>
    workspaces(sql`SELECT ${fields} FROM jj_workspaces WHERE thread_id = ${thread}`).pipe(Effect.map(rows => Option.fromIterable(rows)))

  return {
    /**
     * Records a workspace and, for a multi-repo project, its member repositories in the same transaction. The thread and
     * the directory are unique: a second create for the same thread, or the same directory for another thread, is a
     * `WorkspaceExists` rather than an overwrite.
     */
    insert: (workspace: Workspace) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const inserted = yield* sql`INSERT INTO jj_workspaces (thread_id, project, name, path, base, vcs, created_at)
              VALUES (${workspace.thread}, ${workspace.project}, ${workspace.name}, ${workspace.path}, ${workspace.base}, ${workspace.vcs}, ${workspace.createdAt})
              ON CONFLICT DO NOTHING
              RETURNING ${fields}`.pipe(
              Effect.flatMap(rows => Effect.mapError(decodeWorkspaces(rows), storageFailure)),
              Effect.map(rows => rows.map(toWorkspace)),
            )
            const [stored] = inserted
            if (stored === undefined)
              return yield* new WorkspaceExists({
                thread: workspace.thread,
                path: workspace.path,
                hint: 'A workspace for this thread, or one at this folder, is already recorded. `workspaces.get` / `workspaces.list` show it; `workspaces.remove` frees the thread.',
              })
            yield* Effect.forEach(
              workspace.repos,
              repo =>
                sql`INSERT INTO jj_workspace_repos (thread_id, name, project, path, vcs, base, role)
                VALUES (${workspace.thread}, ${repo.name}, ${repo.project}, ${repo.path}, ${repo.vcs}, ${repo.base}, ${repo.role})`,
              { discard: true },
            )

            return { ...stored, repos: workspace.repos }
          }),
        )
        .pipe(Effect.retry({ while: isBusy, schedule: busyRetry }), Effect.catchTag('SqlError', failStorage)),

    find,

    get: (thread: string) => Effect.flatMap(find(thread), Option.match({ onNone: () => Effect.fail(notFound(thread)), onSome: Effect.succeed })),

    /** The member repositories of a multi-repo workspace, oldest name first. A single-repo workspace has none. */
    repos: (thread: string) =>
      sql`SELECT ${repoFields} FROM jj_workspace_repos WHERE thread_id = ${thread} ORDER BY name ASC`.pipe(
        Effect.flatMap(decodeRepos),
        Effect.mapError(storageFailure),
        Effect.map(rows => rows.map(toRepo)),
      ),

    isThreadFolder: (target: string) =>
      sql`SELECT 1 FROM jj_workspaces WHERE path = ${target}`.pipe(
        Effect.map(rows => rows.length > 0),
        Effect.mapError(storageFailure),
      ),

    // An unfiltered list returns every workspace in creation order, including ties in insertion order.
    // Project lists use jj_workspaces_by_project. Single-folder checks use the unique path index above.
    list: (project: string | undefined) =>
      workspaces(
        project === undefined
          ? sql`SELECT ${fields} FROM jj_workspaces ORDER BY created_at ASC, rowid ASC`
          : sql`SELECT ${fields} FROM jj_workspaces WHERE project = ${project} ORDER BY created_at ASC, rowid ASC`,
      ),

    /** The projects that land each thread workspace on their own once it is ready. */
    autoLand: () =>
      sql`SELECT project FROM jj_auto_land`.pipe(
        Effect.flatMap(decodeAutoLand),
        Effect.mapError(storageFailure),
        Effect.map(rows => new Set(rows.map(row => row.project))),
      ),

    setAutoLand: (input: { readonly project: string; readonly enabled: boolean; readonly at: number }) =>
      (input.enabled
        ? sql`INSERT INTO jj_auto_land (project, updated_at) VALUES (${input.project}, ${input.at}) ON CONFLICT (project) DO UPDATE SET updated_at = excluded.updated_at`
        : sql`DELETE FROM jj_auto_land WHERE project = ${input.project}`
      ).pipe(Effect.catchTag('SqlError', failStorage), Effect.asVoid),

    keepAnchor: (anchor: { readonly key: string; readonly thread: string; readonly changeId: string; readonly commitId: string; readonly at: number }) =>
      sql`INSERT INTO jj_message_anchors (key, thread_id, change_id, commit_id, created_at)
        VALUES (${anchor.key}, ${anchor.thread}, ${anchor.changeId}, ${anchor.commitId}, ${anchor.at})`.pipe(
        Effect.retry({ while: isBusy, schedule: busyRetry }),
        Effect.catchTag('SqlError', failStorage),
        Effect.asVoid,
      ),

    /** The revision kept under a message's key; none while jj has not answered, or when it could not. */
    anchor: (key: string) =>
      sql`SELECT change_id, commit_id FROM jj_message_anchors WHERE key = ${key}`.pipe(
        Effect.flatMap(decodeAnchors),
        Effect.mapError(storageFailure),
        Effect.map(rows => Option.map(Option.fromIterable(rows), row => ({ changeId: row.change_id, commitId: row.commit_id }))),
      ),

    remove: (thread: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM jj_workspace_repos WHERE thread_id = ${thread}`
            yield* sql`DELETE FROM jj_workspaces WHERE thread_id = ${thread}`
          }),
        )
        .pipe(Effect.catchTag('SqlError', failStorage), Effect.asVoid),
  }
}

const RecipeRow = Schema.Struct({
  thread_id: Schema.String,
  project: Schema.String,
  slot: Schema.Number,
  definition: Schema.String,
  files: Schema.String,
  withheld: Schema.String,
  created_at: Schema.Number,
})
type RecipeRow = typeof RecipeRow.Type

const RecipeDefinitionJson = Schema.Struct({
  setup: Schema.Array(Schema.String),
  copy: Schema.Array(Schema.String),
  ports: Schema.Record(Schema.String, Schema.Number),
  env: Schema.Record(Schema.String, Schema.String),
  // A row written before the deny-list existed recorded no opt-in, and withheld nothing.
  allowSecrets: Schema.optional(Schema.Boolean),
})

const decodeRecipes = Schema.decodeUnknownEffect(Schema.Array(RecipeRow))

/** The recipe a workspace was provisioned with, so a later `workspaces.recipe` reports what actually ran. */
export interface StoredRecipe {
  readonly thread: string
  readonly project: string
  readonly slot: number
  readonly definition: RecipeDefinition
  readonly files: ReadonlyArray<string>
  /** Matches the deny-list kept out when this workspace was created. */
  readonly withheld: ReadonlyArray<string>
  readonly createdAt: number
}

const toStoredRecipe = Effect.fn('to stored recipe')(function* (row: RecipeRow): Effect.fn.Return<StoredRecipe, WorkspaceStorageFailure> {
  const stored = yield* Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(RecipeDefinitionJson))(row.definition), storageFailure)
  const files = yield* Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)))(row.files), storageFailure)
  const withheld = yield* Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)))(row.withheld), storageFailure)

  return {
    thread: row.thread_id,
    project: row.project,
    slot: Math.trunc(row.slot),
    definition: { ...stored, allowSecrets: stored.allowSecrets ?? false },
    files,
    withheld,
    createdAt: Math.trunc(row.created_at),
  }
})

/** Recipes for recorded workspaces: the port slot per project and what creation copied. */
export const makeRecipeStore = (sql: SqlClient.SqlClient) => {
  const recipes = (query: Effect.Effect<ReadonlyArray<unknown>, { readonly message: string }>) =>
    Effect.flatMap(
      Effect.mapError(
        Effect.flatMap(query, rows => decodeRecipes(rows)),
        storageFailure,
      ),
      decoded => Effect.forEach(decoded, toStoredRecipe, { concurrency: 'unbounded' }),
    )

  return {
    find: (thread: string) =>
      Effect.map(
        recipes(sql`SELECT thread_id, project, slot, definition, files, withheld, created_at FROM jj_workspace_recipes WHERE thread_id = ${thread}`),
        rows => Option.fromIterable(rows),
      ),
    usedSlots: (project: string) =>
      recipes(sql`SELECT thread_id, project, slot, definition, files, withheld, created_at FROM jj_workspace_recipes WHERE project = ${project}`).pipe(
        Effect.map(rows => rows.map(recipe => recipe.slot)),
      ),
    /** Records a provisioned workspace; a slot another process took at the same time is a storage failure, not a retry. */
    insert: (record: StoredRecipe) =>
      recipes(
        sql`INSERT INTO jj_workspace_recipes (thread_id, project, slot, definition, files, withheld, created_at)
          VALUES (${record.thread}, ${record.project}, ${record.slot}, ${JSON.stringify(record.definition)}, ${JSON.stringify(record.files)}, ${JSON.stringify(record.withheld)}, ${record.createdAt})
          RETURNING thread_id, project, slot, definition, files, withheld, created_at`,
      ).pipe(
        Effect.flatMap(rows => {
          const [stored] = rows
          return stored === undefined
            ? Effect.fail(
                storageFailure({
                  message: `slot ${record.slot} of ${record.project} was taken while provisioning thread ${record.thread}`,
                }),
              )
            : Effect.succeed(stored)
        }),
      ),
    remove: (thread: string) => sql`DELETE FROM jj_workspace_recipes WHERE thread_id = ${thread}`.pipe(Effect.catchTag('SqlError', failStorage), Effect.asVoid),
  }
}

export type RecipeStore = ReturnType<typeof makeRecipeStore>

export type WorkspaceStore = ReturnType<typeof makeStore>
