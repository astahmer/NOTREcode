import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { DateTime, Effect, Option } from 'effect'
import type { Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { prCockpitPullRequestsList, PrCockpitProjectsUnavailable } from '../../../src/contracts/pull-request-list-contract.ts'
import type { PullRequestListProblem, PullRequestListReadEnd } from '../../../src/contracts/pull-request-list-contract.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import type { RepositoryRef } from '../../../src/domain/forge-repository.ts'
import type { PullRequestListEntry } from '../../../src/domain/pull-request.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestListEntry, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { defaultPullRequestListParams, pullRequestListArgsOf } from '../../../src/ui/pull-requests/pull-request-list-params.ts'
import { githubSignedOut, makeListedPage, makeSignInRequiredPage, octoRepoInScope } from '../../support/ui/pull-request-list-pages.ts'
import { answerOperation, makeFakeKernelClient } from '../../support/ui/fake-kernel-client.ts'
import { makePrCockpitKernel } from '../../support/ui/pr-cockpit-kernel.ts'
import {
  nextPullRequestListCursorOf,
  pullRequestListItemsOf,
  pullRequestListMoreFailureOf,
  pullRequestListPagesAfter,
  pullRequestListPagesAfterMore,
  PullRequestListUnreadable,
  readPullRequestListPage,
} from '../../../src/ui/queries/list-pull-requests.ts'
import type { PullRequestListPage } from '../../../src/ui/queries/list-pull-requests.ts'

const octoRepo = makeRepositoryRef()
const toolsRepo = makeRepositoryRef({ owner: 'octo-org', name: 'octo-tools' })
const gheRepo = makeRepositoryRef({ host: 'ghe.example', owner: 'ghe-org', name: 'ghe-repo' })
const forkRepo = makeRepositoryRef({ owner: 'grace', name: 'octo-repo' })
const gheRepoInScope = { repository: gheRepo, projects: [{ path: '/work/ghe-repo', name: 'ghe-repo' }], forkParent: null }
const toolsRepoInScope = { repository: toolsRepo, projects: [{ path: '/work/octo-tools', name: 'octo-tools' }], forkParent: null }
const forkRepoInScope = { repository: forkRepo, projects: [{ path: '/work/octo-repo', name: 'octo-repo' }], forkParent: octoRepo }
const forkRepoInScopeWithoutParent = { repository: forkRepo, projects: [{ path: '/work/octo-repo', name: 'octo-repo' }], forkParent: null }
const project = { path: '/work/octo-repo', name: 'octo-repo' }
const openArgs = pullRequestListArgsOf(defaultPullRequestListParams)

const forgeFailed = (host: string, forgeName: string, message = `${forgeName} failed`): PullRequestListProblem => ({
  _tag: 'ForgeRequestFailed',
  host: ForgeHost.make(host),
  forgeName,
  message,
})

const githubFailed = forgeFailed('github.com', 'GitHub', 'GitHub answered 502')
const gheFailed = forgeFailed('ghe.example', 'GitHub Enterprise', 'GitHub Enterprise answered 502')

const everything: PullRequestListReadEnd['end'] = { _tag: 'Everything' }
const updatedAt: PullRequestListReadEnd['end'] = { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe('2026-12-13T11:00:00Z') }
const updatedAtEnd = (at: string): PullRequestListReadEnd['end'] => ({ _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe(at) })

const readEnd = (
  read: PullRequestListReadEnd['read'],
  repositories: ReadonlyArray<RepositoryRef>,
  end: PullRequestListReadEnd['end'] = everything,
): PullRequestListReadEnd => ({ read, repositories, end })

const pageWithCursor = (
  entries: ReadonlyArray<PullRequestListEntry>,
  cursor: Record<string, string> | null,
  problems: ReadonlyArray<PullRequestListProblem> = [],
  repositories = [octoRepoInScope],
  readEnds?: ReadonlyArray<PullRequestListReadEnd>,
): PullRequestListPage => {
  const page = makeListedPage(entries, { problems, repositories, ...(readEnds === undefined ? null : { readEnds }) })
  if (page.answer._tag !== 'Listed') {
    return page
  }
  return { ...page, answer: { ...page.answer, cursor, hasMore: cursor !== null } }
}

const problemsOfPages = (pages: ReadonlyArray<PullRequestListPage>): ReadonlyArray<PullRequestListProblem> =>
  pages.flatMap(page => (page.answer._tag === 'Listed' ? page.answer.problems : []))

const entryNumbersOfPage = (page: PullRequestListPage | undefined): ReadonlyArray<number> =>
  page?.answer._tag === 'Listed' ? page.answer.entries.map(entry => entry.number) : []

const withKernel = <A, E>(kernel: Layer.Layer<KernelClient>, program: Effect.Effect<A, E, KernelClient>) => program.pipe(Effect.provide(kernel))

describe('readPullRequestListPage', () => {
  it.effect('reads one page of the list through the kernel, stamped with when it arrived', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 13, 12, 0, 0))
      const kernel = yield* makePrCockpitKernel({
        projects: [project],
        origins: { [project.path]: octoRepo },
        forges: [makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: [makePullRequestListEntry({ number: 7, title: 'Fix login' })] })],
      })
      const page = yield* withKernel(kernel.layer, readPullRequestListPage(openArgs, Option.none()))
      expect(page.receivedAtMillis).toBe(Date.UTC(2026, 11, 13, 12, 0, 0))
      expect(pullRequestListItemsOf([page]).map(entry => entry.title)).toEqual(['Fix login'])
      expect(kernel.calls()).toEqual([
        {
          operation: 'prCockpit.pullRequests.list',
          input: { state: 'open', involvement: 'all', draft: 'any', review: 'any', checks: 'any', search: '', completeGroups: true },
        },
      ])
    }),
  )

  it.effect('loads the next page with the cursor the previous answer handed back', () =>
    Effect.gen(function* () {
      const entries = Array.from({ length: 105 }, (_, index) =>
        makePullRequestListEntry({ number: index + 1, updatedAt: new Date(Date.UTC(2026, 11, 1) + index * 60_000).toISOString() }),
      )
      const kernel = yield* makePrCockpitKernel({
        projects: [project],
        origins: { [project.path]: octoRepo },
        forges: [makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: entries })],
      })
      const pages = yield* withKernel(
        kernel.layer,
        Effect.gen(function* () {
          const first = yield* readPullRequestListPage(openArgs, Option.none())
          const cursor = nextPullRequestListCursorOf(first)
          expect(Option.isSome(cursor)).toBe(true)
          const second = yield* readPullRequestListPage(openArgs, cursor)

          return [first, second]
        }),
      )
      expect(Option.isNone(nextPullRequestListCursorOf(pages[1]!))).toBe(true)
      expect(pullRequestListItemsOf(pages)).toHaveLength(105)
      expect(kernel.calls().map(call => call.input)).toEqual([
        { state: 'open', involvement: 'all', draft: 'any', review: 'any', checks: 'any', search: '', completeGroups: true },
        { state: 'open', involvement: 'all', draft: 'any', review: 'any', checks: 'any', search: '', cursor: '{"github.com":"100"}' },
      ])
    }),
  )

  it.effect('shows once a pull request a later page repeats, under the involvement only the first page could tell', () =>
    Effect.gen(function* () {
      const entries = Array.from({ length: 105 }, (_, index) =>
        makePullRequestListEntry({ number: index + 1, updatedAt: new Date(Date.UTC(2026, 11, 1) + index * 60_000).toISOString() }),
      )
      const kernel = yield* makePrCockpitKernel({
        projects: [project],
        origins: { [project.path]: octoRepo },
        forges: [makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: entries, teamReviewRequests: [2] })],
      })
      const pages = yield* withKernel(
        kernel.layer,
        Effect.gen(function* () {
          const first = yield* readPullRequestListPage(openArgs, Option.none())

          return [first, yield* readPullRequestListPage(openArgs, nextPullRequestListCursorOf(first))]
        }),
      )
      const items = pullRequestListItemsOf(pages)
      expect(items).toHaveLength(105)
      expect(items.filter(entry => entry.number === 2).map(entry => entry.involvement)).toEqual(['review-requested'])
    }),
  )

  it.effect('fails with what to do when NOTREcode cannot list its projects', () =>
    Effect.gen(function* () {
      const kernel = makeFakeKernelClient([
        answerOperation(prCockpitPullRequestsList, () =>
          Effect.fail(new PrCockpitProjectsUnavailable({ message: 'NOTREcode projects unreadable', hint: 'Check the threads plugin.' })),
        ),
      ])
      const error = yield* Effect.flip(withKernel(kernel.layer, readPullRequestListPage(openArgs, Option.none())))
      expect(error).toEqual(new PullRequestListUnreadable({ message: 'NOTREcode projects unreadable', hint: 'Check the threads plugin.' }))
    }),
  )

  it.effect('fails in the page’s words when the call itself does not go through', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(withKernel(makeFakeKernelClient([]).layer, readPullRequestListPage(openArgs, Option.none())))
      expect(error).toEqual(
        new PullRequestListUnreadable({
          message:
            'Fake kernel client answers no prCockpit.pullRequests.list — this install does not allow it; ask the owner to expose it, or ⌘K › Traces to see the refusal',
          hint: null,
        }),
      )
    }),
  )
})

