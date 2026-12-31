import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { invoke } from '@notrecode/kernel/kernel-service'
import { SharedPanels, sharePanel } from '@notrecode/runtime-contracts/shared-panels'
import { followThreadPurge } from '@notrecode/runtime-contracts/thread-purge'
import type { Migration } from '@notrecode/storage'
import { Array, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { artifactsGet, artifactsPut, ArtifactStorageFailure } from './contracts.ts'
import { pageErrorHearing } from './page-errors-notice.ts'
import { makePageErrors, pageErrorContributions } from './page-errors.ts'

/**
 * Pages that keep what people set on them. A stored HTML page that names itself with a `notre-page` tag is noted here
 * under that name, per thread, and shared as a panel of the kind `page`: the values belong to the name, so they stay when
 * a new version of the page is stored.
 */

const pageKind = 'page'

/** Which artifact is which page of a thread. `version` counts per thread; the highest one of a page is its newest. */
export const artifactPagesMigration: Migration = {
  id: '005-artifact-pages',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.asVoid(
      Effect.all([
        sql`CREATE TABLE artifact_page (
          thread TEXT NOT NULL,
          artifact TEXT NOT NULL,
          page TEXT NOT NULL,
          version INTEGER NOT NULL,
          PRIMARY KEY (thread, artifact)
        )`,
        sql`CREATE INDEX artifact_page_by_page ON artifact_page (thread, page, version)`,
        sql`CREATE TABLE artifact_page_purging (thread TEXT NOT NULL PRIMARY KEY)`,
      ]),
    ),
  ),
}

const maxNameLength = 80
const PageName = Schema.String.check(Schema.isBetweenLength(1, maxNameLength), Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u))
const isPageName = Schema.is(PageName)

const decodeCurrent = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ page: PageName, version: Schema.Int, newest: Schema.Int })))
const decodeThreadPages = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ artifact: Schema.String, page: PageName })))
const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread: Schema.String })))

const failureOf = (cause: { readonly message: string }) =>
  new ArtifactStorageFailure({
    message: `the names of a thread's pages could not be read or written: ${cause.message}`,
    hint: 'check that the SQLite database file is writable and not locked by another process, then retry',
  })

interface PageToBind {
  readonly thread: string
  readonly artifact: string
  /** The name in the page's tag. */
  readonly asked: string
  /** The tag says this is a changed version of the page with that name. */
  readonly continues: boolean
}

/** The name a page gets. A name already used by another page is never shared by accident: the page gets the next free one. */
const nameFor = (rows: ReadonlyArray<{ readonly artifact: string; readonly page: string }>, input: PageToBind) => {
  const existing = rows.find(row => row.artifact === input.artifact)
  if (existing !== undefined) return { page: existing.page, how: 'same' as const }

  const names = new Set(rows.map(row => row.page))
  if (!names.has(input.asked)) return { page: input.asked, how: input.continues ? ('nothing-to-continue' as const) : ('first' as const) }
  if (input.continues) return { page: input.asked, how: 'continued' as const }

  const numbered = (count: number) => {
    const suffix = `-${count}`
    return `${input.asked.slice(0, maxNameLength - suffix.length).replace(/-+$/u, '')}${suffix}`
  }
  let next = 2
  while (names.has(numbered(next))) next += 1
  return { page: numbered(next), how: 'separate' as const }
}

