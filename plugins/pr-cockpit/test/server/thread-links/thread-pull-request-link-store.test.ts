import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { DateTime, Effect, Layer, Option } from 'effect'
import { SqlClient } from 'effect/sql'
import { layerInMemorySqlClient } from '../../support/node-sqlite-sql-client.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { legacyPullRequestSnapshotJson, makePullRequestSnapshot } from '../../support/thread-link-fixtures.ts'
import {
  makeSqlThreadPullRequestLinkStore,
  PR_COCKPIT_STORAGE_PLUGIN,
  threadPullRequestLinkMigrations,
} from '../../../src/server/thread-links/thread-pull-request-link-store.ts'

const threadA = ThreadId.make('thread-a')
const threadB = ThreadId.make('thread-b')
const seven = makePullRequestTarget(7)
const linkedAt = DateTime.makeUnsafe('2026-12-13T09:00:00Z')
const later = DateTime.makeUnsafe('2026-12-13T10:00:00Z')

const linkOf = (threadId: ThreadId, pullRequest: PullRequestTarget = seven, at = linkedAt) => ({
  threadId,
  pullRequest,
  url: `https://github.com/${pullRequest.repository}/pull/${pullRequest.number}`,
  linkedAt: at,
})

const withStore = <A, E>(use: (store: Effect.Success<typeof makeSqlThreadPullRequestLinkStore>) => Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    yield* migrate({ plugin: PR_COCKPIT_STORAGE_PLUGIN, migrations: threadPullRequestLinkMigrations })
    return yield* use(yield* makeSqlThreadPullRequestLinkStore)
  }).pipe(Effect.provide(Layer.fresh(layerInMemorySqlClient)))