describe('pullRequestListPagesAfter', () => {
  it('keeps every held row and cursor when every forge is unread, replacing the old problems', () => {
    const held = makeListedPage([makePullRequestListEntry({ number: 1 }), makePullRequestListEntry({ number: 2, repository: gheRepo })], {
      problems: [gheFailed],
      hasMore: true,
      repositories: [octoRepoInScope, gheRepoInScope],
    })
    const fresh = makeListedPage([], { problems: [githubFailed, gheFailed], repositories: [octoRepoInScope, gheRepoInScope] })
    const pages = pullRequestListPagesAfter([held], fresh)
    expect(pullRequestListItemsOf(pages).map(entry => entry.number)).toEqual([1, 2])
    expect(problemsOfPages(pages)).toEqual([githubFailed, gheFailed])
    expect(nextPullRequestListCursorOf(pages[0]!)).toEqual(Option.some({ 'github.com': '2' }))
  })

  it('keeps every held row and its cursor when sign-in is lost, showing the command to run', () => {
    const held = makeListedPage([makePullRequestListEntry({ number: 1 })], { problems: [githubFailed], hasMore: true })
    const pages = pullRequestListPagesAfter([held], makeSignInRequiredPage())
    expect(pullRequestListItemsOf(pages).map(entry => entry.number)).toEqual([1])
    expect(problemsOfPages(pages)).toEqual([{ _tag: 'SignInRequired', ...githubSignedOut }])
    expect(nextPullRequestListCursorOf(pages[0]!)).toEqual(Option.some({ 'github.com': '1' }))
  })

  it('keeps the held rows and cursor of an unread host while taking the healthy host’s fresh rows', () => {
    const held = pageWithCursor(
      [
        makePullRequestListEntry({ number: 1, title: 'Old title' }),
        makePullRequestListEntry({ number: 9 }),
        makePullRequestListEntry({ number: 2, repository: gheRepo }),
      ],
      { 'github.com': '1', 'ghe.example': '5' },
      [],
      [octoRepoInScope, gheRepoInScope],
    )
    const fresh = pageWithCursor(
      [makePullRequestListEntry({ number: 1, title: 'New title' }), makePullRequestListEntry({ number: 3 })],
      { 'github.com': '2' },
      [gheFailed],
      [octoRepoInScope, gheRepoInScope],
    )
    const pages = pullRequestListPagesAfter([held], fresh)
    const items = pullRequestListItemsOf(pages)
    expect(items.map(entry => entry.number)).toEqual([1, 3, 2])
    expect(items.find(entry => entry.number === 1)?.title).toBe('New title')
    expect(problemsOfPages(pages)).toEqual([gheFailed])
    expect(pages[0]?.answer._tag === 'Listed' ? pages[0].answer.cursor : null).toEqual({ 'github.com': '2', 'ghe.example': '5' })
  })

  it('keeps only the missing authored and review-requested held rows when both group reads failed, with the fresh cursor', () => {
    const held = pageWithCursor(
      [
        makePullRequestListEntry({ number: 3, involvement: 'authored' }),
        makePullRequestListEntry({ number: 4, involvement: 'review-requested' }),
        makePullRequestListEntry({ number: 5, involvement: 'other' }),
      ],
      { 'github.com': '9' },
    )
    const fresh = pageWithCursor(
      [makePullRequestListEntry({ number: 7, involvement: 'authored' })],
      { 'github.com': '2' },
      [githubFailed],
      [octoRepoInScope],
      [readEnd('list', [octoRepo], updatedAt)],
    )
    const pages = pullRequestListPagesAfter([held], fresh)
    const items = pullRequestListItemsOf(pages)
    expect(items.map(entry => entry.number)).toEqual([7, 3, 4])
    expect(problemsOfPages(pages)).toEqual([githubFailed])
    expect(pages[0]?.answer._tag === 'Listed' ? pages[0].answer.cursor : null).toEqual({ 'github.com': '2' })
  })

  it('shows a pull request both held and fresh once, with the fresh data and the higher involvement of a failed group read', () => {
    const held = pageWithCursor(
      [
        makePullRequestListEntry({ number: 1, title: 'Old title', involvement: 'authored' }),
        makePullRequestListEntry({ number: 2, title: 'Old other', involvement: 'other' }),
      ],
      { 'github.com': '9' },
    )
    const fresh = pageWithCursor(
      [
        makePullRequestListEntry({ number: 1, title: 'Fresh title', involvement: 'other' }),
        makePullRequestListEntry({ number: 2, title: 'Fresh review', involvement: 'review-requested' }),
      ],
      { 'github.com': '2' },
      [githubFailed],
      [octoRepoInScope],
      [readEnd('list', [octoRepo], updatedAt)],
    )
    const pages = pullRequestListPagesAfter([held], fresh)
    const items = pullRequestListItemsOf(pages)
    expect(items.map(entry => [entry.number, entry.title, entry.involvement])).toEqual([
      [1, 'Fresh title', 'authored'],
      [2, 'Fresh review', 'review-requested'],
    ])
  })

  it('keeps two loaded pages, their rows and their cursor when an update fails', () => {
    const first = pageWithCursor([makePullRequestListEntry({ number: 1 })], { 'github.com': '1' }, [gheFailed])
    const second = pageWithCursor([makePullRequestListEntry({ number: 2 })], { 'github.com': '2' }, [githubFailed])
    const fresh = pageWithCursor([], null, [githubFailed])
    const pages = pullRequestListPagesAfter([first, second], fresh)
    expect(pages).toHaveLength(2)
    expect(entryNumbersOfPage(pages[0])).toEqual([1])
    expect(entryNumbersOfPage(pages[1])).toEqual([2])
    expect(pullRequestListItemsOf(pages).map(entry => entry.number)).toEqual([1, 2])
    expect(problemsOfPages(pages)).toEqual([githubFailed])
    expect(nextPullRequestListCursorOf(pages[1]!)).toEqual(Option.some({ 'github.com': '2' }))
  })

  it('replaces every held page when the fresh answer has no forge problem', () => {
    const first = pageWithCursor([makePullRequestListEntry({ number: 1 })], { 'github.com': '1' }, [githubFailed])
    const second = pageWithCursor([makePullRequestListEntry({ number: 2 })], null)
    const fresh = makeListedPage([makePullRequestListEntry({ number: 3 })])
    expect(pullRequestListPagesAfter([first, second], fresh)).toEqual([fresh])
  })

  it('drops the held row of an own pull request once merged, even when another group read failed', () => {
    const held = pageWithCursor([makePullRequestListEntry({ number: 1, involvement: 'authored' })], { 'github.com': '1' })
    const fresh = pageWithCursor(
      [],
      null,
      [githubFailed],
      [octoRepoInScope],
      [readEnd('list', [octoRepo], updatedAt), readEnd('authored', [octoRepo], everything)],
    )
    const pages = pullRequestListPagesAfter([held], fresh)
    expect(pullRequestListItemsOf(pages)).toEqual([])
  })

  it('drops held rows when the list read zero rows and was complete, even if a group failed', () => {
    const held = pageWithCursor([makePullRequestListEntry({ number: 1, involvement: 'authored' })], { 'github.com': '1' })
    const fresh = pageWithCursor([], null, [githubFailed], [octoRepoInScope], [readEnd('list', [octoRepo], everything)])
    const pages = pullRequestListPagesAfter([held], fresh)
    expect(pullRequestListItemsOf(pages)).toEqual([])
  })

  it('keeps only the held row of the failed group when the list read is not complete', () => {
    const held = pageWithCursor(
      [makePullRequestListEntry({ number: 1, involvement: 'authored' }), makePullRequestListEntry({ number: 2, involvement: 'review-requested' })],
      { 'github.com': '1' },
    )
    const fresh = pageWithCursor(
      [],
      null,
      [githubFailed],
      [octoRepoInScope],
      [readEnd('list', [octoRepo], updatedAt), readEnd('reviewing', [octoRepo], everything)],
    )
    const pages = pullRequestListPagesAfter([held], fresh)
    expect(pullRequestListItemsOf(pages).map(entry => entry.number)).toEqual([1])
  })

  it('moves a row to Others when the reviewing read succeeded and only the authored group failed', () => {
    const held = pageWithCursor([makePullRequestListEntry({ number: 1, involvement: 'review-requested' })], { 'github.com': '1' })
    const fresh = pageWithCursor(
      [makePullRequestListEntry({ number: 1, involvement: 'other' })],
      null,
      [githubFailed],
      [octoRepoInScope],
      [readEnd('list', [octoRepo], updatedAt), readEnd('reviewing', [octoRepo], everything)],
    )
    const pages = pullRequestListPagesAfter([held], fresh)
    expect(pullRequestListItemsOf(pages).map(entry => [entry.number, entry.involvement])).toEqual([[1, 'other']])
  })

  it('drops the held rows of a removed project but keeps the other project’s rows when the forge fails', () => {
    const held = pageWithCursor(
      [makePullRequestListEntry({ number: 1 }), makePullRequestListEntry({ number: 2, repository: toolsRepo })],
      { 'github.com': '1' },
      [],
      [octoRepoInScope, toolsRepoInScope],
    )
    const fresh = pageWithCursor([], null, [githubFailed], [octoRepoInScope])
    const pages = pullRequestListPagesAfter([held], fresh)
    expect(pullRequestListItemsOf(pages).map(entry => entry.number)).toEqual([1])
  })

  it('keeps the held rows of a fork parent missing from the failed answer', () => {
    const held = pageWithCursor(
      [makePullRequestListEntry({ number: 1 }), makePullRequestListEntry({ number: 2, repository: forkRepo })],
      { 'github.com': '1' },
      [],
      [forkRepoInScope, octoRepoInScope],
    )
    const fresh = pageWithCursor([], null, [githubFailed], [forkRepoInScopeWithoutParent])
    const pages = pullRequestListPagesAfter([held], fresh)
    expect(pullRequestListItemsOf(pages).map(entry => entry.number)).toEqual([1, 2])
  })

  it('keeps every held parent row when the parent was never read, whatever its involvement', () => {
    const held = pageWithCursor(
      [
        makePullRequestListEntry({ number: 1, involvement: 'authored' }),
        makePullRequestListEntry({ number: 2, involvement: 'review-requested' }),
        makePullRequestListEntry({ number: 3, involvement: 'other' }),
      ],
      { 'github.com': '1' },
      [],
      [forkRepoInScope, octoRepoInScope],
    )
    const fresh = pageWithCursor(
      [makePullRequestListEntry({ number: 4, repository: forkRepo })],
      { 'github.com': '2' },
      [githubFailed],
      [forkRepoInScopeWithoutParent],
      [readEnd('list', [forkRepo], everything), readEnd('authored', [forkRepo], everything)],
    )
    const pages = pullRequestListPagesAfter([held], fresh)
    expect(pullRequestListItemsOf(pages).map(entry => entry.number)).toEqual([4, 1, 2, 3])
  })

  it('drops a held parent row when the main list read its repository to the end', () => {
    const held = pageWithCursor(
      [makePullRequestListEntry({ number: 1, involvement: 'authored' })],
      { 'github.com': '1' },
      [],
      [forkRepoInScope, octoRepoInScope],
    )
    const fresh = pageWithCursor([], null, [githubFailed], [forkRepoInScope, octoRepoInScope], [readEnd('list', [forkRepo, octoRepo], everything)])
    expect(pullRequestListItemsOf(pullRequestListPagesAfter([held], fresh))).toEqual([])
  })

  it('keeps the fork parent rows through two failed updates and a sign-in loss', () => {
    const good = pageWithCursor(
      [makePullRequestListEntry({ number: 1 }), makePullRequestListEntry({ number: 2, repository: forkRepo })],
      { 'github.com': '1' },
      [],
      [forkRepoInScope, octoRepoInScope],
    )
    const failed = () => pageWithCursor([], null, [githubFailed], [forkRepoInScopeWithoutParent])
    const first = pullRequestListPagesAfter([good], failed())
    expect(pullRequestListItemsOf(first).map(entry => entry.number)).toEqual([1, 2])
    const stored = first[0]?.answer._tag === 'Listed' ? first[0].answer.repositories : []
    expect(stored.find(scope => scope.repository.owner === 'grace')?.forkParent).toEqual(octoRepo)
    expect(stored.some(scope => scope.repository.owner === 'octo-org' && scope.repository.name === 'octo-repo')).toBe(true)
    const second = pullRequestListPagesAfter(first, failed())
    expect(pullRequestListItemsOf(second).map(entry => entry.number)).toEqual([1, 2])
    const signedOut = pullRequestListPagesAfter(second, makeSignInRequiredPage())
    expect(pullRequestListItemsOf(signedOut).map(entry => entry.number)).toEqual([1, 2])
  })

  it('keeps the held row of a failed group when the list never reached its repository', () => {
    const held = pageWithCursor(
      [makePullRequestListEntry({ number: 1, involvement: 'authored', repository: toolsRepo })],
      { 'github.com': '1' },
      [],
      [octoRepoInScope, toolsRepoInScope],
    )
    const fresh = pageWithCursor([], null, [githubFailed], [octoRepoInScope, toolsRepoInScope], [readEnd('list', [octoRepo], everything)])
    const pages = pullRequestListPagesAfter([held], fresh)
    expect(pullRequestListItemsOf(pages).map(entry => entry.number)).toEqual([1])
  })

  it('drops a held row clearly newer than the list UpdatedAt end', () => {
    const held = pageWithCursor([makePullRequestListEntry({ number: 1, involvement: 'authored', updatedAt: '2026-12-13T12:02:00Z' })], {
      'github.com': '1',
    })
    const fresh = pageWithCursor([], null, [githubFailed], [octoRepoInScope], [readEnd('list', [octoRepo], updatedAtEnd('2026-12-13T12:00:00Z'))])
    expect(pullRequestListItemsOf(pullRequestListPagesAfter([held], fresh))).toEqual([])
  })

  it('keeps a held row dated exactly at the list UpdatedAt end', () => {
    const held = pageWithCursor([makePullRequestListEntry({ number: 1, involvement: 'authored', updatedAt: '2026-12-13T12:00:00Z' })], {
      'github.com': '1',
    })
    const fresh = pageWithCursor([], null, [githubFailed], [octoRepoInScope], [readEnd('list', [octoRepo], updatedAtEnd('2026-12-13T12:00:00Z'))])
    expect(pullRequestListItemsOf(pullRequestListPagesAfter([held], fresh)).map(entry => entry.number)).toEqual([1])
  })

  it('keeps a held row 30 seconds newer than the list UpdatedAt end', () => {
    const held = pageWithCursor([makePullRequestListEntry({ number: 1, involvement: 'authored', updatedAt: '2026-12-13T12:00:30Z' })], {
      'github.com': '1',
    })
    const fresh = pageWithCursor([], null, [githubFailed], [octoRepoInScope], [readEnd('list', [octoRepo], updatedAtEnd('2026-12-13T12:00:00Z'))])
    expect(pullRequestListItemsOf(pullRequestListPagesAfter([held], fresh)).map(entry => entry.number)).toEqual([1])
  })

  it('keeps a held row older than the list UpdatedAt end', () => {
    const held = pageWithCursor([makePullRequestListEntry({ number: 1, involvement: 'authored', updatedAt: '2026-12-13T11:59:00Z' })], {
      'github.com': '1',
    })
    const fresh = pageWithCursor([], null, [githubFailed], [octoRepoInScope], [readEnd('list', [octoRepo], updatedAtEnd('2026-12-13T12:00:00Z'))])
    expect(pullRequestListItemsOf(pullRequestListPagesAfter([held], fresh)).map(entry => entry.number)).toEqual([1])
  })
})

