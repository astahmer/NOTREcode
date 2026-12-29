import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Option } from 'effect'
import type { Schema } from 'effect'
import { ForgeRateLimit } from '../../../src/domain/forge-rate-limit.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay, ReplayedGraphqlCall } from '../../support/replaying-github-port.ts'
import { GITHUB_BRANCH_PULL_REQUESTS_QUERY } from '../../../src/server/github/github-branch-pull-request.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')
const upstream = makeRepositoryRef({ owner: 'octo-org', name: 'octo-repo' })
const fork = makeRepositoryRef({ owner: 'grace', name: 'octo-repo' })

const branchNode = (overrides: Readonly<Record<string, Schema.Json>> = {}) => ({
  number: 7,
  title: 'Add the merge queue',
  url: 'https://github.com/octo-org/octo-repo/pull/7',
  state: 'OPEN',
  isDraft: false,
  createdAt: '2026-12-10T09:00:00Z',
  updatedAt: '2026-12-12T15:30:00Z',
  closedAt: null,
  additions: 120,
  deletions: 8,
  changedFiles: 5,
  headRefName: 'merge-queue',
  baseRefName: 'main',
  isCrossRepository: true,
  headRepositoryOwner: { login: 'grace' },
  mergeable: 'MERGEABLE',
  reviewDecision: 'REVIEW_REQUIRED',
  author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
  repository: { name: 'octo-repo', owner: { login: 'octo-org' } },
  headRepository: { name: 'octo-repo', owner: { login: 'grace' } },
  labels: { nodes: [] },
  reviewRequests: { nodes: [{ requestedReviewer: null }, { requestedReviewer: { login: 'ada' } }] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
  ...overrides,
})

const branchAnswer = (nodes: ReadonlyArray<unknown>, rateLimit?: ForgeRateLimit): GraphqlReplay => ({
  _tag: 'Answer',
  data: { repository: { pullRequests: { nodes } } },
  ...(rateLimit === undefined ? null : { rateLimit }),
})

const findWith = (
  answer: (call: ReplayedGraphqlCall) => GraphqlReplay,
  request: { readonly repository?: typeof upstream; readonly headRepository?: typeof fork } = {},
) =>
  Effect.gen(function* () {
    const replaying = makeReplayingGitHubPort({ viewer: 'ada', answer })
    const strategy = yield* makeGitHubStrategy(replaying.port)
    const found = yield* strategy.pullRequestForBranch({
      repository: request.repository ?? upstream,
      headRepository: request.headRepository ?? fork,
      headBranch: 'merge-queue',
    })

    return { found, calls: replaying.graphqlCalls() }
  })

describe('GitHubStrategy.pullRequestForBranch', () => {
  it.effect('asks the repository for pull requests whose head is the branch, newest first, and maps the one it finds', () =>
    Effect.gen(function* () {
      const { found, calls } = yield* findWith(() => branchAnswer([branchNode()]))

      expect(calls).toEqual([{ operationName: 'PrCockpitBranchPullRequests', variables: { owner: 'octo-org', name: 'octo-repo', headRefName: 'merge-queue' } }])
      expect(found.pullRequest?.entry).toMatchObject({
        repository: upstream,
        number: 7,
        state: 'open',
        headBranch: 'merge-queue',
        isCrossRepository: true,
        headRepositoryOwner: 'grace',
        checksState: 'passing',
        reviewDecision: 'review-required',
        involvement: 'review-requested',
        changeSize: { additions: 120, deletions: 8, changedFiles: 5 },
      })
      expect(found.pullRequest?.closedAt).toBeNull()
      expect(GITHUB_BRANCH_PULL_REQUESTS_QUERY).toMatch(/\bisCrossRepository\b/u)
      expect(GITHUB_BRANCH_PULL_REQUESTS_QUERY).toMatch(/\bheadRepositoryOwner \{ login \}/u)
    }),
  )

  it.effect('keeps only pull requests whose head lives in the head repository: another fork’s branch of the same name is not the thread’s', () =>
    Effect.gen(function* () {
      const { found } = yield* findWith(() =>
        branchAnswer([
          branchNode({ number: 9, headRepository: { name: 'octo-repo', owner: { login: 'linus' } } }),
          branchNode({ number: 7, headRepository: null }),
        ]),
      )

      expect(found.pullRequest).toBeNull()
    }),
  )

  it.effect('prefers the newest open pull request over a newer closed one, with when that one closed', () =>
    Effect.gen(function* () {
      const { found } = yield* findWith(() =>
        branchAnswer([
          branchNode({ number: 9, state: 'MERGED', createdAt: '2026-12-11T09:00:00Z', closedAt: '2026-12-12T09:00:00Z' }),
          branchNode({ number: 7, state: 'OPEN', createdAt: '2026-12-10T09:00:00Z' }),
        ]),
      )
      expect(found.pullRequest?.entry.number).toBe(7)

      const { found: onlyMerged } = yield* findWith(() =>
        branchAnswer([branchNode({ number: 9, state: 'MERGED', createdAt: '2026-12-11T09:00:00Z', closedAt: '2026-12-12T09:00:00Z' })]),
      )
      expect(onlyMerged.pullRequest?.closedAt).toEqual(DateTime.makeUnsafe('2026-12-12T09:00:00Z'))
    }),
  )

  it.effect('reports the answer’s rate limit, and a repository GitHub does not show', () =>
    Effect.gen(function* () {
      const rateLimit = ForgeRateLimit.make({ host, resource: 'graphql', limit: 5000, remaining: 4975, resetAt: DateTime.makeUnsafe('2026-12-13T13:00:00Z') })
      const { found } = yield* findWith(() => branchAnswer([], rateLimit))
      expect(found).toEqual({ pullRequest: null, rateLimit: Option.some(rateLimit) })

      const missing = yield* Effect.flip(
        findWith(() => ({
          _tag: 'Answer',
          data: { repository: null },
          errors: [{ message: "Could not resolve to a Repository with the name 'octo-org/octo-repo'.", type: 'NOT_FOUND' }],
        })),
      )
      expect(missing._tag).toBe('ForgeRepositoryNotFound')
    }),
  )
})

describe('GitHubStrategy.pullRequestTargetFromUrl', () => {
  it.effect('reads owner, name and number from a pull request’s page, and nothing from any other page', () =>
    Effect.gen(function* () {
      const strategy = yield* makeGitHubStrategy(makeReplayingGitHubPort({ viewer: 'ada', answer: () => branchAnswer([]) }).port)

      expect(strategy.pullRequestTargetFromUrl(new URL('https://github.com/octo-org/octo-repo/pull/7/files#diff'))).toEqual(
        Option.some({ host, repository: 'octo-org/octo-repo', number: 7 }),
      )
      expect(strategy.pullRequestTargetFromUrl(new URL('https://github.com/octo-org/octo-repo/issues/7'))).toEqual(Option.none())
      expect(strategy.pullRequestTargetFromUrl(new URL('https://github.com/octo-org/octo-repo/pull/0'))).toEqual(Option.none())
      expect(strategy.pullRequestTargetFromUrl(new URL('https://gitlab.com/octo-org/octo-repo/pull/7'))).toEqual(Option.none())
    }),
  )
})