describe('thread pull request link store', () => {
  it.effect('creates its table once: a later start applies nothing', () =>
    withStore(() =>
      Effect.gen(function* () {
        const applied = yield* migrate({ plugin: PR_COCKPIT_STORAGE_PLUGIN, migrations: threadPullRequestLinkMigrations })
        expect(applied).toEqual([])
        const sql = yield* SqlClient.SqlClient
        const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pr_cockpit_%'`
        expect(tables.map(table => table.name)).toEqual(['pr_cockpit_thread_pull_requests'])
      }),
    ),
  )

  it.effect('links a pull request by hand, unread until the first read, and says when it was already linked', () =>
    withStore(store =>
      Effect.gen(function* () {
        const created = yield* store.linkManually(linkOf(threadA))
        expect(created).toMatchObject({ _tag: 'Created', link: { threadId: threadA, pullRequest: seven, source: 'manual', snapshot: null, linkedAt } })

        const again = yield* store.linkManually(linkOf(threadA, PullRequestTarget.make({ ...seven, repository: 'Octo-Org/Octo-Repo' }), later))
        expect(again._tag).toBe('AlreadyLinked')
        expect(yield* store.listThreadLinks(threadA)).toEqual([created.link])
      }),
    ),
  )

  it.effect('adds a branch link once, and never again once it was dismissed', () =>
    withStore(store =>
      Effect.gen(function* () {
        expect(yield* store.linkFromBranch(linkOf(threadA))).toBe(true)
        expect(yield* store.linkFromBranch(linkOf(threadA))).toBe(false)
        expect((yield* store.listThreadLinks(threadA)).map(link => link.source)).toEqual(['branch'])

        expect(yield* store.unlink(threadA, seven)).toEqual(Option.some('branch'))
        expect(yield* store.listThreadLinks(threadA)).toEqual([])
        expect(yield* store.linkFromBranch(linkOf(threadA))).toBe(false)
        expect(yield* store.listThreadLinks(threadA)).toEqual([])
      }),
    ),
  )

  it.effect('revives a dismissed branch link as the person’s own when they link it by hand', () =>
    withStore(store =>
      Effect.gen(function* () {
        yield* store.linkFromBranch(linkOf(threadA))
        yield* store.unlink(threadA, seven)

        const revived = yield* store.linkManually(linkOf(threadA, seven, later))
        expect(revived).toMatchObject({ _tag: 'Revived', link: { source: 'manual', linkedAt: later } })
        expect(yield* store.listThreadLinks(threadA)).toEqual([revived.link])
      }),
    ),
  )

  it.effect('deletes a link made by hand when it is unlinked, so it can be linked again from scratch', () =>
    withStore(store =>
      Effect.gen(function* () {
        yield* store.linkManually(linkOf(threadA))
        expect(yield* store.unlink(threadA, seven)).toEqual(Option.some('manual'))
        expect(yield* store.unlink(threadA, seven)).toEqual(Option.none())
        expect(yield* store.linkedThreadIds).toEqual([])
        expect((yield* store.linkManually(linkOf(threadA)))._tag).toBe('Created')
      }),
    ),
  )

  it.effect('saves a snapshot on every thread linking the pull request, and names those threads', () =>
    withStore(store =>
      Effect.gen(function* () {
        yield* store.linkManually(linkOf(threadA))
        yield* store.linkFromBranch(linkOf(threadB))
        yield* store.linkManually(linkOf(threadB, makePullRequestTarget(8)))
        const snapshot = makePullRequestSnapshot({
          title: 'Add the merge queue',
          checksState: 'failing',
          changeSize: { additions: 3, deletions: 1, changedFiles: 1 },
        })

        const touched = yield* store.saveSnapshot(PullRequestTarget.make({ ...seven, repository: 'OCTO-ORG/octo-repo' }), snapshot)

        expect(touched.toSorted()).toEqual([threadA, threadB])
        expect((yield* store.listThreadLinks(threadA))[0]?.snapshot).toEqual(snapshot)
        const linksOfB = yield* store.listThreadLinks(threadB)
        expect(linksOfB.map(link => [link.pullRequest.number, link.snapshot === null])).toEqual([
          [7, false],
          [8, true],
        ])
      }),
    ),
  )

  it.effect('lists a legacy snapshot without autoMergeAllowed as false, and unlinks it', () =>
    withStore(store =>
      Effect.gen(function* () {
        yield* store.linkManually(linkOf(threadA))
        const sql = yield* SqlClient.SqlClient
        yield* sql`UPDATE pr_cockpit_thread_pull_requests SET snapshot = ${legacyPullRequestSnapshotJson()} WHERE thread_id = ${threadA}`

        const links = yield* store.listThreadLinks(threadA)
        expect(links[0]?.snapshot?.merge.autoMergeAllowed).toBe(false)
        expect((yield* store.listAllLinks)[0]?.snapshot?.merge.autoMergeAllowed).toBe(false)
        expect((yield* store.listPullRequestLinks(seven))[0]?.snapshot?.merge.autoMergeAllowed).toBe(false)
        expect(yield* store.unlink(threadA, seven)).toEqual(Option.some('manual'))
        expect(yield* store.listThreadLinks(threadA)).toEqual([])
      }),
    ),
  )

  it.effect('lists every live link across threads, and forgets a deleted thread’s links and dismissals', () =>
    withStore(store =>
      Effect.gen(function* () {
        yield* store.linkManually(linkOf(threadA))
        yield* store.linkFromBranch(linkOf(threadB))
        yield* store.linkFromBranch(linkOf(threadB, makePullRequestTarget(9)))
        yield* store.unlink(threadB, makePullRequestTarget(9))

        expect((yield* store.listAllLinks).map(link => [link.threadId, link.pullRequest.number])).toEqual([
          [threadA, 7],
          [threadB, 7],
        ])
        expect(yield* store.linkedThreadIds).toEqual([threadA, threadB])

        expect(yield* store.deleteThreadLinks(threadB)).toBe(true)
        expect(yield* store.deleteThreadLinks(threadB)).toBe(false)
        expect(yield* store.linkedThreadIds).toEqual([threadA])
        expect(yield* store.linkFromBranch(linkOf(threadB, makePullRequestTarget(9)))).toBe(true)
      }),
    ),
  )

  it.effect('lists the threads linking one pull request, most recently linked first, whatever its spelling, dismissals left out', () =>
    withStore(store =>
      Effect.gen(function* () {
        const threadC = ThreadId.make('thread-c')
        yield* store.linkManually(linkOf(threadA, seven, linkedAt))
        yield* store.linkFromBranch(linkOf(threadB, seven, later))
        yield* store.linkFromBranch(linkOf(threadC, seven, DateTime.makeUnsafe('2026-12-13T11:00:00Z')))
        yield* store.linkManually(linkOf(threadA, makePullRequestTarget(8), later))
        yield* store.unlink(threadC, seven)

        const linking = yield* store.listPullRequestLinks(PullRequestTarget.make({ ...seven, repository: 'Octo-Org/Octo-Repo' }))
        expect(linking.map(link => [link.threadId, link.source])).toEqual([
          [threadB, 'branch'],
          [threadA, 'manual'],
        ])
        expect(yield* store.listPullRequestLinks(makePullRequestTarget(9))).toEqual([])
      }),
    ),
  )
})
