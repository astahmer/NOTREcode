import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Option } from 'effect'
import type { Schema } from 'effect'
import { ForgeRateLimit } from '../../../src/domain/forge-rate-limit.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { defaultPullRequestFilters } from '../../../src/domain/pull-request-filters.ts'
import type { PullRequestFilters } from '../../../src/domain/pull-request-filters.ts'
import { makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay, ReplayedGraphqlCall } from '../../support/replaying-github-port.ts'
import type { PullRequestFilterOptionsRequest } from '../../../src/server/forge/forge-strategy.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import { GITHUB_PULL_REQUEST_SEARCH_QUERY } from '../../../src/server/github/github-pull-request-mapping.ts'
import { batchRepositoriesForGitHubSearch } from '../../../src/server/github/github-search-query.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')
const octoRepo = makeRepositoryRef()

const searchNode = (overrides: Readonly<Record<string, Schema.Json>> = {}) => ({
  number: 7,
  title: 'Add the merge queue',
  url: 'https://github.com/octo-org/octo-repo/pull/7',
  state: 'OPEN',
  isDraft: false,
  createdAt: '2026-12-10T09:00:00Z',
  updatedAt: '2026-12-12T15:30:00Z',
  additions: 120,
  deletions: 8,
  changedFiles: 5,
  headRefName: 'merge-queue',
  baseRefName: 'main',
  isCrossRepository: false,
  headRepositoryOwner: { login: 'octo-org' },
  mergeable: 'MERGEABLE',
  reviewDecision: 'APPROVED',
  author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
  repository: { name: 'octo-repo', owner: { login: 'octo-org' } },
  labels: { nodes: [{ name: 'feature', color: 'a2eeef' }] },
  reviewRequests: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
  ...overrides,
})

const searchAnswer = (
  nodes: ReadonlyArray<unknown>,
  page: { readonly hasNextPage?: boolean; readonly endCursor?: string | null; readonly issueCount?: number } = {},
) =>
  ({
    _tag: 'Answer',
    data: {
      search: {
        issueCount: page.issueCount ?? nodes.length,
        pageInfo: { hasNextPage: page.hasNextPage ?? false, endCursor: page.endCursor ?? null },
        nodes,
      },
    },
  }) satisfies GraphqlReplay

const listWith = (
  answer: (call: ReplayedGraphqlCall) => GraphqlReplay,
  filters: Partial<PullRequestFilters> = {},
  viewer: string | GitHubAuthUnavailable = 'ada',
) =>
  Effect.gen(function* () {
    const replaying = makeReplayingGitHubPort({ viewer, answer })
    const strategy = yield* makeGitHubStrategy(replaying.port)
    const page = yield* strategy.listPullRequests({
      repositories: [octoRepo],
      filters: { ...defaultPullRequestFilters, ...filters },
      limit: 100,
      after: Option.none(),
    })

    return { page, calls: replaying.graphqlCalls() }
  })

const queryFor = (filters: Partial<PullRequestFilters>) =>
  listWith(() => searchAnswer([]), filters).pipe(Effect.map(({ calls }) => calls[0]?.variables['searchQuery']))

const lookUpOctoRepo = (answer: GraphqlReplay) =>
  Effect.gen(function* () {
    const replaying = makeReplayingGitHubPort({ viewer: 'ada', answer: () => answer })
    const strategy = yield* makeGitHubStrategy(replaying.port)
    return yield* strategy.lookUpRepository(octoRepo)
  })

