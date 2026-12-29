import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import type { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { ForgePullRequestNotFound, ForgeRequestFailed, ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import type { ForgeError } from '../../../src/server/forge/forge-strategy.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay, ReplayedGraphqlCall } from '../../support/replaying-github-port.ts'
import { deleteGitHubHeadBranch } from '../../../src/server/github/github-branch-deletion.ts'
import type { GitHubBranchDeletionContext, GitHubBranchDeletionMutationOutcome } from '../../../src/server/github/github-branch-deletion.ts'
import { gitHubActionRefusalOf } from '../../../src/server/github/github-pull-request-actions.ts'
import { GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import type { GitHubGraphqlResponse, GitHubPort, GitHubPortError } from '../../../src/server/github/github-port.ts'

const host = ForgeHost.make('github.com')

const isJsonAnswer = Schema.is(Schema.Json)
const target = makePullRequestTarget(7)
const head = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const newHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
const repositoryId = 'R_kgDOHeadRepo'
const ref = 'refs/heads/feat/delete'
const zeroOid = '0000000000000000000000000000000000000000'

type ViewerPermission = 'ADMIN' | 'MAINTAIN' | 'WRITE' | 'TRIAGE' | 'READ' | null

interface HeadRepositoryFixture {
  readonly id: string
  readonly nameWithOwner: string
  readonly viewerPermission: ViewerPermission
}

const defaultHeadRepository: HeadRepositoryFixture = {
  id: repositoryId,
  nameWithOwner: 'octo-org/octo-repo',
  viewerPermission: 'WRITE',
}

const forkHeadRepository: HeadRepositoryFixture = {
  id: 'R_kgDOForkRepo',
  nameWithOwner: 'grace/octo-repo',
  viewerPermission: 'ADMIN',
}

interface PullRequestFields {
  readonly state?: 'OPEN' | 'CLOSED' | 'MERGED'
  readonly headRefName?: string
  readonly baseRefName?: string
  readonly headRefOid?: string
  readonly headRepository?: HeadRepositoryFixture | null
}

const pullRequestData = (fields: PullRequestFields = {}) => ({
  repository: {
    pullRequest: {
      state: fields.state ?? 'MERGED',
      headRefName: fields.headRefName ?? 'feat/delete',
      baseRefName: fields.baseRefName ?? 'main',
      headRefOid: fields.headRefOid ?? head,
      headRepository: fields.headRepository === undefined ? defaultHeadRepository : fields.headRepository,
    },
  },
})

const pullRequestAnswer = (fields: PullRequestFields = {}): GraphqlReplay => ({
  _tag: 'Answer',
  data: pullRequestData(fields),
})

interface AssociatedUseFixture {
  readonly number: number
  readonly repository?: string
}

const associatedUses = (uses: ReadonlyArray<AssociatedUseFixture> = [], hasNextPage = false) => ({
  pageInfo: { hasNextPage },
  nodes: uses.map(use => ({ number: use.number, repository: { nameWithOwner: use.repository ?? 'octo-org/octo-repo' } })),
})

interface BranchRefFixture {
  readonly target: { readonly oid: string } | null
  readonly refUpdateRule: { readonly allowsDeletions: boolean } | null
  readonly associatedPullRequests: ReturnType<typeof associatedUses>
}

const branchRef = (overrides: Partial<BranchRefFixture> = {}): BranchRefFixture => ({
  target: overrides.target === undefined ? { oid: head } : overrides.target,
  refUpdateRule: overrides.refUpdateRule === undefined ? { allowsDeletions: true } : overrides.refUpdateRule,
  associatedPullRequests: overrides.associatedPullRequests ?? associatedUses(),
})

interface HeadUseFixture {
  readonly number: number
  readonly headRepositoryId?: string | null
}

const headUseNodes = (uses: ReadonlyArray<HeadUseFixture>) =>
  uses.map(use => ({
    number: use.number,
    headRepository: use.headRepositoryId === null ? null : { id: use.headRepositoryId ?? repositoryId },
  }))

interface SourceFields {
  readonly defaultBranchRef?: { readonly name: string } | null
  readonly ref?: BranchRefFixture | null
  readonly associatedPullRequests?: ReadonlyArray<AssociatedUseFixture>
  readonly associatedPullRequestsHasNextPage?: boolean
  readonly headUses?: ReadonlyArray<HeadUseFixture>
  readonly headUsesHasNextPage?: boolean
  readonly baseUses?: ReadonlyArray<number>
  readonly baseUsesHasNextPage?: boolean
}

const sourceRepository = (fields: SourceFields = {}) => ({
  __typename: 'Repository',
  defaultBranchRef: fields.defaultBranchRef === undefined ? { name: 'main' } : fields.defaultBranchRef,
  ref:
    fields.ref === undefined
      ? branchRef({
          associatedPullRequests: associatedUses(fields.associatedPullRequests ?? [], fields.associatedPullRequestsHasNextPage ?? false),
        })
      : fields.ref,
  headUses: { pageInfo: { hasNextPage: fields.headUsesHasNextPage ?? false }, nodes: headUseNodes(fields.headUses ?? []) },
  baseUses: { pageInfo: { hasNextPage: fields.baseUsesHasNextPage ?? false }, nodes: (fields.baseUses ?? []).map(number => ({ number })) },
})

const sourceAnswer = (fields: SourceFields = {}): GraphqlReplay => ({ _tag: 'Answer', data: { node: sourceRepository(fields) } })

const baseHeadUsesAnswer = (fields: { readonly headUses?: ReadonlyArray<HeadUseFixture>; readonly hasNextPage?: boolean } = {}): GraphqlReplay => ({
  _tag: 'Answer',
  data: {
    repository: {
      headUses: { pageInfo: { hasNextPage: fields.hasNextPage ?? false }, nodes: headUseNodes(fields.headUses ?? []) },
    },
  },
})

const deletedAnswer: GraphqlReplay = { _tag: 'Answer', data: { updateRefs: { clientMutationId: null } } }

const branchHeadAnswer = (oid: string): GraphqlReplay => ({
  _tag: 'Answer',
  data: { node: { __typename: 'Repository', ref: { target: { oid } } } },
})

const refusedMutation = (type: string | undefined, message: string): GraphqlReplay => ({
  _tag: 'Answer',
  data: { updateRefs: null },
  errors: [{ message, type }],
})

const contextFor = (port: GitHubPort): GitHubBranchDeletionContext => {
  const toForgeError = (error: GitHubPortError): ForgeError =>
    error._tag === 'GitHubAuthUnavailable'
      ? new ForgeSignInRequired({
          host: port.host,
          reason: error.reason,
          message: error.message,
          hint:
            error.reason === 'cli-missing'
              ? 'Install the GitHub CLI (https://cli.github.com), then run `gh auth login --hostname github.com`.'
              : 'Run `gh auth login --hostname github.com`.',
        })
      : new ForgeRequestFailed({ host: port.host, message: error.message })

  const unreadableAnswer = (what: string, response: GitHubGraphqlResponse, reason: string) =>
    new ForgeRequestFailed({ host: port.host, message: `GitHub ${what} answer unreadable: ${response.errors[0]?.message ?? reason}` })

  const missingPullRequest = (pullRequest: PullRequestTarget, response: GitHubGraphqlResponse): ForgeError | ForgePullRequestNotFound => {
    const notFound = response.errors.find(error => error.type === 'NOT_FOUND')
    return notFound === undefined
      ? unreadableAnswer('pull request', response, `no pull request ${pullRequest.repository}#${pullRequest.number}`)
      : new ForgePullRequestNotFound({
          pullRequest,
          message: `GitHub shows no pull request ${port.host}/${pullRequest.repository}#${pullRequest.number}: ${notFound.message}`,
        })
  }

  const sendMutation: GitHubBranchDeletionContext['sendMutation'] = (pullRequest, what, mutation, variables, accepted) =>
    Effect.gen(function* () {
      const sent = yield* Effect.result(port.graphql(mutation, variables))
      if (sent._tag === 'Failure') {
        const error = sent.failure
        if (error._tag === 'GitHubRequestFailed' && (error.status === null || error.status >= 500)) {
          return {
            _tag: 'Unconfirmed',
            message: `GitHub did not confirm ${what.lost} ${pullRequest.repository}#${pullRequest.number}, which may have happened: ${error.message}. Read the pull request again before you retry.`,
          } satisfies GitHubBranchDeletionMutationOutcome
        }
        return yield* toForgeError(error)
      }

      const response = sent.success
      if (isJsonAnswer(response.data) && accepted(response.data)) {
        return { _tag: 'Accepted', data: response.data } satisfies GitHubBranchDeletionMutationOutcome
      }
      const refusal = gitHubActionRefusalOf(response.errors)
      if (refusal === null) {
        return { _tag: 'Unconfirmed', message: `GitHub ${what.name} answer unreadable: neither done nor refused` } satisfies GitHubBranchDeletionMutationOutcome
      }
      if (refusal._tag === 'NotFound') {
        return { _tag: 'NotFound', message: refusal.message } satisfies GitHubBranchDeletionMutationOutcome
      }
      return refusal
    })

  return {
    runReadQuery: (query, variables) => port.graphql(query, variables).pipe(Effect.mapError(toForgeError)),
    sendMutation,
    unreadableAnswer,
    missingPullRequest,
  }
}

const runDeletion = (answers: ReadonlyArray<GraphqlReplay>, options: { readonly expectedHeadSha?: string; readonly pullRequest?: PullRequestTarget } = {}) =>
  Effect.gen(function* () {
    let next = 0
    const replaying = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: () => {
        const answer = answers[Math.min(next, answers.length - 1)]
        next += 1
        return answer ?? { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 400, message: 'One call too many' }) }
      },
    })
    const context = contextFor(replaying.port)
    const settled = yield* Effect.result(deleteGitHubHeadBranch(context, options.pullRequest ?? target, { expectedHeadSha: options.expectedHeadSha ?? head }))

    return {
      result: settled._tag === 'Success' ? { _tag: 'Success' as const, success: settled.success } : { _tag: 'Failure' as const, failure: settled.failure },
      calls: replaying.graphqlCalls(),
    }
  })

