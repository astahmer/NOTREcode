import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import type { PullRequestListProblem } from '../../../src/contracts/pull-request-list-contract.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makePullRequestListEntry, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { pullRequestListItemsOf } from '../../../src/ui/queries/list-pull-requests.ts'
import type { PullRequestListPage } from '../../../src/ui/queries/list-pull-requests.ts'
import { makeListedPage, makeSignInRequiredPage } from '../../support/ui/pull-request-list-pages.ts'
import { keepPullRequestListPage, recallPullRequestListPage } from '../../../src/ui/pull-requests/pull-request-list-memo.ts'
import { pullRequestListArgsOf, readPullRequestListParams } from '../../../src/ui/pull-requests/pull-request-list-params.ts'

const argsWithSearch = (search: string) => pullRequestListArgsOf(readPullRequestListParams({ search }))
const forgeFailed: PullRequestListProblem = {
  _tag: 'ForgeRequestFailed',
  host: ForgeHost.make('github.com'),
  forgeName: 'GitHub',
  message: 'GitHub answered 502',
}

const problemsOfPage = (page: PullRequestListPage | undefined) => page?.answer.problems ?? []

describe('pull request list memo', () => {
  it('keeps the kept rows and says so when a later answer has a forge problem', () => {
    const args = argsWithSearch('memo forge problem')
    const good = makeListedPage([makePullRequestListEntry({ number: 1 })])
    keepPullRequestListPage(args, good)
    keepPullRequestListPage(args, makeListedPage([], { problems: [forgeFailed] }))
    const failed = recallPullRequestListPage(args)?.page
    expect(pullRequestListItemsOf(failed === undefined ? [] : [failed]).map(entry => entry.number)).toEqual([1])
    expect(problemsOfPage(failed)).toEqual([forgeFailed])
    keepPullRequestListPage(args, makeSignInRequiredPage())
    const signedOut = recallPullRequestListPage(args)?.page
    expect(pullRequestListItemsOf(signedOut === undefined ? [] : [signedOut]).map(entry => entry.number)).toEqual([1])
    expect(problemsOfPage(signedOut).map(problem => problem._tag)).toEqual(['SignInRequired'])
  })

  it('keeps the first failed answer when nothing was kept yet, and keeps pages of other settings', () => {
    const otherArgs = argsWithSearch('memo other settings')
    const failedArgs = argsWithSearch('memo first failed')
    const other = makeListedPage([makePullRequestListEntry({ number: 3 })])
    const failed = makeListedPage([], { problems: [forgeFailed] })
    keepPullRequestListPage(otherArgs, other)
    keepPullRequestListPage(failedArgs, failed)
    expect(recallPullRequestListPage(otherArgs)?.page).toBe(other)
    expect(recallPullRequestListPage(failedArgs)?.page).toBe(failed)
  })

  it('recalls 100 rows with a failed group after an empty failed page', () => {
    const args = argsWithSearch('memo failed group')
    keepPullRequestListPage(args, makeListedPage([], { problems: [forgeFailed] }))
    const rows = Array.from({ length: 100 }, (_, index) => makePullRequestListEntry({ number: index + 1 }))
    keepPullRequestListPage(
      args,
      makeListedPage(rows, {
        problems: [forgeFailed],
        readEnds: [{ read: 'list', repositories: [makeRepositoryRef()], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe('2026-12-13T11:00:00Z') } }],
      }),
    )
    const recalled = recallPullRequestListPage(args)?.page
    expect(pullRequestListItemsOf(recalled === undefined ? [] : [recalled])).toHaveLength(100)
  })

  it('recalls the sign-in page when the kept page holds no entry', () => {
    const args = argsWithSearch('memo sign-in empty')
    keepPullRequestListPage(args, makeListedPage([], { problems: [forgeFailed] }))
    keepPullRequestListPage(args, makeSignInRequiredPage())
    expect(recallPullRequestListPage(args)?.page.answer._tag).toBe('SignInRequired')
  })
})