describe('GitHubStrategy.listPullRequests', () => {
  it.effect('maps a search answer onto forge-neutral list entries', () =>
    Effect.gen(function* () {
      const { page } = yield* listWith(() => searchAnswer([searchNode()]))

      expect(page.entries).toHaveLength(1)
      const entry = page.entries[0]
      expect({ ...entry, createdAt: entry?.createdAt.epochMilliseconds, updatedAt: entry?.updatedAt.epochMilliseconds }).toEqual({
        repository: { host: 'github.com', owner: 'octo-org', name: 'octo-repo' },
        number: 7,
        title: 'Add the merge queue',
        url: 'https://github.com/octo-org/octo-repo/pull/7',
        state: 'open',
        isDraft: false,
        author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
        headBranch: 'merge-queue',
        baseBranch: 'main',
        isCrossRepository: false,
        headRepositoryOwner: 'octo-org',
        labels: [{ name: 'feature', color: 'a2eeef' }],
        checksState: 'passing',
        reviewDecision: 'approved',
        mergeability: 'mergeable',
        changeSize: { additions: 120, deletions: 8, changedFiles: 5 },
        createdAt: Date.parse('2026-12-10T09:00:00Z'),
        updatedAt: Date.parse('2026-12-12T15:30:00Z'),
        involvement: 'other',
      })
      expect(page.totalCount).toBe(1)
      expect(Option.isNone(page.cursor)).toBe(true)
    }),
  )

  it.effect('asks where the head branch lives, and maps a branch of the repository, of a fork and of a deleted account', () =>
    Effect.gen(function* () {
      expect(GITHUB_PULL_REQUEST_SEARCH_QUERY).toMatch(/\bisCrossRepository\b/u)
      expect(GITHUB_PULL_REQUEST_SEARCH_QUERY).toMatch(/\bheadRepositoryOwner \{ login \}/u)

      const { page } = yield* listWith(() =>
        searchAnswer([
          searchNode({ number: 1 }),
          searchNode({ number: 2, isCrossRepository: true, headRepositoryOwner: { login: 'grace' } }),
          searchNode({ number: 3, isCrossRepository: true, headRepositoryOwner: null }),
        ]),
      )
      expect(page.entries.map(entry => [entry.number, entry.isCrossRepository, entry.headRepositoryOwner])).toEqual([
        [1, false, 'octo-org'],
        [2, true, 'grace'],
        [3, true, null],
      ])
    }),
  )

  it.effect("maps GitHub's states, mergeability, review decisions and check rollups", () =>
    Effect.gen(function* () {
      const { page } = yield* listWith(() =>
        searchAnswer([
          searchNode({ number: 1, state: 'MERGED', mergeable: 'UNKNOWN', reviewDecision: null, commits: { nodes: [] } }),
          searchNode({
            number: 2,
            state: 'CLOSED',
            mergeable: 'CONFLICTING',
            reviewDecision: 'CHANGES_REQUESTED',
            commits: { nodes: [{ commit: { statusCheckRollup: { state: 'ERROR' } } }] },
          }),
          searchNode({
            number: 3,
            isDraft: true,
            reviewDecision: 'REVIEW_REQUIRED',
            commits: { nodes: [{ commit: { statusCheckRollup: { state: 'EXPECTED' } } }] },
          }),
          searchNode({ number: 4, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] } }),
          searchNode({ number: 5, commits: { nodes: [{ commit: { statusCheckRollup: null } }] }, author: null }),
        ]),
      )

      expect(
        page.entries.map(entry => [entry.number, entry.state, entry.isDraft, entry.mergeability, entry.reviewDecision, entry.checksState, entry.author]),
      ).toEqual([
        [1, 'merged', false, 'unknown', 'none', 'none', { login: 'grace', avatarUrl: 'https://avatars.example/grace' }],
        [2, 'closed', false, 'conflicting', 'changes-requested', 'failing', { login: 'grace', avatarUrl: 'https://avatars.example/grace' }],
        [3, 'open', true, 'mergeable', 'review-required', 'pending', { login: 'grace', avatarUrl: 'https://avatars.example/grace' }],
        [4, 'open', false, 'mergeable', 'approved', 'failing', { login: 'grace', avatarUrl: 'https://avatars.example/grace' }],
        [5, 'open', false, 'mergeable', 'approved', 'none', null],
      ])
    }),
  )

  it.effect("tells the viewer's involvement: authored, review requested from them, or other", () =>
    Effect.gen(function* () {
      const { page } = yield* listWith(() =>
        searchAnswer([
          searchNode({ number: 1, author: { login: 'Ada', avatarUrl: '' } }),
          searchNode({ number: 2, reviewRequests: { nodes: [{ requestedReviewer: {} }, { requestedReviewer: { login: 'ada' } }] } }),
          searchNode({ number: 3, reviewRequests: { nodes: [{ requestedReviewer: { login: 'grace' } }] } }),
        ]),
      )

      expect(page.entries.map(entry => entry.involvement)).toEqual(['authored', 'review-requested', 'other'])
    }),
  )

  it.effect('searches open pull requests of the repositories, most recently updated first, by default', () =>
    Effect.gen(function* () {
      const { calls } = yield* listWith(() => searchAnswer([]))

      expect(calls).toEqual([
        {
          operationName: 'PrCockpitPullRequestSearch',
          variables: { searchQuery: 'is:pr is:open repo:octo-org/octo-repo sort:updated-desc', first: 50, after: null },
        },
      ])
    }),
  )

  it.effect('pushes the filters GitHub can apply into the search', () =>
    Effect.gen(function* () {
      expect(yield* queryFor({ state: 'closed', involvement: 'authored', draft: 'hide' })).toBe(
        'is:pr is:closed is:unmerged author:ada draft:false repo:octo-org/octo-repo sort:updated-desc',
      )
      expect(yield* queryFor({ state: 'merged', involvement: 'reviewing', review: 'approved', checks: 'failing' })).toBe(
        'is:pr is:merged review-requested:ada review:approved status:failure repo:octo-org/octo-repo sort:updated-desc',
      )
      expect(yield* queryFor({ state: 'all', draft: 'only', review: 'changes-requested', checks: 'pending' })).toBe(
        'is:pr draft:true review:changes_requested status:pending repo:octo-org/octo-repo sort:updated-desc',
      )
      expect(yield* queryFor({ review: 'none', checks: 'none', search: 'login' })).toBe('is:pr is:open repo:octo-org/octo-repo sort:updated-desc')
    }),
  )

  it.effect('counts every non-authored result of a review-requested search as review requested (team requests included)', () =>
    Effect.gen(function* () {
      const { page } = yield* listWith(() => searchAnswer([searchNode({ reviewRequests: { nodes: [{ requestedReviewer: {} }] } })]), {
        involvement: 'reviewing',
      })

      expect(page.entries.map(entry => entry.involvement)).toEqual(['review-requested'])
    }),
  )

  it.effect('pages through results 50 at a time, and hands back a cursor when the limit stops it early', () =>
    Effect.gen(function* () {
      const total = 160
      const replaying = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: call => {
          const start = call.variables['after'] === null ? 0 : Number(call.variables['after'])
          const end = Math.min(total, start + Number(call.variables['first']))
          const nodes = Array.from({ length: end - start }, (_, index) => searchNode({ number: start + index + 1 }))
          return searchAnswer(nodes, { hasNextPage: end < total, endCursor: String(end), issueCount: total })
        },
      })
      const strategy = yield* makeGitHubStrategy(replaying.port)
      const request = { repositories: [octoRepo], filters: defaultPullRequestFilters, limit: 150 }

      const first = yield* strategy.listPullRequests({ ...request, after: Option.none() })
      const second = yield* strategy.listPullRequests({ ...request, after: first.cursor })

      expect(first.entries.map(entry => entry.number)).toEqual(Array.from({ length: 150 }, (_, index) => index + 1))
      expect(first.totalCount).toBe(160)
      expect(Option.isSome(first.cursor)).toBe(true)
      expect(second.entries.map(entry => entry.number)).toEqual(Array.from({ length: 10 }, (_, index) => index + 151))
      expect(Option.isNone(second.cursor)).toBe(true)
      expect(replaying.graphqlCalls().map(call => [call.variables['first'], call.variables['after']])).toEqual([
        [50, null],
        [50, '50'],
        [50, '100'],
        [50, '150'],
      ])
    }),
  )

  it.effect('splits many repositories into several searches that each fit the search query limit', () =>
    Effect.gen(function* () {
      const repositories = Array.from({ length: 12 }, (_, index) => makeRepositoryRef({ owner: 'an-organisation-name', name: `a-repository-name-${index}` }))
      const fourNodes = Array.from({ length: 4 }, (_, index) => searchNode({ number: index + 1 }))
      const replaying = makeReplayingGitHubPort({ viewer: 'ada', answer: () => searchAnswer(fourNodes, { issueCount: 4 }) })
      const strategy = yield* makeGitHubStrategy(replaying.port)

      const page = yield* strategy.listPullRequests({ repositories, filters: defaultPullRequestFilters, limit: 100, after: Option.none() })

      const queries = replaying.graphqlCalls().map(call => String(call.variables['searchQuery']))
      expect(queries.length).toBeGreaterThan(1)
      expect(queries.every(query => query.length <= 256)).toBe(true)
      expect(queries.flatMap(query => query.split(' ').filter(word => word.startsWith('repo:')))).toHaveLength(12)
      expect(page.totalCount).toBe(4 * queries.length)
    }),
  )

  it.effect('says how far a search read: its last received date when it has a next page, Everything otherwise', () =>
    Effect.gen(function* () {
      const updatedAt = '2026-12-11T10:00:00Z'
      const replaying = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: () => searchAnswer([searchNode({ updatedAt })], { hasNextPage: true, endCursor: 'next', issueCount: 2 }),
      })
      const strategy = yield* makeGitHubStrategy(replaying.port)
      const withNext = yield* strategy.listPullRequests({
        repositories: [octoRepo],
        filters: defaultPullRequestFilters,
        limit: 1,
        after: Option.none(),
      })
      const withoutNext = yield* listWith(() => searchAnswer([searchNode()]))

      expect(withNext.readEnds).toEqual([{ repositories: [octoRepo], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe(updatedAt) } }])
      expect(withoutNext.page.readEnds).toEqual([{ repositories: [octoRepo], end: { _tag: 'Everything' } }])
    }),
  )

  it.effect('says UpdatedAt when GitHub reports a next page without a cursor', () =>
    Effect.gen(function* () {
      const updatedAt = '2026-12-11T10:00:00Z'
      const { page } = yield* listWith(() => searchAnswer([searchNode({ updatedAt })], { hasNextPage: true, endCursor: null, issueCount: 2 }))

      expect(page.readEnds).toEqual([{ repositories: [octoRepo], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe(updatedAt) } }])
    }),
  )

  it.effect('gives each repository batch its own end and reads only the batches the page or its cursor reached', () =>
    Effect.gen(function* () {
      const repositories = Array.from({ length: 12 }, (_, index) => makeRepositoryRef({ owner: 'an-organisation-name', name: `a-repository-name-${index}` }))
      const batches = batchRepositoriesForGitHubSearch(repositories, defaultPullRequestFilters, 'ada')
      expect(batches).toHaveLength(3)
      const batchIndexOf = (query: string) =>
        batches.findIndex(batch => batch.every(repository => query.includes(`repo:${repository.owner}/${repository.name}`)))
      const replaying = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: call => {
          const index = batchIndexOf(String(call.variables['searchQuery']))
          if (index === 0) {
            return searchAnswer([searchNode({ number: 1, updatedAt: '2026-12-10T10:00:00Z' })], { issueCount: 1 })
          }
          if (index === 1) {
            return call.variables['after'] === null
              ? searchAnswer([searchNode({ number: 2, updatedAt: '2026-12-09T10:00:00Z' })], {
                  hasNextPage: true,
                  endCursor: 'b1-next',
                  issueCount: 2,
                })
              : searchAnswer([searchNode({ number: 3, updatedAt: '2026-12-08T10:00:00Z' })], { issueCount: 2 })
          }
          if (index === 2) {
            return searchAnswer([searchNode({ number: 4, updatedAt: '2026-12-07T10:00:00Z' })], {
              hasNextPage: true,
              endCursor: 'b2-next',
              issueCount: 2,
            })
          }
          return searchAnswer([])
        },
      })
      const strategy = yield* makeGitHubStrategy(replaying.port)
      const request = { repositories, filters: defaultPullRequestFilters, limit: 2 }

      const first = yield* strategy.listPullRequests({ ...request, after: Option.none() })
      const second = yield* strategy.listPullRequests({ ...request, after: first.cursor })

      expect(first.readEnds).toEqual([
        { repositories: batches[0], end: { _tag: 'Everything' } },
        { repositories: batches[1], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe('2026-12-09T10:00:00Z') } },
      ])
      expect(second.readEnds).toEqual([
        { repositories: batches[1], end: { _tag: 'Everything' } },
        { repositories: batches[2], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe('2026-12-07T10:00:00Z') } },
      ])
    }),
  )

  it.effect('does not answer Everything when GitHub stopped at its 1,000 result limit', () =>
    Effect.gen(function* () {
      const updatedAt = '2026-12-12T15:30:00Z'
      const totalNodes = 1000
      const replaying = (issueCount: number) =>
        makeReplayingGitHubPort({
          viewer: 'ada',
          answer: call => {
            const start = call.variables['after'] === null ? 0 : Number(call.variables['after'])
            const count = Math.min(Number(call.variables['first']), totalNodes - start)
            const end = start + count
            const nodes = Array.from({ length: count }, (_, index) => searchNode({ number: start + index + 1, updatedAt }))
            return searchAnswer(nodes, {
              hasNextPage: end < totalNodes,
              endCursor: end < totalNodes ? String(end) : null,
              issueCount,
            })
          },
        })
      const cappedPort = replaying(1001)
      const cappedStrategy = yield* makeGitHubStrategy(cappedPort.port)
      const exactPort = replaying(1000)
      const exactStrategy = yield* makeGitHubStrategy(exactPort.port)
      const request = { repositories: [octoRepo], filters: defaultPullRequestFilters, limit: totalNodes }

      const capped = yield* cappedStrategy.listPullRequests({ ...request, after: Option.none() })
      const exact = yield* exactStrategy.listPullRequests({ ...request, after: Option.none() })

      expect(capped.readEnds).toEqual([{ repositories: [octoRepo], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe(updatedAt) } }])
      expect(exact.readEnds).toEqual([{ repositories: [octoRepo], end: { _tag: 'Everything' } }])
    }),
  )

  it.effect('says Everything for what cannot match, without asking GitHub', () =>
    Effect.gen(function* () {
      const { page, calls } = yield* listWith(() => searchAnswer([searchNode()]), { author: 'grace', involvement: 'authored' })

      expect(calls).toEqual([])
      expect(page.readEnds).toEqual([{ repositories: [octoRepo], end: { _tag: 'Everything' } }])
    }),
  )

  it.effect('says UpdatedAt when GitHub drops a null node from the search', () =>
    Effect.gen(function* () {
      const lastUpdatedAt = '2026-12-11T10:00:00Z'
      const { page, calls } = yield* listWith(() =>
        searchAnswer([searchNode({ number: 7, updatedAt: '2026-12-12T15:30:00Z' }), null, searchNode({ number: 8, updatedAt: lastUpdatedAt })], {
          issueCount: 2,
        }),
      )

      expect(calls).toHaveLength(1)
      expect(page.entries.map(entry => entry.number)).toEqual([7, 8])
      expect(page.readEnds).toEqual([{ repositories: [octoRepo], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe(lastUpdatedAt) } }])
    }),
  )

  it.effect('puts the repository in no item of a read whose only node is null', () =>
    Effect.gen(function* () {
      const { page } = yield* listWith(() => searchAnswer([null]))

      expect(page.entries).toEqual([])
      expect(page.readEnds).toEqual([])
    }),
  )

  it.effect('says UpdatedAt when a search read from the start receives fewer entries than its issueCount', () =>
    Effect.gen(function* () {
      const lastUpdatedAt = '2026-12-11T10:00:00Z'
      const { page, calls } = yield* listWith(call =>
        call.variables['after'] === null
          ? searchAnswer([searchNode({ number: 1 })], { hasNextPage: true, endCursor: 'next', issueCount: 3 })
          : searchAnswer([searchNode({ number: 2, updatedAt: lastUpdatedAt })], { issueCount: 3 }),
      )

      expect(calls).toHaveLength(2)
      expect(page.entries.map(entry => entry.number)).toEqual([1, 2])
      expect(page.readEnds).toEqual([{ repositories: [octoRepo], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe(lastUpdatedAt) } }])
    }),
  )

  it.effect('does not count a pull request received twice as two received entries', () =>
    Effect.gen(function* () {
      const lastUpdatedAt = '2026-12-10T10:00:00Z'
      const { page, calls } = yield* listWith(call =>
        call.variables['after'] === null
          ? searchAnswer([searchNode({ number: 1 }), searchNode({ number: 2 })], { hasNextPage: true, endCursor: 'next', issueCount: 4 })
          : searchAnswer([searchNode({ number: 2 }), searchNode({ number: 3, updatedAt: lastUpdatedAt })], { issueCount: 4 }),
      )

      expect(calls).toHaveLength(2)
      expect(page.entries.map(entry => entry.number)).toEqual([1, 2, 2, 3])
      expect(page.readEnds).toEqual([{ repositories: [octoRepo], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe(lastUpdatedAt) } }])
    }),
  )

  it.effect('says Everything for a read from a cursor that reaches the end, though issueCount is larger than what it received', () =>
    Effect.gen(function* () {
      const replaying = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: call =>
          call.variables['after'] === null
            ? searchAnswer([searchNode({ number: 1 })], { hasNextPage: true, endCursor: 'next', issueCount: 5 })
            : searchAnswer([searchNode({ number: 2, updatedAt: '2026-12-11T10:00:00Z' })], { issueCount: 5 }),
      })
      const strategy = yield* makeGitHubStrategy(replaying.port)
      const request = { repositories: [octoRepo], filters: defaultPullRequestFilters, limit: 1 }

      const first = yield* strategy.listPullRequests({ ...request, after: Option.none() })
      const second = yield* strategy.listPullRequests({ ...request, after: first.cursor })

      expect(Option.isSome(first.cursor)).toBe(true)
      expect(second.readEnds).toEqual([{ repositories: [octoRepo], end: { _tag: 'Everything' } }])
    }),
  )

  it.effect('searches one author, as an app when it is one, and the viewer for me', () =>
    Effect.gen(function* () {
      expect(yield* queryFor({ author: 'grace' })).toContain(' author:grace ')
      expect(yield* queryFor({ author: 'app/dependabot' })).toContain(' author:app/dependabot ')
      expect(yield* queryFor({ author: '@me' })).toContain(' author:ada ')
      expect(String(yield* queryFor({ author: '@me', involvement: 'authored' })).match(/author:/gu)).toHaveLength(1)
      expect(yield* queryFor({ author: 'grace', involvement: 'reviewing' })).toContain('review-requested:ada author:grace')
    }),
  )

  it.effect('answers no pull request, without asking GitHub, for those the viewer authored by someone else', () =>
    Effect.gen(function* () {
      const { page, calls } = yield* listWith(() => searchAnswer([searchNode()]), { author: 'grace', involvement: 'authored' })
      expect(page.entries).toEqual([])
      expect(page.totalCount).toBe(0)
      expect(calls).toEqual([])
    }),
  )

  it.effect('marks the author GitHub calls a bot as an app', () =>
    Effect.gen(function* () {
      const { page } = yield* listWith(() =>
        searchAnswer([
          searchNode({ number: 1, author: { __typename: 'Bot', login: 'dependabot', avatarUrl: '' } }),
          searchNode({ number: 2, author: { __typename: 'User', login: 'grace', avatarUrl: '' } }),
        ]),
      )
      expect(page.entries.map(entry => entry.author)).toEqual([
        { login: 'dependabot', avatarUrl: '', isApp: true },
        { login: 'grace', avatarUrl: '' },
      ])
    }),
  )

  it.effect('quotes each label it searches, and leaves out the names GitHub could misread', () =>
    Effect.gen(function* () {
      const query = yield* queryFor({ labels: ['area: core', 'needs review', 'a,b', 'say "hi"'] })
      expect(query).toContain(' label:"area: core" label:"needs review" ')
      expect(String(query).match(/label:/gu)).toHaveLength(2)
    }),
  )

  it.effect('sends the labels that fit the search query limit and leaves the others out', () =>
    Effect.gen(function* () {
      const query = String(yield* queryFor({ labels: ['x'.repeat(100), 'y'.repeat(100), 'bug'] }))
      expect(query.length).toBeLessThanOrEqual(256)
      expect(query).toContain(`label:"${'x'.repeat(100)}"`)
      expect(query).not.toContain('yyy')
      expect(query).toContain('label:"bug"')
      expect(query).toContain('repo:octo-org/octo-repo')
    }),
  )

  it.effect('reports the rate limit of the last answer', () =>
    Effect.gen(function* () {
      const rateLimit = ForgeRateLimit.make({ host, resource: 'graphql', limit: 5000, remaining: 4200, resetAt: DateTime.makeUnsafe('2026-12-13T12:00:00Z') })
      const { page } = yield* listWith(() => ({ ...searchAnswer([]), rateLimit }))

      expect(Option.getOrNull(page.rateLimit)?.remaining).toBe(4200)
    }),
  )

  it.effect('asks for the viewer once and reuses it', () =>
    Effect.gen(function* () {
      const replaying = makeReplayingGitHubPort({ viewer: 'ada', answer: () => searchAnswer([]) })
      const strategy = yield* makeGitHubStrategy(replaying.port)
      const request = { repositories: [octoRepo], filters: defaultPullRequestFilters, limit: 100, after: Option.none() }

      yield* strategy.listPullRequests(request)
      yield* strategy.listPullRequests(request)

      expect(yield* strategy.viewer).toEqual({ login: 'ada' })
      expect(replaying.viewerLookups()).toBe(1)
    }),
  )

  it.effect('asks the viewer to sign in with gh when gh has no login, and to install gh when it is missing', () =>
    Effect.gen(function* () {
      const signedOut = yield* Effect.flip(
        listWith(() => searchAnswer([]), {}, new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'GitHub CLI not signed in' })),
      )
      const missing = yield* Effect.flip(
        listWith(() => searchAnswer([]), {}, new GitHubAuthUnavailable({ host, reason: 'cli-missing', message: 'GitHub CLI not installed' })),
      )

      expect(signedOut).toMatchObject({
        _tag: 'ForgeSignInRequired',
        host: 'github.com',
        reason: 'signed-out',
        hint: 'Run `gh auth login --hostname github.com`.',
      })
      expect(missing).toMatchObject({ _tag: 'ForgeSignInRequired', reason: 'cli-missing' })
      expect(missing._tag === 'ForgeSignInRequired' ? missing.hint : '').toContain('gh auth login --hostname github.com')
    }),
  )

  it.effect('tries a search page once more when GitHub times out (502, 503, 504), and gives up after that', () =>
    Effect.gen(function* () {
      let attempts = 0
      const timingOut = new GitHubRequestFailed({ host, status: 502, message: 'GitHub request failed: graphql answered 502' })
      const recovered = yield* listWith(() => {
        attempts += 1
        return attempts === 1 ? { _tag: 'Failure', error: timingOut } : searchAnswer([searchNode()])
      })
      const failed = yield* Effect.flip(listWith(() => ({ _tag: 'Failure', error: timingOut })))

      expect(recovered.page.entries).toHaveLength(1)
      expect(recovered.calls).toHaveLength(2)
      expect(failed).toMatchObject({ _tag: 'ForgeRequestFailed', message: 'GitHub request failed: graphql answered 502' })
    }),
  )

  it.effect('does not retry what a retry cannot fix', () =>
    Effect.gen(function* () {
      const replaying = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: () => ({ _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 403, message: 'GitHub request failed: graphql answered 403' }) }),
      })
      const strategy = yield* makeGitHubStrategy(replaying.port)

      yield* Effect.flip(strategy.listPullRequests({ repositories: [octoRepo], filters: defaultPullRequestFilters, limit: 10, after: Option.none() }))

      expect(replaying.graphqlCalls()).toHaveLength(1)
    }),
  )

  it.effect('reports an unreadable answer as a failed request', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(listWith(() => ({ _tag: 'Answer', data: null, errors: [{ message: 'Something went wrong', type: undefined }] })))

      expect(error).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com' })
      expect(error.message).toContain('Something went wrong')
    }),
  )
})

