import { migrate } from '@notrecode/storage'
import type { Migration } from '@notrecode/storage'
import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect'
import type { SqlError } from 'effect/sql'
import { SqlClient } from 'effect/sql'
import { ForgeHost } from '../../domain/forge-repository.ts'
import { pullRequestTargetKey, RepositorySlug } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { PullRequestNumber } from '../../domain/pull-request.ts'
import { PullRequestLinkSource, PullRequestSnapshot, ThreadId } from '../../domain/thread-pull-request-link.ts'
import type { ThreadPullRequestLink } from '../../domain/thread-pull-request-link.ts'

export const PR_COCKPIT_STORAGE_PLUGIN = 'pr-cockpit'

/** The store's tables, forward-only: never edit or rename an applied migration, add the next one. */
export const threadPullRequestLinkMigrations: ReadonlyArray<Migration> = [
  {
    id: '001-thread-pull-requests',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(
        [
          `CREATE TABLE pr_cockpit_thread_pull_requests (
            thread_id TEXT NOT NULL,
            pull_request_key TEXT NOT NULL,
            host TEXT NOT NULL,
            repository TEXT NOT NULL,
            number INTEGER NOT NULL,
            url TEXT NOT NULL,
            source TEXT NOT NULL CHECK (source IN ('manual', 'branch')),
            linked_at INTEGER NOT NULL,
            dismissed_at INTEGER,
            snapshot TEXT,
            PRIMARY KEY (thread_id, pull_request_key)
          )`,
          `CREATE INDEX pr_cockpit_thread_pull_requests_by_pull_request ON pr_cockpit_thread_pull_requests (pull_request_key)`,
        ],
        statement => sql.unsafe(statement),
        { discard: true },
      ),
    ),
  },
]

export class ThreadLinkStorageFailed extends Schema.TaggedError<ThreadLinkStorageFailed, { readonly brand: unique symbol }>()('ThreadLinkStorageFailed', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Check the NOTREcode installation database with `notre status`, then retry.'))),
}) {}

class ThreadLinkVanished extends Schema.TaggedError<ThreadLinkVanished, { readonly brand: unique symbol }>()('ThreadLinkVanished', {
  message: Schema.String,
  hint: Schema.String,
}) {}

interface NewThreadPullRequestLink {
  readonly threadId: ThreadId
  readonly pullRequest: PullRequestTarget
  readonly url: string
  readonly linkedAt: DateTime.Utc
}

type ManualLinkOutcome =
  | { readonly _tag: 'Created'; readonly link: ThreadPullRequestLink }
  | { readonly _tag: 'Revived'; readonly link: ThreadPullRequestLink }
  | { readonly _tag: 'AlreadyLinked'; readonly link: ThreadPullRequestLink }

export interface ThreadPullRequestLinkStoreShape {
  readonly listThreadLinks: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<ThreadPullRequestLink>, ThreadLinkStorageFailed>
  readonly listPullRequestLinks: (pullRequest: PullRequestTarget) => Effect.Effect<ReadonlyArray<ThreadPullRequestLink>, ThreadLinkStorageFailed>
  readonly listAllLinks: Effect.Effect<ReadonlyArray<ThreadPullRequestLink>, ThreadLinkStorageFailed>
  readonly linkManually: (link: NewThreadPullRequestLink) => Effect.Effect<ManualLinkOutcome, ThreadLinkStorageFailed>
  readonly linkFromBranch: (link: NewThreadPullRequestLink) => Effect.Effect<boolean, ThreadLinkStorageFailed>
  readonly unlink: (threadId: ThreadId, pullRequest: PullRequestTarget) => Effect.Effect<Option.Option<PullRequestLinkSource>, ThreadLinkStorageFailed>
  readonly saveSnapshot: (pullRequest: PullRequestTarget, snapshot: PullRequestSnapshot) => Effect.Effect<ReadonlyArray<ThreadId>, ThreadLinkStorageFailed>
  readonly deleteThreadLinks: (threadId: ThreadId) => Effect.Effect<boolean, ThreadLinkStorageFailed>
  readonly linkedThreadIds: Effect.Effect<ReadonlyArray<ThreadId>, ThreadLinkStorageFailed>
}

export class ThreadPullRequestLinkStore extends Context.Service<ThreadPullRequestLinkStore, ThreadPullRequestLinkStoreShape>()(
  'pr-cockpit/server/thread-links/ThreadPullRequestLinkStore',
) {}