describe('pullRequestListPagesAfterMore', () => {
  it('keeps the held pages when Load more fails for the forge and reports the forge problem', () => {
    const held = pageWithCursor([makePullRequestListEntry({ number: 1 })], { 'github.com': '4' })
    const more = pageWithCursor([], null, [githubFailed])
    const pages = pullRequestListPagesAfterMore([held], more)
    expect(pages).toHaveLength(1)
    expect(pullRequestListItemsOf(pages).map(entry => entry.number)).toEqual([1])
    expect(nextPullRequestListCursorOf(pages.at(-1)!)).toEqual(Option.some({ 'github.com': '4' }))
    expect(problemsOfPages(pages)).toEqual([])
    const failure = pullRequestListMoreFailureOf(more)
    expect(failure?.message).toBe('GitHub: GitHub answered 502')
    expect(failure?.hint).toBeNull()
  })

  it('keeps the held pages and reports the sign-in command when Load more needs a sign-in', () => {
    const held = pageWithCursor([makePullRequestListEntry({ number: 1 })], { 'github.com': '3' })
    const more = makeSignInRequiredPage()
    const pages = pullRequestListPagesAfterMore([held], more)
    expect(pages).toHaveLength(1)
    expect(pullRequestListItemsOf(pages).map(entry => entry.number)).toEqual([1])
    expect(nextPullRequestListCursorOf(pages.at(-1)!)).toEqual(Option.some({ 'github.com': '3' }))
    expect(problemsOfPages(pages)).toEqual([])
    const failure = pullRequestListMoreFailureOf(more)
    expect(failure?.message).toBe('GitHub: Nobody is signed in to GitHub with the GitHub CLI.')
    expect(failure?.hint).toBe('Run `gh auth login --hostname github.com`.')
  })

  it('keeps per-repository problems from a failed Load more in its page', () => {
    const held = pageWithCursor([makePullRequestListEntry({ number: 1 })], { 'github.com': '4' })
    const repositoryProblem: PullRequestListProblem = {
      _tag: 'UnsupportedHost',
      repository: makeRepositoryRef({ host: 'gitlab.example', owner: 'team', name: 'app' }),
      projects: [project],
      message: 'No forge serves gitlab.example',
    }
    const more = pageWithCursor([], null, [githubFailed, repositoryProblem])
    const pages = pullRequestListPagesAfterMore([held], more)
    expect(problemsOfPages(pages)).toEqual([repositoryProblem])
    expect(pullRequestListMoreFailureOf(more)?.message).toBe('GitHub: GitHub answered 502')
  })

  it('adds the healthy host rows and keeps a failed host cursor on a partial Load more failure', () => {
    const held = pageWithCursor(
      [makePullRequestListEntry({ number: 1, repository: gheRepo })],
      { 'github.com': '1', 'ghe.example': '4' },
      [],
      [octoRepoInScope, gheRepoInScope],
    )
    const more = pageWithCursor([makePullRequestListEntry({ number: 2 })], null, [gheFailed], [octoRepoInScope, gheRepoInScope])
    const pages = pullRequestListPagesAfterMore([held], more)
    expect(pullRequestListItemsOf(pages).map(entry => entry.number)).toEqual([1, 2])
    expect(problemsOfPages(pages)).toEqual([])
    expect(nextPullRequestListCursorOf(pages.at(-1)!)).toEqual(Option.some({ 'ghe.example': '4' }))
    expect(pullRequestListMoreFailureOf(more)?.message).toBe('GitHub Enterprise: GitHub Enterprise answered 502')
  })

  it('replaces the older copy of a row with the newer data and the higher involvement, once', () => {
    const held = pageWithCursor([makePullRequestListEntry({ number: 1, title: 'Old title', involvement: 'review-requested' })], {
      'github.com': '1',
    })
    const more = pageWithCursor([makePullRequestListEntry({ number: 1, title: 'New title', involvement: 'other' })], { 'github.com': '2' })
    const pages = pullRequestListPagesAfterMore([held], more)
    const allEntries = pages.flatMap(page => (page.answer._tag === 'Listed' ? page.answer.entries : []))
    expect(allEntries.filter(entry => entry.number === 1)).toEqual([
      makePullRequestListEntry({ number: 1, title: 'New title', involvement: 'review-requested' }),
    ])
    expect(pullRequestListItemsOf(pages)).toEqual([makePullRequestListEntry({ number: 1, title: 'New title', involvement: 'review-requested' })])
  })
})