const optionsAnswer = (nodes: ReadonlyArray<unknown>, hasNextPage = false) => ({ options: { pageInfo: { hasNextPage }, nodes } })

const filterOptionsWith = (answer: GraphqlReplay, request: Partial<PullRequestFilterOptionsRequest> = {}) =>
  Effect.gen(function* () {
    const replaying = makeReplayingGitHubPort({ viewer: 'ada', answer: () => answer })
    const strategy = yield* makeGitHubStrategy(replaying.port)
    const read = yield* Effect.result(strategy.pullRequestFilterOptions({ kind: 'labels', repositories: [octoRepo], search: '', limit: 100, ...request }))

    return { read, calls: replaying.graphqlCalls() }
  })

describe('GitHubStrategy.pullRequestFilterOptions', () => {
  it.effect('reads the labels of every repository in one request and merges them, without the repositories GitHub does not show', () =>
    Effect.gen(function* () {
      const { read, calls } = yield* filterOptionsWith(
        {
          _tag: 'Answer',
          data: {
            repository0: optionsAnswer([{ name: 'bug', color: 'd73a4a' }, null]),
            repository1: optionsAnswer([
              { name: 'Bug', color: 'ffffff' },
              { name: 'big', color: '0e8a16' },
            ]),
            repository2: null,
          },
          errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }],
        },
        { repositories: [octoRepo, makeRepositoryRef({ name: 'octo-tools' }), makeRepositoryRef({ name: 'gone' })], search: 'b' },
      )
      expect(read).toMatchObject({
        _tag: 'Success',
        success: {
          options: {
            authors: [],
            labels: [
              { name: 'big', color: '0e8a16' },
              { name: 'bug', color: 'd73a4a' },
            ],
            truncated: false,
          },
        },
      })
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({
        operationName: 'PrCockpitLabelOptions',
        variables: { search: 'b', owner0: 'octo-org', name0: 'octo-repo', name1: 'octo-tools', name2: 'gone' },
      })
    }),
  )

  it.effect('reads authors, and says when more match', () =>
    Effect.gen(function* () {
      const { read, calls } = yield* filterOptionsWith(
        { _tag: 'Answer', data: { repository0: optionsAnswer([{ login: 'grace', avatarUrl: '' }], true) } },
        { kind: 'authors' },
      )
      expect(read).toMatchObject({ _tag: 'Success', success: { options: { authors: [{ login: 'grace', avatarUrl: '' }], truncated: true } } })
      expect(calls[0]?.operationName).toBe('PrCockpitAuthorOptions')
    }),
  )

  it.effect('asks for at most 20 repositories, and says that more may match', () =>
    Effect.gen(function* () {
      const repositories = Array.from({ length: 21 }, (_, index) => makeRepositoryRef({ name: `repo-${index}` }))
      const { read, calls } = yield* filterOptionsWith({ _tag: 'Answer', data: { repository0: optionsAnswer([]) } }, { repositories })
      expect(calls[0]?.variables).toHaveProperty('name19', 'repo-19')
      expect(calls[0]?.variables).not.toHaveProperty('name20')
      expect(read).toMatchObject({ _tag: 'Success', success: { options: { truncated: true } } })
    }),
  )

  it.effect('fails when GitHub shows none of the repositories', () =>
    Effect.gen(function* () {
      const { read } = yield* filterOptionsWith({ _tag: 'Answer', data: { repository0: null }, errors: [{ type: 'NOT_FOUND', message: 'gone' }] })
      expect(read).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ForgeRequestFailed' } })
    }),
  )
})

