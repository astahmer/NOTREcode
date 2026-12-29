import { Effect, Match, Option, Schema } from 'effect'
import type { PullRequestActionResult } from '../../domain/pull-request-action.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { repositoryOfTarget } from '../../domain/pull-request-target.ts'
import { ForgeRequestFailed } from '../forge/forge-strategy.ts'
import type { ForgeError, ForgePullRequestNotFound } from '../forge/forge-strategy.ts'
import { resultOfGitHubRefusal } from './github-pull-request-actions.ts'
import type { GitHubGraphqlResponse, GitHubGraphqlVariables } from './github-port.ts'

const GITHUB_PULL_REQUEST_BRANCH_TO_DELETE_QUERY = `query PrCockpitPullRequestBranchToDelete($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state
      headRefName
      baseRefName
      headRefOid
      headRepository {
        id
        nameWithOwner
        viewerPermission
      }
    }
  }
}`

const GITHUB_PULL_REQUEST_SOURCE_BRANCH_QUERY = `query PrCockpitPullRequestSourceBranch($repositoryId: ID!, $ref: String!, $branch: String!) {
  node(id: $repositoryId) {
    __typename
    ... on Repository {
      defaultBranchRef {
        name
      }
      ref(qualifiedName: $ref) {
        target {
          oid
        }
        refUpdateRule {
          allowsDeletions
        }
        associatedPullRequests(states: [OPEN], first: 100) {
          pageInfo {
            hasNextPage
          }
          nodes {
            number
            repository {
              nameWithOwner
            }
          }
        }
      }
      headUses: pullRequests(headRefName: $branch, states: [OPEN], first: 100) {
        pageInfo {
          hasNextPage
        }
        nodes {
          number
          headRepository {
            id
          }
        }
      }
      baseUses: pullRequests(baseRefName: $branch, states: [OPEN], first: 100) {
        pageInfo {
          hasNextPage
        }
        nodes {
          number
        }
      }
    }
  }
}`

const GITHUB_PULL_REQUEST_BRANCH_IN_BASE_QUERY = `query PrCockpitPullRequestBranchInBase($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    headUses: pullRequests(headRefName: $branch, states: [OPEN], first: 100) {
      pageInfo {
        hasNextPage
      }
      nodes {
        number
        headRepository {
          id
        }
      }
    }
  }
}`

const GITHUB_PULL_REQUEST_BRANCH_HEAD_QUERY = `query PrCockpitPullRequestBranchHead($repositoryId: ID!, $ref: String!) {
  node(id: $repositoryId) {
    __typename
    ... on Repository {
      ref(qualifiedName: $ref) {
        target {
          oid
        }
      }
    }
  }
}`

const GITHUB_DELETE_PULL_REQUEST_BRANCH_MUTATION = `mutation PrCockpitDeletePullRequestBranch($input: UpdateRefsInput!) {
  updateRefs(input: $input) {
    clientMutationId
  }
}`

const GitHubBranchDeletionPullRequest = Schema.Struct({
  state: Schema.Literals(['OPEN', 'CLOSED', 'MERGED']),
  headRefName: Schema.String,
  baseRefName: Schema.String,
  headRefOid: Schema.String,
  headRepository: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      nameWithOwner: Schema.String,
      viewerPermission: Schema.NullOr(Schema.Literals(['ADMIN', 'MAINTAIN', 'WRITE', 'TRIAGE', 'READ'])),
    }),
  ),
})

const GitHubBranchDeletionTargetData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(GitHubBranchDeletionPullRequest),
    }),
  ),
})

const GitHubBranchPullRequestHeadUse = Schema.Struct({
  number: Schema.Int,
  headRepository: Schema.NullOr(Schema.Struct({ id: Schema.String })),
})

const GitHubBranchPullRequestHeadUses = Schema.Struct({
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
  nodes: Schema.Array(GitHubBranchPullRequestHeadUse),
})
type GitHubBranchPullRequestHeadUses = typeof GitHubBranchPullRequestHeadUses.Type