export const makeArtifactPages = (sql: SqlClient.SqlClient) => {
  /**
   * Names a page and makes it the newest of its name, in one transaction that starts as a writer (`BEGIN IMMEDIATE`): two
   * pages stored at once, also by two processes, never take one name.
   */
  const bind = Effect.fn('artifacts bind page')(
    function* (input: PageToBind) {
      const rows = yield* Effect.flatMap(sql`SELECT artifact, page FROM artifact_page WHERE thread = ${input.thread}`, decodeThreadPages)
      const named = nameFor(rows, input)
      yield* sql`INSERT INTO artifact_page (thread, artifact, page, version)
        SELECT ${input.thread}, ${input.artifact}, ${named.page}, COALESCE(MAX(version), 0) + 1 FROM artifact_page WHERE thread = ${input.thread}
        ON CONFLICT (thread, artifact) DO UPDATE SET page = excluded.page, version = excluded.version`

      return named
    },
    sql.withTransaction,
    Effect.mapError(failureOf),
  )

  /** The page an artifact is in a thread, and whether it is the newest version of it. */
  const pageOf = Effect.fn('artifacts page of')(function* (input: { readonly thread: string; readonly artifact: string }) {
    const row = (yield* Effect.flatMap(
      sql`SELECT page, version,
          (SELECT MAX(version) FROM artifact_page AS other WHERE other.thread = current.thread AND other.page = current.page) AS newest
        FROM artifact_page AS current
        WHERE current.thread = ${input.thread} AND current.artifact = ${input.artifact}`,
      decodeCurrent,
    ))[0]

    return row === undefined ? undefined : { page: row.page, newest: row.version === row.newest }
  }, Effect.mapError(failureOf))

  /** Notes the threads a deletion is about to start on, so a deletion that stops half way is not forgotten. */
  const purging = Effect.fn('artifacts pages purging')(function* (threads: ReadonlyArray<string>) {
    if (!Array.isReadonlyArrayNonEmpty(threads)) return
    yield* sql`INSERT INTO artifact_page_purging ${sql.insert(Array.map(threads, thread => ({ thread })))} ON CONFLICT (thread) DO NOTHING`
  }, Effect.mapError(failureOf))

  /** Forgets that a thread's deletion was asked for: its pages are gone, or the thread stayed. */
  const settled = Effect.fn('artifacts pages settled')(function* (threads: ReadonlyArray<string>) {
    if (!Array.isReadonlyArrayNonEmpty(threads)) return
    yield* sql`DELETE FROM artifact_page_purging WHERE ${sql.in('thread', threads)}`
  }, Effect.mapError(failureOf))

  /** The threads whose deletion never said how it ended. */
  // whole-table-read: it holds only the threads whose purge has not finished, and each of them is asked for
  const unsettled = sql`SELECT thread FROM artifact_page_purging ORDER BY thread`.pipe(
    Effect.flatMap(decodeThreads),
    Effect.map(rows => rows.map(row => row.thread)),
    Effect.mapError(failureOf),
    Effect.withSpan('artifacts pages unsettled'),
  )

  /** Removes the page names of threads deleted for good, their notes and what their pages reported. */
  const remove = Effect.fn('artifacts pages remove')(
    function* (threads: ReadonlyArray<string>) {
      if (!Array.isReadonlyArrayNonEmpty(threads)) return
      yield* sql`DELETE FROM artifact_page WHERE ${sql.in('thread', threads)}`
      yield* sql`DELETE FROM artifact_page_purging WHERE ${sql.in('thread', threads)}`
      yield* sql`DELETE FROM artifact_page_errors WHERE ${sql.in('thread', threads)}`
    },
    sql.withTransaction,
    Effect.mapError(failureOf),
  )

  return { bind, pageOf, purging, settled, unsettled, remove }
}

const invalidNameNotice =
  'Changes on this page are not saved: its name in the notre-page tag must be 1 to 80 lower-case letters, digits and hyphens, and start with a letter or digit. Store it again with such a name.'
const noThreadNotice = 'Changes on this page are not saved: the call names no thread. Store it again with `thread`.'
const bindingFailedNotice = 'Changes on this page are not saved: the server could not note the page. Store it again to retry.'

const separateNotice = (asked: string, page: string) =>
  `This thread already has a page named "${asked}", so this one is named "${page}" and starts with no saved values. When you change this page later, write content="${page}" data-continues. If it is the changed version of "${asked}" instead, store it again with content="${asked}" data-continues: the values of "${asked}" are as they were.`

const nothingToContinueNotice = (asked: string) => `This thread has no page named "${asked}" to go on from, so this one starts with no saved values.`

const alreadyKnownNotice = (page: string) =>
  `This page is already stored in this thread under the name "${page}". When you change it later, write content="${page}" data-continues.`

const isPage = (stored: { readonly mediaType: string; readonly name: string | null }) => {
  const type = (stored.mediaType.split(';')[0] ?? '').trim().toLowerCase()
  return type === 'text/html' || (stored.name ?? '').toLowerCase().endsWith('.html')
}

const binder: Participant = { id: 'artifacts:pages', kind: 'service' }