describe('GitHubStrategy.lookUpRepository', () => {
  it.effect('sees a fork and names its parent, on the same host', () =>
    Effect.gen(function* () {
      const lookup = yield* lookUpOctoRepo({
        _tag: 'Answer',
        data: { repository: { isFork: true, parent: { name: 'upstream-repo', owner: { login: 'upstream-org' } } } },
      })

      expect(lookup).toEqual({ _tag: 'Visible', forkParent: Option.some({ host: 'github.com', owner: 'upstream-org', name: 'upstream-repo' }) })
    }),
  )

  it.effect('sees a repository that is not a fork, with no parent', () =>
    Effect.gen(function* () {
      const lookup = yield* lookUpOctoRepo({ _tag: 'Answer', data: { repository: { isFork: false, parent: null } } })

      expect(lookup).toEqual({ _tag: 'Visible', forkParent: Option.none() })
    }),
  )

  it.effect('answers a repository GitHub does not show the viewer as not visible', () =>
    Effect.gen(function* () {
      const lookup = yield* lookUpOctoRepo({
        _tag: 'Answer',
        data: { repository: null },
        errors: [{ type: 'NOT_FOUND', message: "Could not resolve to a Repository with the name 'octo-org/octo-repo'." }],
      })

      expect(lookup).toEqual({
        _tag: 'NotVisible',
        message: "GitHub shows no repository github.com/octo-org/octo-repo: Could not resolve to a Repository with the name 'octo-org/octo-repo'.",
      })
    }),
  )
})

describe('GitHubStrategy.sshOnlyHosts', () => {
  it.effect('names the SSH server GitHub.com keeps on port 443', () =>
    Effect.gen(function* () {
      const replaying = makeReplayingGitHubPort({ viewer: 'ada', answer: () => searchAnswer([]) })
      const strategy = yield* makeGitHubStrategy(replaying.port)

      expect(strategy.sshOnlyHosts).toEqual(['ssh.github.com'])
    }),
  )
})

describe('GitHubStrategy.capabilities', () => {
  it.effect('offers merge, ready, close, reopen, auto-merge, revert and delete-branch, with every GitHub merge method', () =>
    Effect.gen(function* () {
      const strategy = yield* makeGitHubStrategy(makeReplayingGitHubPort({ viewer: 'ada', answer: () => searchAnswer([]) }).port)

      expect(strategy.capabilities).toEqual({
        actions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'revert', 'delete-branch'],
        mergeMethods: ['merge', 'squash', 'rebase'],
      })
      expect(strategy.forgeName).toBe('GitHub')
    }),
  )
})