const LinkRow = Schema.Struct({
  thread_id: ThreadId,
  host: ForgeHost,
  repository: RepositorySlug,
  number: PullRequestNumber,
  url: Schema.String,
  source: PullRequestLinkSource,
  linked_at: Schema.DateTimeUtcFromMillis,
  dismissed_at: Schema.NullOr(Schema.Int),
  snapshot: Schema.NullOr(Schema.fromJsonString(PullRequestSnapshot)),
})
type LinkRow = typeof LinkRow.Type

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(LinkRow))

const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(PullRequestSnapshot))

const decodeThreadIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread_id: ThreadId })))

const linkOfRow = (row: LinkRow): ThreadPullRequestLink => ({
  threadId: row.thread_id,
  pullRequest: { host: row.host, repository: row.repository, number: row.number },
  url: row.url,
  source: row.source,
  linkedAt: row.linked_at,
  snapshot: row.snapshot,
})

const storageFailed = (error: SqlError.SqlError | Schema.SchemaError) =>
  new ThreadLinkStorageFailed({ message: `PR Cockpit thread links unreadable: ${error.message}` })

const guard = <A>(effect: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError>): Effect.Effect<A, ThreadLinkStorageFailed> =>
  Effect.mapError(effect, storageFailed)

export const makeSqlThreadPullRequestLinkStore: Effect.Effect<ThreadPullRequestLinkStoreShape, never, SqlClient.SqlClient> = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  const findRow = (threadId: ThreadId, pullRequest: PullRequestTarget) =>
    Effect.map(
      Effect.flatMap(
        sql`SELECT * FROM pr_cockpit_thread_pull_requests WHERE thread_id = ${threadId} AND pull_request_key = ${pullRequestTargetKey(pullRequest)}`,
        decodeRows,
      ),
      rows => Option.fromUndefinedOr(rows[0]),
    )

  const insert = (link: NewThreadPullRequestLink, source: PullRequestLinkSource) =>
    sql`INSERT INTO pr_cockpit_thread_pull_requests (thread_id, pull_request_key, host, repository, number, url, source, linked_at)
      VALUES (${link.threadId}, ${pullRequestTargetKey(link.pullRequest)}, ${link.pullRequest.host}, ${link.pullRequest.repository}, ${link.pullRequest.number},
        ${link.url}, ${source}, ${link.linkedAt.epochMilliseconds})`

  const requireRow = (threadId: ThreadId, pullRequest: PullRequestTarget) =>
    Effect.flatMap(findRow(threadId, pullRequest), row =>
      Option.match(row, {
        onNone: () =>
          Effect.die(
            new ThreadLinkVanished({
              message: `PR Cockpit thread link vanished inside its transaction: ${threadId} ${pullRequestTargetKey(pullRequest)}`,
              hint: 'Reload the panel and try again; if it keeps failing, restart NOTREcode.',
            }),
          ),
        onSome: found => Effect.succeed(linkOfRow(found)),
      }),
    )

  const linkManually = (link: NewThreadPullRequestLink) =>
    guard(
      sql.withTransaction(
        Effect.gen(function* () {
          const existing = yield* findRow(link.threadId, link.pullRequest)
          if (Option.isNone(existing)) {
            yield* insert(link, 'manual')
            const created: ManualLinkOutcome = { _tag: 'Created', link: yield* requireRow(link.threadId, link.pullRequest) }
            return created
          }
          if (existing.value.dismissed_at === null) {
            const already: ManualLinkOutcome = { _tag: 'AlreadyLinked', link: linkOfRow(existing.value) }
            return already
          }
          yield* sql`UPDATE pr_cockpit_thread_pull_requests SET source = 'manual', dismissed_at = NULL, linked_at = ${link.linkedAt.epochMilliseconds}
            WHERE thread_id = ${link.threadId} AND pull_request_key = ${pullRequestTargetKey(link.pullRequest)}`
          const revived: ManualLinkOutcome = { _tag: 'Revived', link: yield* requireRow(link.threadId, link.pullRequest) }

          return revived
        }),
      ),
    ).pipe(Effect.withSpan('thread pull request link manually'))

  const linkFromBranch = (link: NewThreadPullRequestLink) =>
    guard(
      sql.withTransaction(
        Effect.gen(function* () {
          if (Option.isSome(yield* findRow(link.threadId, link.pullRequest))) {
            return false
          }
          yield* insert(link, 'branch')

          return true
        }),
      ),
    ).pipe(Effect.withSpan('thread pull request link from branch'))

  const unlink = (threadId: ThreadId, pullRequest: PullRequestTarget) =>
    guard(
      sql.withTransaction(
        Effect.gen(function* () {
          const existing = yield* findRow(threadId, pullRequest)
          if (Option.isNone(existing) || existing.value.dismissed_at !== null) {
            return Option.none<PullRequestLinkSource>()
          }
          const key = pullRequestTargetKey(pullRequest)
          if (existing.value.source === 'manual') {
            yield* sql`DELETE FROM pr_cockpit_thread_pull_requests WHERE thread_id = ${threadId} AND pull_request_key = ${key}`
          } else {
            const dismissedAt = yield* DateTime.now
            yield* sql`UPDATE pr_cockpit_thread_pull_requests SET dismissed_at = ${dismissedAt.epochMilliseconds} WHERE thread_id = ${threadId} AND pull_request_key = ${key}`
          }

          return Option.some(existing.value.source)
        }),
      ),
    ).pipe(Effect.withSpan('thread pull request unlink'))

  const saveSnapshot = (pullRequest: PullRequestTarget, snapshot: PullRequestSnapshot) =>
    guard(
      Effect.gen(function* () {
        const key = pullRequestTargetKey(pullRequest)
        const text = yield* encodeSnapshot(snapshot)
        const touched = yield* decodeThreadIds(yield* sql`SELECT DISTINCT thread_id FROM pr_cockpit_thread_pull_requests WHERE pull_request_key = ${key}`)
        yield* sql`UPDATE pr_cockpit_thread_pull_requests SET snapshot = ${text} WHERE pull_request_key = ${key}`

        return touched.map(row => row.thread_id)
      }),
    ).pipe(Effect.withSpan('thread pull request snapshot save'))

  const deleteThreadLinks = (threadId: ThreadId) =>
    guard(
      Effect.gen(function* () {
        const known = yield* sql`SELECT 1 FROM pr_cockpit_thread_pull_requests WHERE thread_id = ${threadId} LIMIT 1`
        yield* sql`DELETE FROM pr_cockpit_thread_pull_requests WHERE thread_id = ${threadId}`

        return known.length > 0
      }),
    ).pipe(Effect.withSpan('thread pull request links delete'))

  return ThreadPullRequestLinkStore.of({
    listThreadLinks: threadId =>
      guard(
        Effect.flatMap(
          sql`SELECT * FROM pr_cockpit_thread_pull_requests WHERE thread_id = ${threadId} AND dismissed_at IS NULL ORDER BY linked_at, rowid`,
          decodeRows,
        ),
      ).pipe(Effect.map(rows => rows.map(linkOfRow))),
    listPullRequestLinks: pullRequest =>
      guard(
        Effect.flatMap(
          sql`SELECT * FROM pr_cockpit_thread_pull_requests WHERE pull_request_key = ${pullRequestTargetKey(pullRequest)} AND dismissed_at IS NULL
            ORDER BY linked_at DESC, rowid DESC`,
          decodeRows,
        ),
      ).pipe(
        Effect.map(rows => rows.map(linkOfRow)),
        Effect.withSpan('thread pull request links list'),
      ),
    listAllLinks: guard(
      // whole-table-read: the badge snapshot and branch sweep both need active links across every thread.
      Effect.flatMap(sql`SELECT * FROM pr_cockpit_thread_pull_requests WHERE dismissed_at IS NULL ORDER BY thread_id, linked_at, rowid`, decodeRows),
    ).pipe(Effect.map(rows => rows.map(linkOfRow))),
    linkManually,
    linkFromBranch,
    unlink,
    saveSnapshot,
    deleteThreadLinks,
    // whole-table-read: startup reconciliation needs every linked thread id, including dismissed links, to forget deleted threads.
    linkedThreadIds: guard(Effect.flatMap(sql`SELECT DISTINCT thread_id FROM pr_cockpit_thread_pull_requests ORDER BY thread_id`, decodeThreadIds)).pipe(
      Effect.map(rows => rows.map(row => row.thread_id)),
    ),
  })
})

export const layerSqlThreadPullRequestLinkStore = Layer.effect(
  ThreadPullRequestLinkStore,
  Effect.andThen(migrate({ plugin: PR_COCKPIT_STORAGE_PLUGIN, migrations: threadPullRequestLinkMigrations }), makeSqlThreadPullRequestLinkStore),
)
