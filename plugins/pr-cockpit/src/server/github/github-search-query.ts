import { repositorySlug } from '../../domain/forge-repository.ts'
import type { RepositoryRef } from '../../domain/forge-repository.ts'
import { AUTHOR_FILTER_ME, sameAuthorFilter } from '../../domain/pull-request-filters.ts'
import type { AuthorFilter, PullRequestFilters } from '../../domain/pull-request-filters.ts'

/** GitHub refuses longer search strings. */
const GITHUB_SEARCH_QUERY_LENGTH_LIMIT = 256

const stateQualifiers = {
  open: ['is:open'],
  // GitHub's `is:closed` includes merged pull requests; the domain's `closed` does not.
  closed: ['is:closed', 'is:unmerged'],
  merged: ['is:merged'],
  all: [],
} as const satisfies Record<PullRequestFilters['state'], ReadonlyArray<string>>

const draftQualifiers = { any: [], only: ['draft:true'], hide: ['draft:false'] } as const satisfies Record<PullRequestFilters['draft'], ReadonlyArray<string>>

// `review:none` means "no review yet", not the domain's "no review decision": left to the server.
const reviewQualifiers = {
  any: [],
  approved: ['review:approved'],
  'changes-requested': ['review:changes_requested'],
  'review-required': [],
  none: [],
} as const satisfies Record<PullRequestFilters['review'], ReadonlyArray<string>>

const checksQualifiers = {
  any: [],
  passing: ['status:success'],
  failing: ['status:failure'],
  pending: ['status:pending'],
  none: [],
} as const satisfies Record<PullRequestFilters['checks'], ReadonlyArray<string>>

const authorLoginOf = (author: AuthorFilter, viewerLogin: string): string => (sameAuthorFilter(author, AUTHOR_FILTER_ME) ? viewerLogin : author)

/** GitHub reads two `author:` qualifiers as "either": someone else's pull requests that the viewer opened cannot be searched, and there are none. */
// oxlint-disable-next-line antislop/no-export-bag -- the GitHub search query seam: the GitHub strategy builds list searches and batches repositories through these three helpers, checked by the strategy tests
export const gitHubSearchCanMatch = (filters: PullRequestFilters, viewerLogin: string): boolean =>
  filters.involvement !== 'authored' || filters.author === '' || sameAuthorFilter(authorLoginOf(filters.author, viewerLogin), viewerLogin)

const authorQualifiers = (filters: PullRequestFilters, viewerLogin: string): ReadonlyArray<string> => {
  if (filters.involvement === 'authored') {
    return [`author:${viewerLogin}`]
  }
  return filters.author === '' ? [] : [`author:${authorLoginOf(filters.author, viewerLogin)}`]
}

const filterQualifiers = (filters: PullRequestFilters, viewerLogin: string): ReadonlyArray<string> => [
  'is:pr',
  ...stateQualifiers[filters.state],
  ...(filters.involvement === 'reviewing' ? [`review-requested:${viewerLogin}`] : []),
  ...authorQualifiers(filters, viewerLogin),
  ...draftQualifiers[filters.draft],
  ...reviewQualifiers[filters.review],
  ...checksQualifiers[filters.checks],
]

// A comma separates alternatives in a label qualifier, and GitHub documents no escape for a quote.
const isLabelGitHubCanSearch = (name: string): boolean => !/[",\\]/u.test(name)

const labelQualifiersThatFit = (filters: PullRequestFilters, lengthLeft: number): ReadonlyArray<string> => {
  const qualifiers: Array<string> = []
  let left = lengthLeft
  for (const name of filters.labels.filter(isLabelGitHubCanSearch)) {
    const qualifier = `label:"${name}"`
    if (qualifier.length + 1 <= left) {
      qualifiers.push(qualifier)
      left -= qualifier.length + 1
    }
  }
  return qualifiers
}

const buildGitHubSearch = (repositories: ReadonlyArray<RepositoryRef>, filters: PullRequestFilters, viewerLogin: string) => {
  const qualifiers = filterQualifiers(filters, viewerLogin)
  const scope = [...repositories.map(repository => `repo:${repositorySlug(repository)}`), 'sort:updated-desc']
  const labels = labelQualifiersThatFit(filters, GITHUB_SEARCH_QUERY_LENGTH_LIMIT - [...qualifiers, ...scope].join(' ').length)
  return { query: [...qualifiers, ...labels, ...scope].join(' '), labelCount: labels.length }
}

export const gitHubSearchQueryFor = (repositories: ReadonlyArray<RepositoryRef>, filters: PullRequestFilters, viewerLogin: string): string =>
  buildGitHubSearch(repositories, filters, viewerLogin).query

const canJoinBatch = (batch: ReadonlyArray<RepositoryRef>, repository: RepositoryRef, filters: PullRequestFilters, viewerLogin: string): boolean => {
  const joined = buildGitHubSearch([...batch, repository], filters, viewerLogin)
  return joined.query.length <= GITHUB_SEARCH_QUERY_LENGTH_LIMIT && joined.labelCount >= buildGitHubSearch(batch, filters, viewerLogin).labelCount
}

export const batchRepositoriesForGitHubSearch = (
  repositories: ReadonlyArray<RepositoryRef>,
  filters: PullRequestFilters,
  viewerLogin: string,
): ReadonlyArray<ReadonlyArray<RepositoryRef>> =>
  repositories.reduce<Array<Array<RepositoryRef>>>((batches, repository) => {
    const current = batches.at(-1)
    if (current !== undefined && canJoinBatch(current, repository, filters, viewerLogin)) {
      current.push(repository)
    } else {
      batches.push([repository])
    }
    return batches
  }, [])