/** Reads the stored bytes through `artifacts.get`, never the put input, and parses the tag only when its text names one. */
const pageTagOfStored = Effect.fn('artifacts read page tag')(function* (id: string) {
  // 200,000 characters is what the card draws (`render-card.ts` `maxChars`), so the server reads the same prefix.
  const { text } = yield* invoke(artifactsGet, { id, include: 'text', maxChars: 200_000 }).pipe(
    withInvocation({ participant: binder, scope: {}, correlationId: 'artifacts:pages' }),
  )
  if (text === null || !/notre-page/iu.test(text)) return undefined
  // Imported lazily: only a page with a tag needs the HTML parser.
  const { pageTagOf } = yield* Effect.tryPromise(() => import('./page-tag.ts'))
  return yield* Effect.try(() => pageTagOf(text))
})

/** What the artifacts plugin adds for its pages: their names on every put, the panel they share, and their removal. */
export const artifactPages = Effect.fn('artifacts pages setup')(function* (
  catalog: {
    readonly get: (id: string) => Effect.Effect<{ readonly thread: string | null } | undefined, ArtifactStorageFailure>
  },
  options: {
    /** `agentHearsPageErrors`: the agent hears of a page's reports at its next step; off, nothing is contributed. */
    readonly hearsPageErrors: boolean
  },
) {
  const sql = yield* SqlClient.SqlClient
  const store = makeArtifactPages(sql)
  const pageErrors = makePageErrors(sql)
  const purge = followThreadPurge({ plugin: 'artifacts', kept: 'names of pages', operations: { purge: 'threads.delete', read: 'threads.get' }, notes: store })
  yield* purge.resume

  /** Notes the page a put stored, and answers what its author should know. */
  const noteOf = Effect.fn('artifacts note page')(function* (input: { readonly artifact: string; readonly thread: string | undefined }) {
    const tag = yield* pageTagOfStored(input.artifact)
    if (tag === undefined) return undefined
    if (!isPageName(tag.name)) return invalidNameNotice
    const { thread } = input
    if (thread === undefined) return noThreadNotice

    // Not interruptible: once the page is noted, the open ones must hear that a newer version is there.
    const named = yield* Effect.uninterruptible(
      Effect.tap(store.bind({ thread, artifact: input.artifact, asked: tag.name, continues: tag.continues }), () =>
        SharedPanels.refresh({ thread, kind: pageKind }),
      ),
    )

    if (named.how === 'separate') return separateNotice(tag.name, named.page)
    if (named.how === 'nothing-to-continue') return nothingToContinueNotice(tag.name)
    if (named.how === 'same' && named.page !== tag.name) return alreadyKnownNotice(named.page)
    return undefined
  })

  return [
    contribute(artifactsPut).finalize({
      name: 'pages',
      map: (stored, input) =>
        Effect.gen(function* () {
          if (!isPage(stored)) return stored
          const thread = (yield* CurrentInvocation).scope.thread ?? input.thread
          const notice = yield* noteOf({ artifact: stored.id, thread }).pipe(
            // The file is stored: a page that could not be noted must not fail the put.
            Effect.catch(error =>
              Effect.as(Effect.logWarning(`artifacts: could not note page ${stored.id} on thread ${thread ?? 'none'} (${error._tag})`), bindingFailedNotice),
            ),
          )

          return notice === undefined ? stored : { ...stored, notice }
        }),
    }),
    ...sharePanel({
      kind: pageKind,
      plugin: 'artifacts',
      // Each person keeps their own value on a page (a vote, a name): `notre.state` writes it as `me/<name>`.
      personal: true,
      // A page is a thread's: one named for a project or the installation stands for nothing.
      resolve: ({ thread, id }) =>
        thread === undefined
          ? Effect.undefined
          : Effect.map(store.pageOf({ thread, artifact: id }), found => {
              if (found === undefined) return undefined
              return found.newest ? { panel: found.page } : { panel: found.page, closed: 'A newer version of this page is below' }
            }),
    }),
    ...pageErrorContributions(pageErrors, store.pageOf, catalog.get),
    ...(options.hearsPageErrors ? pageErrorHearing(pageErrors) : []),
    purge.contribution,
  ]
})
