import { DateTime } from 'effect'
import type { PullRequestListProblem, PullRequestListReadEnd, RepositoryInScope } from '../../../src/contracts/pull-request-list-contract.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import type { ForgeSignIn } from '../../../src/domain/forge-sign-in.ts'
import type { PullRequestListEntry } from '../../../src/domain/pull-request.ts'
import { makeRepositoryRef } from '../pull-request-fixtures.ts'
import type { PullRequestListPage } from '../../../src/ui/queries/list-pull-requests.ts'
import { unreadForgesOf } from '../../../src/ui/pull-requests/pull-request-list-problems.ts'

export const PAGE_RECEIVED_AT = Date.UTC(2026, 11, 13, 12, 0, 0)

export const octoRepoInScope: RepositoryInScope = {
  repository: makeRepositoryRef(),
  projects: [{ path: '/work/octo-repo', name: 'octo-repo' }],
  forkParent: null,
}

export const makeListedPage = (
  entries: ReadonlyArray<PullRequestListEntry>,
  overrides: Partial<{
    readonly repositories: ReadonlyArray<RepositoryInScope>
    readonly problems: ReadonlyArray<PullRequestListProblem>
    readonly hasMore: boolean
    readonly receivedAtMillis: number
    readonly readEnds: ReadonlyArray<PullRequestListReadEnd>
  }> = {},
): PullRequestListPage => {
  const repositories = overrides.repositories ?? [octoRepoInScope]
  const problems = overrides.problems ?? []
  const readEnds: ReadonlyArray<PullRequestListReadEnd> =
    overrides.readEnds ??
    (unreadForgesOf(problems).length === 0 ? [{ read: 'list', repositories: repositories.map(scope => scope.repository), end: { _tag: 'Everything' } }] : [])
  return {
    answer: {
      _tag: 'Listed',
      entries,
      repositories,
      problems,
      totalCount: entries.length,
      hasMore: overrides.hasMore ?? false,
      cursor: overrides.hasMore === true ? { 'github.com': String(entries.length) } : null,
      rateLimits: [],
      fetchedAt: DateTime.makeUnsafe(overrides.receivedAtMillis ?? PAGE_RECEIVED_AT),
      readEnds,
    },
    receivedAtMillis: overrides.receivedAtMillis ?? PAGE_RECEIVED_AT,
  }
}

export const githubSignedOut: ForgeSignIn = {
  host: ForgeHost.make('github.com'),
  forgeName: 'GitHub',
  reason: 'signed-out',
  message: 'Nobody is signed in to GitHub with the GitHub CLI.',
  hint: 'Run `gh auth login --hostname github.com`.',
}

export const makeSignInRequiredPage = (forges: ReadonlyArray<ForgeSignIn> = [githubSignedOut]): PullRequestListPage => ({
  answer: { _tag: 'SignInRequired', forges, problems: [] },
  receivedAtMillis: PAGE_RECEIVED_AT,
})