const GitHubBranchPullRequestTargetUses = Schema.Struct({
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
  nodes: Schema.Array(Schema.Struct({ number: Schema.Int })),
})
type GitHubBranchPullRequestTargetUses = typeof GitHubBranchPullRequestTargetUses.Type

const GitHubBranchPullRequestAssociatedUses = Schema.Struct({
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
  nodes: Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      repository: Schema.Struct({ nameWithOwner: Schema.String }),
    }),
  ),
})
type GitHubBranchPullRequestAssociatedUses = typeof GitHubBranchPullRequestAssociatedUses.Type

const GitHubSourceBranchRepository = Schema.Struct({
  __typename: Schema.Literal('Repository'),
  defaultBranchRef: Schema.NullOr(Schema.Struct({ name: Schema.String })),
  ref: Schema.NullOr(
    Schema.Struct({
      target: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
      refUpdateRule: Schema.NullOr(Schema.Struct({ allowsDeletions: Schema.Boolean })),
      associatedPullRequests: GitHubBranchPullRequestAssociatedUses,
    }),
  ),
  headUses: GitHubBranchPullRequestHeadUses,
  baseUses: GitHubBranchPullRequestTargetUses,
})

const GitHubPullRequestSourceBranchData = Schema.Struct({
  node: Schema.NullOr(GitHubSourceBranchRepository),
})

const GitHubPullRequestBranchInBaseData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      headUses: GitHubBranchPullRequestHeadUses,
    }),
  ),
})

const GitHubPullRequestBranchHeadData = Schema.Struct({
  node: Schema.NullOr(
    Schema.Struct({
      __typename: Schema.Literal('Repository'),
      ref: Schema.NullOr(
        Schema.Struct({
          target: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
        }),
      ),
    }),
  ),
})

const GitHubDeletePullRequestBranchData = Schema.Struct({
  updateRefs: Schema.NullOr(Schema.Struct({ clientMutationId: Schema.NullOr(Schema.String) })),
})

const decodeTarget = Schema.decodeUnknownEffect(GitHubBranchDeletionTargetData)
const decodeSourceBranch = Schema.decodeUnknownEffect(GitHubPullRequestSourceBranchData)
const decodeBranchInBase = Schema.decodeUnknownEffect(GitHubPullRequestBranchInBaseData)
const decodeBranchHead = Schema.decodeUnknownEffect(GitHubPullRequestBranchHeadData)
const decodeDeleteBranch = Schema.decodeUnknownOption(GitHubDeletePullRequestBranchData)

const acceptedDeleteBranch = (data: typeof Schema.Json.Type): boolean => Option.exists(decodeDeleteBranch(data), answer => answer.updateRefs !== null)

export type GitHubBranchDeletionMutationOutcome =
  | { readonly _tag: 'Accepted'; readonly data: unknown }
  | { readonly _tag: 'Unconfirmed'; readonly message: string }
  | { readonly _tag: 'Forbidden'; readonly message: string }
  | { readonly _tag: 'Refused'; readonly message: string }
  | { readonly _tag: 'NotFound'; readonly message: string }

export interface GitHubBranchDeletionContext {
  readonly runReadQuery: (query: string, variables: GitHubGraphqlVariables) => Effect.Effect<GitHubGraphqlResponse, ForgeError>
  readonly sendMutation: (
    pullRequest: PullRequestTarget,
    what: { readonly name: string; readonly lost: string },
    mutation: string,
    variables: GitHubGraphqlVariables,
    accepted: (data: typeof Schema.Json.Type) => boolean,
  ) => Effect.Effect<GitHubBranchDeletionMutationOutcome, ForgeError | ForgePullRequestNotFound>
  readonly unreadableAnswer: (what: string, response: GitHubGraphqlResponse, reason: string) => ForgeError
  readonly missingPullRequest: (pullRequest: PullRequestTarget, response: GitHubGraphqlResponse) => ForgeError | ForgePullRequestNotFound
}

const ZERO_OID = '0000000000000000000000000000000000000000'