const mutationCalls = (calls: ReadonlyArray<ReplayedGraphqlCall>): ReadonlyArray<ReplayedGraphqlCall> =>
  calls.filter(call => call.operationName === 'PrCockpitDeletePullRequestBranch')

const expectNoMutation = (calls: ReadonlyArray<ReplayedGraphqlCall>): void => {
  expect(mutationCalls(calls)).toEqual([])
}

describe('deleteGitHubHeadBranch', () => {
  it.effect('deletes the branch pinned to the head commit the person saw, with the exact mutation variables', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer(), sourceAnswer(), deletedAnswer])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls).toEqual([
        { operationName: 'PrCockpitPullRequestBranchToDelete', variables: { owner: 'octo-org', name: 'octo-repo', number: 7 } },
        { operationName: 'PrCockpitPullRequestSourceBranch', variables: { repositoryId, ref, branch: 'feat/delete' } },
        {
          operationName: 'PrCockpitDeletePullRequestBranch',
          variables: {
            input: {
              repositoryId,
              refUpdates: [{ name: ref, beforeOid: head, afterOid: zeroOid }],
            },
          },
        },
      ])
    }),
  )

  it.effect('checks open pull requests in the base repository when the head branch lives in a fork', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        pullRequestAnswer({ headRepository: forkHeadRepository }),
        sourceAnswer(),
        baseHeadUsesAnswer(),
        deletedAnswer,
      ])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestBranchToDelete',
        'PrCockpitPullRequestSourceBranch',
        'PrCockpitPullRequestBranchInBase',
        'PrCockpitDeletePullRequestBranch',
      ])
      expect(calls[2]?.variables).toEqual({ owner: 'octo-org', name: 'octo-repo', branch: 'feat/delete' })
      expect(calls[3]?.variables).toEqual({
        input: {
          repositoryId: 'R_kgDOForkRepo',
          refUpdates: [{ name: ref, beforeOid: head, afterOid: zeroOid }],
        },
      })
    }),
  )

  it.effect('answers done without writing when the branch is already gone', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer({ state: 'CLOSED' }), sourceAnswer({ ref: null })])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'])
      expectNoMutation(calls)
    }),
  )

  it.effect('refuses an open pull request before reading its branch', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer({ state: 'OPEN' })])

      expect(result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'Close or merge pull request #7 before deleting its source branch.' },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete'])
      expectNoMutation(calls)
    }),
  )

  it.effect.each([
    { what: 'the source repository is unknown', fields: { headRepository: null } satisfies PullRequestFields },
    { what: 'the branch name is unknown', fields: { headRefName: '' } satisfies PullRequestFields },
    { what: 'the commit is unknown', fields: { headRefOid: '' } satisfies PullRequestFields },
  ])('refuses when $what', ({ fields }) =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer(fields)])

      expect(result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'GitHub did not report a complete source branch for pull request #7.' },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete'])
      expectNoMutation(calls)
    }),
  )

  it.effect('refuses when the head branch has the same name as the base branch', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer({ headRefName: 'main', baseRefName: 'main' })])

      expect(result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'The source branch is a default or base branch and cannot be deleted here.' },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete'])
      expectNoMutation(calls)
    }),
  )

  it.effect.each([{ permission: 'READ' as const }, { permission: 'TRIAGE' as const }, { permission: null }])(
    'refuses when the viewer has $permission permission on the head repository',
    ({ permission }) =>
      Effect.gen(function* () {
        const { result, calls } = yield* runDeletion([pullRequestAnswer({ headRepository: { ...defaultHeadRepository, viewerPermission: permission } })])

        expect(result).toEqual({
          _tag: 'Success',
          success: {
            _tag: 'NotPermitted',
            message: 'Your GitHub permissions on octo-org/octo-repo do not let you delete branch feat/delete.',
          },
        })
        expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete'])
        expectNoMutation(calls)
      }),
  )

  it.effect('refuses when the head repository is gone', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer(), { _tag: 'Answer', data: { node: null } }])

      expect(result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'GitHub did not report a complete source branch for pull request #7.' },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'])
      expectNoMutation(calls)
    }),
  )

  it.effect.each([
    { what: 'the branch is the default branch', defaultBranchRef: { name: 'feat/delete' } },
    { what: 'the default branch is unknown', defaultBranchRef: null },
  ])('refuses when $what', ({ defaultBranchRef }) =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer(), sourceAnswer({ defaultBranchRef })])

      expect(result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'The source branch is a default or base branch and cannot be deleted here.' },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'])
      expectNoMutation(calls)
    }),
  )

  it.effect('blocks with T3’s words when the branch has commits that are not in the pull request, without writing', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer(), sourceAnswer({ ref: branchRef({ target: { oid: newHead } }) })])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Blocked', message: 'The source branch has new commits and was not deleted.' } })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'])
      expectNoMutation(calls)
    }),
  )

  it.effect('refuses when the branch commit cannot be read', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer(), sourceAnswer({ ref: branchRef({ target: null }) })])

      expect(result).toEqual({
        _tag: 'Success',
        success: {
          _tag: 'Blocked',
          message: 'GitHub did not report the commit of branch feat/delete in octo-org/octo-repo; nothing was deleted.',
        },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'])
      expectNoMutation(calls)
    }),
  )

  it.effect('refuses when branch protection does not allow deletions', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer(), sourceAnswer({ ref: branchRef({ refUpdateRule: { allowsDeletions: false } }) })])

      expect(result).toEqual({
        _tag: 'Success',
        success: {
          _tag: 'Blocked',
          message: 'Branch protection on octo-org/octo-repo does not allow feat/delete to be deleted.',
        },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'])
      expectNoMutation(calls)
    }),
  )

  it.effect.each([
    { what: 'as its source in the head repository', fields: { headUses: [{ number: 8, headRepositoryId: repositoryId }] } satisfies SourceFields },
    { what: 'as its target in the head repository', fields: { baseUses: [8] } satisfies SourceFields },
  ])('refuses when another open pull request uses this branch $what', ({ fields }) =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer(), sourceAnswer(fields)])

      expect(result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'Pull request #8 is still open and uses this branch.' },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'])
      expectNoMutation(calls)
    }),
  )

  it.effect('refuses when the base pull request list is cut, without writing', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer(), sourceAnswer({ baseUses: [], baseUsesHasNextPage: true })])

      expect(result).toEqual({
        _tag: 'Success',
        success: {
          _tag: 'Blocked',
          message:
            'GitHub showed more than 100 open pull requests with the branch name feat/delete; we could not check them all for one that uses this branch, so nothing was deleted.',
        },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'])
      expectNoMutation(calls)
    }),
  )

  it.effect('refuses when another open pull request in a third repository uses this branch, without writing', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        pullRequestAnswer(),
        sourceAnswer({ associatedPullRequests: [{ number: 50, repository: 'octo-org/parent-repo' }] }),
      ])

      expect(result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'Pull request octo-org/parent-repo#50 is still open and uses this branch.' },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'])
      expectNoMutation(calls)
    }),
  )

  it.effect('names an associated open pull request in the pull request repository by its number alone', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        pullRequestAnswer(),
        sourceAnswer({ associatedPullRequests: [{ number: 50, repository: 'octo-org/octo-repo' }] }),
      ])

      expect(result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'Pull request #50 is still open and uses this branch.' },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'])
      expectNoMutation(calls)
    }),
  )

  it.effect('refuses when the associated pull request list is cut, without writing', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer(), sourceAnswer({ associatedPullRequestsHasNextPage: true })])

      expect(result).toEqual({
        _tag: 'Success',
        success: {
          _tag: 'Blocked',
          message:
            'GitHub showed more than 100 open pull requests with the branch name feat/delete; we could not check them all for one that uses this branch, so nothing was deleted.',
        },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'])
      expectNoMutation(calls)
    }),
  )

  it.effect('ignores open pull requests of other forks that only share the branch name in the same repository', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        pullRequestAnswer(),
        sourceAnswer({
          headUses: [
            { number: 9, headRepositoryId: 'R_kgDOOtherFork' },
            { number: 10, headRepositoryId: null },
          ],
        }),
        deletedAnswer,
      ])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestBranchToDelete',
        'PrCockpitPullRequestSourceBranch',
        'PrCockpitDeletePullRequestBranch',
      ])
      expect(mutationCalls(calls)[0]?.variables).toEqual({
        input: {
          repositoryId,
          refUpdates: [{ name: ref, beforeOid: head, afterOid: zeroOid }],
        },
      })
    }),
  )

  it.effect('ignores open pull requests of other forks that only share the branch name for a fork', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        pullRequestAnswer({ headRepository: forkHeadRepository }),
        sourceAnswer({ headUses: [{ number: 9, headRepositoryId: 'R_kgDOOtherFork' }] }),
        baseHeadUsesAnswer({
          headUses: [
            { number: 10, headRepositoryId: 'R_kgDOOtherFork' },
            { number: 12, headRepositoryId: null },
          ],
        }),
        deletedAnswer,
      ])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestBranchToDelete',
        'PrCockpitPullRequestSourceBranch',
        'PrCockpitPullRequestBranchInBase',
        'PrCockpitDeletePullRequestBranch',
      ])
      expect(mutationCalls(calls)[0]?.variables).toEqual({
        input: {
          repositoryId: 'R_kgDOForkRepo',
          refUpdates: [{ name: ref, beforeOid: head, afterOid: zeroOid }],
        },
      })
    }),
  )

  it.effect('refuses when another open pull request in the base repository uses a fork branch', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        pullRequestAnswer({ headRepository: forkHeadRepository }),
        sourceAnswer(),
        baseHeadUsesAnswer({ headUses: [{ number: 11, headRepositoryId: forkHeadRepository.id }] }),
      ])

      expect(result).toEqual({
        _tag: 'Success',
        success: { _tag: 'Blocked', message: 'Pull request #11 is still open and uses this branch.' },
      })
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestBranchToDelete',
        'PrCockpitPullRequestSourceBranch',
        'PrCockpitPullRequestBranchInBase',
      ])
      expectNoMutation(calls)
    }),
  )

  it.effect.each([
    {
      what: 'in the head repository',
      answers: (): ReadonlyArray<GraphqlReplay> => [
        pullRequestAnswer(),
        sourceAnswer({ headUses: [{ number: 9, headRepositoryId: 'R_kgDOOtherFork' }], headUsesHasNextPage: true }),
      ],
      expectedOperations: ['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'],
    },
    {
      what: 'in the base repository of a fork',
      answers: (): ReadonlyArray<GraphqlReplay> => [
        pullRequestAnswer({ headRepository: forkHeadRepository }),
        sourceAnswer(),
        baseHeadUsesAnswer({ headUses: [{ number: 9, headRepositoryId: 'R_kgDOOtherFork' }], hasNextPage: true }),
      ],
      expectedOperations: ['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch', 'PrCockpitPullRequestBranchInBase'],
    },
  ])('refuses when GitHub cannot check every open pull request sharing the branch name $what', ({ answers, expectedOperations }) =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion(answers())

      expect(result).toEqual({
        _tag: 'Success',
        success: {
          _tag: 'Blocked',
          message:
            'GitHub showed more than 100 open pull requests with the branch name feat/delete; we could not check them all for one that uses this branch, so nothing was deleted.',
        },
      })
      expect(calls.map(call => call.operationName)).toEqual(expectedOperations)
      expectNoMutation(calls)
    }),
  )

  it.effect('refuses a partial GraphQL error on the pull request before going on', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        {
          _tag: 'Answer',
          data: pullRequestData(),
          errors: [{ message: 'Something went wrong reading the pull request source', type: undefined }],
        },
      ])

      expect(result._tag).toBe('Failure')
      expect(result._tag === 'Failure' ? result.failure : null).toEqual(
        expect.objectContaining({
          _tag: 'ForgeRequestFailed',
          message: expect.stringContaining('Something went wrong reading the pull request source'),
        }),
      )
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete'])
      expectNoMutation(calls)
    }),
  )

  it.effect('refuses a partial GraphQL error on the source branch before going on', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        pullRequestAnswer(),
        {
          _tag: 'Answer',
          data: { node: sourceRepository() },
          errors: [{ message: 'Something went wrong reading branch protection', type: undefined }],
        },
      ])

      expect(result._tag).toBe('Failure')
      expect(result._tag === 'Failure' ? result.failure : null).toEqual(
        expect.objectContaining({
          _tag: 'ForgeRequestFailed',
          message: expect.stringContaining('Something went wrong reading branch protection'),
        }),
      )
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete', 'PrCockpitPullRequestSourceBranch'])
      expectNoMutation(calls)
    }),
  )

  it.effect('reports a pull request GitHub does not show as not found before reading its branch', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        {
          _tag: 'Answer',
          data: { repository: null },
          errors: [{ message: 'Could not resolve to a PullRequest with the number of 7.', type: 'NOT_FOUND' }],
        },
      ])

      expect(result._tag).toBe('Failure')
      expect(result._tag === 'Failure' ? result.failure._tag : null).toBe('ForgePullRequestNotFound')
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestBranchToDelete'])
      expectNoMutation(calls)
    }),
  )

  it.effect('re-reads the branch and blocks with new-commits words when GitHub refuses the write and the branch moved', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        pullRequestAnswer(),
        sourceAnswer(),
        refusedMutation('UNPROCESSABLE', 'Cannot delete ref because it has changed since it was read.'),
        branchHeadAnswer(newHead),
      ])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Blocked', message: 'The source branch has new commits and was not deleted.' } })
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestBranchToDelete',
        'PrCockpitPullRequestSourceBranch',
        'PrCockpitDeletePullRequestBranch',
        'PrCockpitPullRequestBranchHead',
      ])
      expect(calls[3]?.variables).toEqual({ repositoryId, ref })
    }),
  )

  it.effect('answers done without writing when the mutation says NOT_FOUND and the branch is gone', () =>
    Effect.gen(function* () {
      const notFound = 'Could not resolve to a Repository with the name R_kgDOHeadRepo.'
      const { result, calls } = yield* runDeletion([
        pullRequestAnswer(),
        sourceAnswer(),
        refusedMutation('NOT_FOUND', notFound),
        { _tag: 'Answer', data: { node: { __typename: 'Repository', ref: null } } },
      ])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestBranchToDelete',
        'PrCockpitPullRequestSourceBranch',
        'PrCockpitDeletePullRequestBranch',
        'PrCockpitPullRequestBranchHead',
      ])
    }),
  )

  it.effect('blocks with new-commits words when the mutation says NOT_FOUND and the branch points elsewhere', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        pullRequestAnswer(),
        sourceAnswer(),
        refusedMutation('NOT_FOUND', 'Could not resolve to a Ref.'),
        branchHeadAnswer(newHead),
      ])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Blocked', message: 'The source branch has new commits and was not deleted.' } })
      expect(calls.map(call => call.operationName)).toContain('PrCockpitPullRequestBranchHead')
    }),
  )

  it.effect.each([
    {
      what: 'the branch still points at the same commit',
      read: branchHeadAnswer(head),
    },
    {
      what: 'the branch commit is unknown',
      read: { _tag: 'Answer', data: { node: { __typename: 'Repository', ref: { target: null } } } } satisfies GraphqlReplay,
    },
    {
      what: 'the repository does not answer',
      read: { _tag: 'Answer', data: { node: null } } satisfies GraphqlReplay,
    },
  ])('blocks with GitHub’s words when the mutation says NOT_FOUND and $what', ({ read }) =>
    Effect.gen(function* () {
      const message = 'Could not resolve to a Repository with the name R_kgDOHeadRepo.'
      const { result, calls } = yield* runDeletion([pullRequestAnswer(), sourceAnswer(), refusedMutation('NOT_FOUND', message), read])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Blocked', message } })
      expect(calls.map(call => call.operationName)).toContain('PrCockpitPullRequestBranchHead')
    }),
  )

  it.effect('fails, and never says done, when the mutation says NOT_FOUND and reading the branch fails', () =>
    Effect.gen(function* () {
      const { result } = yield* runDeletion([
        pullRequestAnswer(),
        sourceAnswer(),
        refusedMutation('NOT_FOUND', 'Could not resolve to a Ref.'),
        { _tag: 'Answer', data: { node: null }, errors: [{ message: 'Something went wrong reading the branch', type: undefined }] },
      ])

      expect(result._tag).toBe('Failure')
      expect(result._tag === 'Failure' ? result.failure : null).toEqual(
        expect.objectContaining({ _tag: 'ForgeRequestFailed', message: expect.stringContaining('Something went wrong reading the branch') }),
      )
    }),
  )

  it.effect.each([
    {
      type: 'FORBIDDEN' as const,
      message: 'ada does not have the correct permissions to execute `UpdateRefs`',
      expected: { _tag: 'NotPermitted', message: 'ada does not have the correct permissions to execute `UpdateRefs`' },
    },
    {
      type: 'UNPROCESSABLE' as const,
      message: 'Ref is protected by a repository ruleset.',
      expected: { _tag: 'Blocked', message: 'Ref is protected by a repository ruleset.' },
    },
  ])('returns GitHub’s words when the write is refused with $type and the branch did not move', ({ type, message, expected }) =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer(), sourceAnswer(), refusedMutation(type, message), branchHeadAnswer(head)])

      expect(result).toEqual({ _tag: 'Success', success: expected })
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestBranchToDelete',
        'PrCockpitPullRequestSourceBranch',
        'PrCockpitDeletePullRequestBranch',
        'PrCockpitPullRequestBranchHead',
      ])
    }),
  )

  it.effect.each([
    { type: 'FORBIDDEN' as const, message: 'ada does not have the correct permissions to execute `UpdateRefs`' },
    { type: 'UNPROCESSABLE' as const, message: 'Ref is protected by a repository ruleset.' },
  ])('answers done after a $type refusal when the branch is already gone', ({ type, message }) =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        pullRequestAnswer(),
        sourceAnswer(),
        refusedMutation(type, message),
        { _tag: 'Answer', data: { node: { __typename: 'Repository', ref: null } } },
      ])

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestBranchToDelete',
        'PrCockpitPullRequestSourceBranch',
        'PrCockpitDeletePullRequestBranch',
        'PrCockpitPullRequestBranchHead',
      ])
    }),
  )

  it.effect('marks a lost write answer as unknown and says only that GitHub did not confirm the deletion', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([
        pullRequestAnswer(),
        sourceAnswer(),
        { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 502, message: 'GitHub request failed: graphql answered 502' }) },
      ])

      expect(result._tag).toBe('Failure')
      expect(result._tag === 'Failure' ? result.failure : null).toEqual(
        expect.objectContaining({
          _tag: 'ForgeRequestFailed',
          unknown: true,
          message: 'GitHub did not confirm whether branch feat/delete was deleted from octo-org/octo-repo on octo-org/octo-repo#7.',
        }),
      )
      expect(calls.map(call => call.operationName)).toEqual([
        'PrCockpitPullRequestBranchToDelete',
        'PrCockpitPullRequestSourceBranch',
        'PrCockpitDeletePullRequestBranch',
      ])
    }),
  )

  it.effect('marks an unreadable write answer as unknown without claiming the branch remains', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runDeletion([pullRequestAnswer(), sourceAnswer(), { _tag: 'Answer', data: { updateRefs: null } }])

      expect(result._tag).toBe('Failure')
      expect(result._tag === 'Failure' ? result.failure : null).toEqual(
        expect.objectContaining({
          _tag: 'ForgeRequestFailed',
          unknown: true,
          message: 'GitHub did not confirm whether branch feat/delete was deleted from octo-org/octo-repo on octo-org/octo-repo#7.',
        }),
      )
      expect(mutationCalls(calls)).toHaveLength(1)
    }),
  )
})
