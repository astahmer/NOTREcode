import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestListEntry, makeRepositoryRef } from '../support/pull-request-fixtures.ts'
import {
  authorFilterOf,
  authorOfFilter,
  defaultPullRequestFilters,
  matchesPullRequestFilters,
  normalizeLabelFilter,
} from '../../src/domain/pull-request-filters.ts'
import type { PullRequestFilters } from '../../src/domain/pull-request-filters.ts'

const matches = (overrides: Partial<PullRequestFilters>, entry = makePullRequestListEntry()) =>
  matchesPullRequestFilters(entry, { ...defaultPullRequestFilters, ...overrides })

describe('matchesPullRequestFilters', () => {
  it('shows open pull requests of anyone, drafts included, by default', () => {
    expect(matches({})).toBe(true)
    expect(matches({}, makePullRequestListEntry({ isDraft: true }))).toBe(true)
    expect(matches({}, makePullRequestListEntry({ state: 'merged' }))).toBe(false)
  })

  it('filters by state, all meaning every state', () => {
    const merged = makePullRequestListEntry({ state: 'merged' })
    expect(matches({ state: 'merged' }, merged)).toBe(true)
    expect(matches({ state: 'closed' }, merged)).toBe(false)
    expect(matches({ state: 'all' }, merged)).toBe(true)
  })

  it('filters by the viewer’s involvement: authored, or reviewing for a requested review', () => {
    const asked = makePullRequestListEntry({ involvement: 'review-requested' })
    expect(matches({ involvement: 'reviewing' }, asked)).toBe(true)
    expect(matches({ involvement: 'authored' }, asked)).toBe(false)
    expect(matches({ involvement: 'authored' }, makePullRequestListEntry({ involvement: 'authored' }))).toBe(true)
  })

  it('shows only drafts, or hides them', () => {
    const draft = makePullRequestListEntry({ isDraft: true })
    expect(matches({ draft: 'only' }, draft)).toBe(true)
    expect(matches({ draft: 'only' })).toBe(false)
    expect(matches({ draft: 'hide' }, draft)).toBe(false)
  })

  it('filters by review decision and by checks state', () => {
    const approvedGreen = makePullRequestListEntry({ reviewDecision: 'approved', checksState: 'passing' })
    expect(matches({ review: 'approved', checks: 'passing' }, approvedGreen)).toBe(true)
    expect(matches({ review: 'changes-requested' }, approvedGreen)).toBe(false)
    expect(matches({ checks: 'failing' }, approvedGreen)).toBe(false)
  })

  it('filters by one author whatever the case, me being whoever wrote the authored ones', () => {
    const byAda = makePullRequestListEntry({ author: { login: 'Ada', avatarUrl: '' } })
    expect(matches({ author: 'ada' }, byAda)).toBe(true)
    expect(matches({ author: 'grace' }, byAda)).toBe(false)
    expect(matches({ author: 'ada' }, makePullRequestListEntry({ author: null }))).toBe(false)
    expect(matches({ author: '@me' }, byAda)).toBe(false)
    expect(matches({ author: '@me' }, makePullRequestListEntry({ involvement: 'authored' }))).toBe(true)
  })

  it('tells an app from a person of the same login', () => {
    const app = { login: 'dependabot', avatarUrl: '', isApp: true }
    expect(authorFilterOf(app)).toBe('app/dependabot')
    expect(authorOfFilter('app/dependabot')).toEqual(app)
    expect(matches({ author: 'app/dependabot' }, makePullRequestListEntry({ author: app }))).toBe(true)
    expect(matches({ author: 'dependabot' }, makePullRequestListEntry({ author: app }))).toBe(false)
  })

  it('shows only what carries every label, whatever the case', () => {
    const entry = makePullRequestListEntry({
      labels: [
        { name: 'Bug', color: 'd73a4a' },
        { name: 'area: core', color: '0e8a16' },
      ],
    })
    expect(matches({ labels: ['bug'] }, entry)).toBe(true)
    expect(matches({ labels: ['AREA: core', 'bug'] }, entry)).toBe(true)
    expect(matches({ labels: ['bug', 'docs'] }, entry)).toBe(false)
  })

  it('searches every word, case-insensitively, in the title, number, author, branches, labels and repository', () => {
    const entry = makePullRequestListEntry({
      number: 42,
      title: 'Fix the login redirect',
      author: { login: 'Ada', avatarUrl: '' },
      headBranch: 'fix/login',
      labels: [{ name: 'Security', color: 'd73a4a' }],
      repository: makeRepositoryRef({ owner: 'acme', name: 'portal' }),
    })
    expect(matches({ search: 'LOGIN redirect' }, entry)).toBe(true)
    expect(matches({ search: '#42' }, entry)).toBe(true)
    expect(matches({ search: 'ada security' }, entry)).toBe(true)
    expect(matches({ search: 'acme/portal fix/login' }, entry)).toBe(true)
    expect(matches({ search: 'login logout' }, entry)).toBe(false)
    expect(matches({ search: '   ' }, entry)).toBe(true)
  })

  it('finds a fork’s branch as it is shown, with its owner, and by its name alone', () => {
    const fromFork = makePullRequestListEntry({ headBranch: 'merge-queue', isCrossRepository: true, headRepositoryOwner: 'grace' })
    expect(matches({ search: 'Grace:merge-queue' }, fromFork)).toBe(true)
    expect(matches({ search: 'merge-queue' }, fromFork)).toBe(true)
    expect(matches({ search: 'linus:merge-queue' }, fromFork)).toBe(false)
    expect(matches({ search: 'octo-org:merge-queue' }, makePullRequestListEntry({ headBranch: 'merge-queue' }))).toBe(false)
  })
})

describe('normalizeLabelFilter', () => {
  it('gives the same labels one order, without repeats or blanks, and at most ten', () => {
    expect(normalizeLabelFilter(['docs', ' Bug ', 'bug', ''])).toEqual(['Bug', 'docs'])
    expect(normalizeLabelFilter(['a, "quoted"', 'area: core'])).toEqual(['a, "quoted"', 'area: core'])
    expect(normalizeLabelFilter(Array.from({ length: 12 }, (_, index) => `label ${index}`))).toHaveLength(10)
  })
})