const openPullRequestMessage = (number: number): string => `Close or merge pull request #${number} before deleting its source branch.`
const branchInUseMessage = (number: number, repository?: string, pullRequestRepository?: string): string => {
  const reference =
    repository !== undefined && pullRequestRepository !== undefined && repository.toLowerCase() !== pullRequestRepository.toLowerCase()
      ? `${repository}#${number}`
      : `#${number}`
  return `Pull request ${reference} is still open and uses this branch.`
}
const uncheckedOpenPullRequestsMessage = (branch: string): string =>
  `GitHub showed more than 100 open pull requests with the branch name ${branch}; we could not check them all for one that uses this branch, so nothing was deleted.`
const incompleteSourceBranchMessage = (number: number): string => `GitHub did not report a complete source branch for pull request #${number}.`
const unsafeBranchMessage = 'The source branch is a default or base branch and cannot be deleted here.'
const protectedBranchMessage = (branch: string, repository: string): string => `Branch protection on ${repository} does not allow ${branch} to be deleted.`
const noWriteMessage = (branch: string, repository: string): string => `Your GitHub permissions on ${repository} do not let you delete branch ${branch}.`
const unknownCommitMessage = (branch: string, repository: string): string =>
  `GitHub did not report the commit of branch ${branch} in ${repository}; nothing was deleted.`
const newCommitsMessage = 'The source branch has new commits and was not deleted.'

const mayWrite = (permission: string | null): boolean => permission === 'ADMIN' || permission === 'MAINTAIN' || permission === 'WRITE'

const blocked = (message: string): PullRequestActionResult => ({ _tag: 'Blocked', message })

const errorsReason = (response: GitHubGraphqlResponse): string => response.errors.map(error => error.message).join('; ')

const failOnErrors = (context: GitHubBranchDeletionContext, what: string, response: GitHubGraphqlResponse) =>
  response.errors.length === 0 ? Effect.void : Effect.fail(context.unreadableAnswer(what, response, `GitHub answered with errors: ${errorsReason(response)}`))

const openNumbersOf = (...uses: ReadonlyArray<GitHubBranchPullRequestTargetUses>): ReadonlyArray<number> =>
  [...new Set(uses.flatMap(use => use.nodes.map(node => node.number)))].sort((left, right) => left - right)

const openAssociatedUsesOf = (uses: GitHubBranchPullRequestAssociatedUses) => [...uses.nodes].sort((left, right) => left.number - right.number)

const matchingHeadUses = (uses: GitHubBranchPullRequestHeadUses, repositoryId: string) => {
  const numbers = uses.nodes.flatMap(node => (node.headRepository?.id === repositoryId ? [node.number] : []))
  return { numbers, unclear: numbers.length === 0 && uses.pageInfo.hasNextPage }
}

const readBranchTarget = Effect.fnUntraced(function* (context: GitHubBranchDeletionContext, pullRequest: PullRequestTarget) {
  const { owner, name } = repositoryOfTarget(pullRequest)
  const response = yield* context.runReadQuery(GITHUB_PULL_REQUEST_BRANCH_TO_DELETE_QUERY, { owner, name, number: pullRequest.number })
  const data = yield* decodeTarget(response.data).pipe(Effect.mapError(error => context.unreadableAnswer('branch pull request', response, error.message)))
  const repository = data.repository
  if (repository === null || repository.pullRequest === null) {
    return yield* context.missingPullRequest(pullRequest, response)
  }
  yield* failOnErrors(context, 'branch pull request', response)

  return repository.pullRequest
})

const readSourceBranch = Effect.fnUntraced(function* (context: GitHubBranchDeletionContext, repositoryId: string, ref: string, branch: string) {
  const response = yield* context.runReadQuery(GITHUB_PULL_REQUEST_SOURCE_BRANCH_QUERY, { repositoryId, ref, branch })
  const data = yield* decodeSourceBranch(response.data).pipe(Effect.mapError(error => context.unreadableAnswer('source branch', response, error.message)))
  yield* failOnErrors(context, 'source branch', response)

  return data.node
})

