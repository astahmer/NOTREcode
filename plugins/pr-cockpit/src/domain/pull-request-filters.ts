import { Schema } from 'effect'
import { repositorySlug } from './forge-repository.ts'
import { headBranchLabelOf } from './pull-request-branch-checkout.ts'
import { ChecksState, ReviewDecision } from './pull-request.ts'
import type { PullRequestAuthor, PullRequestListEntry } from './pull-request.ts'

export const PullRequestStateFilter = Schema.Literals(['open', 'closed', 'merged', 'all'])
export type PullRequestStateFilter = typeof PullRequestStateFilter.Type

export const InvolvementFilter = Schema.Literals(['all', 'authored', 'reviewing'])
export type InvolvementFilter = typeof InvolvementFilter.Type

export const DraftFilter = Schema.Literals(['any', 'only', 'hide'])
export type DraftFilter = typeof DraftFilter.Type

export const ReviewFilter = Schema.Union([Schema.Literal('any'), ReviewDecision])
export type ReviewFilter = typeof ReviewFilter.Type

export const ChecksFilter = Schema.Union([Schema.Literal('any'), ChecksState])
export type ChecksFilter = typeof ChecksFilter.Type

export const AUTHOR_FILTER_ME = '@me'

const APP_AUTHOR_PREFIX = 'app/'

export const AuthorFilter = Schema.String.check(Schema.isPattern(/^(?:|@me|(?:app\/)?[a-z0-9][a-z0-9_-]{0,99})$/iu))
export type AuthorFilter = typeof AuthorFilter.Type

export const LABEL_FILTER_MAX = 10

export const LabelFilter = Schema.Array(Schema.String.check(Schema.isMaxLength(100))).check(Schema.isMaxLength(LABEL_FILTER_MAX))
export type LabelFilter = typeof LabelFilter.Type

export interface PullRequestFilters {
  readonly state: PullRequestStateFilter
  readonly involvement: InvolvementFilter
  readonly draft: DraftFilter
  readonly review: ReviewFilter
  readonly checks: ChecksFilter
  readonly author: AuthorFilter
  readonly labels: LabelFilter
  readonly search: string
}

export const defaultPullRequestFilters: PullRequestFilters = {
  state: 'open',
  involvement: 'all',
  draft: 'any',
  review: 'any',
  checks: 'any',
  author: '',
  labels: [],
  search: '',
}

// oxlint-disable-next-line antislop/no-export-bag -- the filter model: contracts, filter options, forge search and readers plus the filter tests share filter schemas, normalization, authors, labels and matching
export const authorFilterOf = (author: PullRequestAuthor): AuthorFilter => (author.isApp === true ? `${APP_AUTHOR_PREFIX}${author.login}` : author.login)

export const authorOfFilter = (filter: AuthorFilter): PullRequestAuthor =>
  filter.toLowerCase().startsWith(APP_AUTHOR_PREFIX)
    ? { login: filter.slice(APP_AUTHOR_PREFIX.length), avatarUrl: '', isApp: true }
    : { login: filter, avatarUrl: '' }

export const sameAuthorFilter = (left: AuthorFilter, right: AuthorFilter): boolean => left.toLowerCase() === right.toLowerCase()

export const sameLabelName = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase()

export const normalizeLabelFilter = (names: ReadonlyArray<string>): LabelFilter => {
  const byKey = new Map<string, string>()
  for (const name of names.map(text => text.trim())) {
    const key = name.toLowerCase()
    if (name !== '' && !byKey.has(key)) {
      byKey.set(key, name)
    }
  }
  return [...byKey]
    .toSorted(([left], [right]) => (left < right ? -1 : 1))
    .slice(0, LABEL_FILTER_MAX)
    .map(([, name]) => name)
}

const searchableTextOf = (entry: PullRequestListEntry): ReadonlyArray<string> =>
  [
    entry.title,
    `#${entry.number}`,
    entry.author?.login ?? '',
    headBranchLabelOf(entry),
    entry.baseBranch,
    repositorySlug(entry.repository),
    ...entry.labels.map(label => label.name),
  ].map(text => text.toLowerCase())

const matchesSearch = (entry: PullRequestListEntry, search: string): boolean => {
  const words = search
    .toLowerCase()
    .split(/\s+/u)
    .filter(word => word !== '')
  const texts = searchableTextOf(entry)
  return words.every(word => texts.some(text => text.includes(word)))
}

const matchesInvolvement = (entry: PullRequestListEntry, involvement: InvolvementFilter): boolean => {
  switch (involvement) {
    case 'all':
      return true
    case 'authored':
      return entry.involvement === 'authored'
    case 'reviewing':
      return entry.involvement === 'review-requested'
  }
}

const matchesDraft = (entry: PullRequestListEntry, draft: DraftFilter): boolean => {
  switch (draft) {
    case 'any':
      return true
    case 'only':
      return entry.isDraft
    case 'hide':
      return !entry.isDraft
  }
}

const matchesAuthor = (entry: PullRequestListEntry, author: AuthorFilter): boolean => {
  if (author === '') {
    return true
  }
  if (sameAuthorFilter(author, AUTHOR_FILTER_ME)) {
    return entry.involvement === 'authored'
  }
  return entry.author !== null && sameAuthorFilter(authorFilterOf(entry.author), author)
}

const carriesEveryLabel = (entry: PullRequestListEntry, labels: LabelFilter): boolean =>
  labels.every(name => entry.labels.some(label => sameLabelName(label.name, name)))

export const matchesPullRequestFilters = (entry: PullRequestListEntry, filters: PullRequestFilters): boolean =>
  (filters.state === 'all' || entry.state === filters.state) &&
  matchesInvolvement(entry, filters.involvement) &&
  matchesDraft(entry, filters.draft) &&
  (filters.review === 'any' || entry.reviewDecision === filters.review) &&
  (filters.checks === 'any' || entry.checksState === filters.checks) &&
  matchesAuthor(entry, filters.author) &&
  carriesEveryLabel(entry, filters.labels) &&
  matchesSearch(entry, filters.search)