const readBaseOpenNumbers = Effect.fnUntraced(function* (
  context: GitHubBranchDeletionContext,
  pullRequest: PullRequestTarget,
  branch: string,
  headRepositoryId: string,
) {
  const { owner, name } = repositoryOfTarget(pullRequest)
  const response = yield* context.runReadQuery(GITHUB_PULL_REQUEST_BRANCH_IN_BASE_QUERY, { owner, name, branch })
  const data = yield* decodeBranchInBase(response.data).pipe(
    Effect.mapError(error => context.unreadableAnswer('base repository open pull requests', response, error.message)),
  )
  yield* failOnErrors(context, 'base repository open pull requests', response)
  if (data.repository === null) {
    return yield* context.unreadableAnswer('base repository open pull requests', response, `no repository ${pullRequest.repository}`)
  }

  return matchingHeadUses(data.repository.headUses, headRepositoryId)
})

type PresentBranch = { readonly _tag: 'RepositoryMissing' } | { readonly _tag: 'BranchGone' } | { readonly _tag: 'BranchPresent'; readonly oid: string | null }

const readPresentBranch = Effect.fnUntraced(function* (
  context: GitHubBranchDeletionContext,
  repositoryId: string,
  ref: string,
): Effect.fn.Return<PresentBranch, ForgeError> {
  const response = yield* context.runReadQuery(GITHUB_PULL_REQUEST_BRANCH_HEAD_QUERY, { repositoryId, ref })
  const data = yield* decodeBranchHead(response.data).pipe(Effect.mapError(error => context.unreadableAnswer('branch head', response, error.message)))
  yield* failOnErrors(context, 'branch head', response)

  if (data.node === null) {
    return { _tag: 'RepositoryMissing' } as const
  }
  if (data.node.ref === null) {
    return { _tag: 'BranchGone' } as const
  }
  return { _tag: 'BranchPresent', oid: data.node.ref.target?.oid ?? null } as const
})

export const deleteGitHubHeadBranch = Effect.fn('github head branch delete')(function* (
  context: GitHubBranchDeletionContext,
  pullRequest: PullRequestTarget,
  deletion: { readonly expectedHeadSha: string },
): Effect.fn.Return<PullRequestActionResult, ForgeError | ForgePullRequestNotFound> {
  const target = yield* readBranchTarget(context, pullRequest)
  if (target.state === 'OPEN') {
    return blocked(openPullRequestMessage(pullRequest.number))
  }
  const headRepository = target.headRepository
  if (headRepository === null || headRepository.id === '' || headRepository.nameWithOwner === '' || target.headRefName === '' || target.headRefOid === '') {
    return blocked(incompleteSourceBranchMessage(pullRequest.number))
  }
  if (target.headRefName === target.baseRefName) {
    return blocked(unsafeBranchMessage)
  }
  if (!mayWrite(headRepository.viewerPermission)) {
    return { _tag: 'NotPermitted', message: noWriteMessage(target.headRefName, headRepository.nameWithOwner) }
  }
  const ref = `refs/heads/${target.headRefName}`
  const sourceRepository = yield* readSourceBranch(context, headRepository.id, ref, target.headRefName)
  if (sourceRepository === null) {
    return blocked(incompleteSourceBranchMessage(pullRequest.number))
  }
  const branchRef = sourceRepository.ref
  if (branchRef === null) {
    return { _tag: 'Done' }
  }
  if (sourceRepository.defaultBranchRef === null || target.headRefName === sourceRepository.defaultBranchRef.name) {
    return blocked(unsafeBranchMessage)
  }
  if (branchRef.target === null) {
    return blocked(unknownCommitMessage(target.headRefName, headRepository.nameWithOwner))
  }
  if (branchRef.target.oid !== deletion.expectedHeadSha) {
    return blocked(newCommitsMessage)
  }
  if (branchRef.refUpdateRule !== null && !branchRef.refUpdateRule.allowsDeletions) {
    return blocked(protectedBranchMessage(target.headRefName, headRepository.nameWithOwner))
  }
  const headUses = matchingHeadUses(sourceRepository.headUses, headRepository.id)
  const firstHeadOpen = headUses.numbers[0]
  if (firstHeadOpen !== undefined) {
    return blocked(branchInUseMessage(firstHeadOpen))
  }
  if (headUses.unclear) {
    return blocked(uncheckedOpenPullRequestsMessage(target.headRefName))
  }
  const baseOpenNumbers = openNumbersOf(sourceRepository.baseUses)
  const firstBaseOpen = baseOpenNumbers[0]
  if (firstBaseOpen !== undefined) {
    return blocked(branchInUseMessage(firstBaseOpen))
  }
  if (sourceRepository.baseUses.pageInfo.hasNextPage) {
    return blocked(uncheckedOpenPullRequestsMessage(target.headRefName))
  }
  const firstAssociatedOpen = openAssociatedUsesOf(branchRef.associatedPullRequests)[0]
  if (firstAssociatedOpen !== undefined) {
    return blocked(branchInUseMessage(firstAssociatedOpen.number, firstAssociatedOpen.repository.nameWithOwner, pullRequest.repository))
  }
  if (branchRef.associatedPullRequests.pageInfo.hasNextPage) {
    return blocked(uncheckedOpenPullRequestsMessage(target.headRefName))
  }
  if (headRepository.nameWithOwner.toLowerCase() !== pullRequest.repository.toLowerCase()) {
    const baseHeadUses = yield* readBaseOpenNumbers(context, pullRequest, target.headRefName, headRepository.id)
    const firstBaseOpen = baseHeadUses.numbers[0]
    if (firstBaseOpen !== undefined) {
      return blocked(branchInUseMessage(firstBaseOpen))
    }
    if (baseHeadUses.unclear) {
      return blocked(uncheckedOpenPullRequestsMessage(target.headRefName))
    }
  }
  const outcome = yield* context.sendMutation(
    pullRequest,
    { name: 'updateRefs', lost: `the deletion of branch ${target.headRefName} from` },
    GITHUB_DELETE_PULL_REQUEST_BRANCH_MUTATION,
    {
      input: {
        repositoryId: headRepository.id,
        refUpdates: [{ name: ref, beforeOid: deletion.expectedHeadSha, afterOid: ZERO_OID }],
      },
    },
    acceptedDeleteBranch,
  )
  const afterForbiddenOrRefused = (outcome: Extract<GitHubBranchDeletionMutationOutcome, { readonly _tag: 'Forbidden' | 'Refused' }>) =>
    Effect.gen(function* () {
      const after = yield* Effect.result(readPresentBranch(context, headRepository.id, ref))
      if (after._tag === 'Success') {
        if (after.success._tag === 'BranchGone') {
          return { _tag: 'Done' } satisfies PullRequestActionResult
        }
        if (after.success._tag === 'BranchPresent' && after.success.oid !== null && after.success.oid !== deletion.expectedHeadSha) {
          return blocked(newCommitsMessage)
        }
      }

      return resultOfGitHubRefusal(outcome)
    })
  return yield* Match.valueTags(outcome, {
    Accepted: () => Effect.succeed({ _tag: 'Done' } satisfies PullRequestActionResult),
    Unconfirmed: () =>
      Effect.fail(
        new ForgeRequestFailed({
          host: pullRequest.host,
          message: `GitHub did not confirm whether branch ${target.headRefName} was deleted from ${headRepository.nameWithOwner} on ${pullRequest.repository}#${pullRequest.number}.`,
          unknown: true,
        }),
      ),
    Forbidden: afterForbiddenOrRefused,
    Refused: afterForbiddenOrRefused,
    NotFound: outcome =>
      Effect.gen(function* () {
        const after = yield* Effect.result(readPresentBranch(context, headRepository.id, ref))
        if (after._tag === 'Failure') {
          return yield* after.failure
        }
        if (after.success._tag === 'BranchGone') {
          return { _tag: 'Done' } satisfies PullRequestActionResult
        }
        if (after.success._tag === 'BranchPresent' && after.success.oid !== null && after.success.oid !== deletion.expectedHeadSha) {
          return blocked(newCommitsMessage)
        }

        return blocked(outcome.message)
      }),
  })
})
