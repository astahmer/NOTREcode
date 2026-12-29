import { Option, Schema } from 'effect'
import { repositoryKey } from '../../domain/forge-repository.ts'
import type { ForgeHost, RepositoryRef } from '../../domain/forge-repository.ts'
import type { BranchPullRequest } from '../../domain/branch-pull-request.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { GitHubSearchPullRequest, toPullRequestListEntry } from './github-pull-request-mapping.ts'
import type { GitHubEntryContext } from './github-pull-request-mapping.ts'

/** GitHub matches the head's name in every repository, forks included; `headRepository` tells them apart. */
export const GITHUB_BRANCH_PULL_REQUESTS_QUERY = `query PrCockpitBranchPullRequests($owner: String!, $name: String!, $headRefName: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(headRefName: $headRefName, first: 20, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        number title url state isDraft createdAt updatedAt closedAt
        additions deletions changedFiles
        headRefName baseRefName isCrossRepository mergeable reviewDecision
        headRepositoryOwner { login }
        author { login avatarUrl }
        repository { name owner { login } }
        headRepository { name owner { login } }
        labels(first: 20) { nodes { name color } }
        reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`

const GitHubBranchPullRequest = Schema.Struct({
  ...GitHubSearchPullRequest.fields,
  closedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  headRepository: Schema.NullOr(Schema.Struct({ name: Schema.String, owner: Schema.Struct({ login: Schema.String }) })),
})

export const GitHubBranchPullRequestsData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ pullRequests: Schema.Struct({ nodes: Schema.Array(Schema.NullOr(GitHubBranchPullRequest)) }) })),
})
export type GitHubBranchPullRequestsData = typeof GitHubBranchPullRequestsData.Type

export const toBranchPullRequests = (
  nodes: NonNullable<GitHubBranchPullRequestsData['repository']>['pullRequests']['nodes'],
  headRepository: RepositoryRef,
  context: GitHubEntryContext,
): ReadonlyArray<BranchPullRequest> =>
  nodes.flatMap(node => {
    if (node === null || node.headRepository === null) {
      return []
    }
    const head: RepositoryRef = { host: context.host, owner: node.headRepository.owner.login, name: node.headRepository.name }
    return repositoryKey(head) === repositoryKey(headRepository) ? [{ entry: toPullRequestListEntry(node, context), closedAt: node.closedAt }] : []
  })

const GITHUB_PULL_REQUEST_PATH = /^\/(?<owner>[^/]+)\/(?<name>[^/]+)\/pull\/(?<number>\d{1,9})(?:\/.*)?$/u

const decodeTarget = Schema.decodeUnknownOption(PullRequestTarget)

export const gitHubPullRequestTargetFromUrl = (host: ForgeHost, url: URL): Option.Option<PullRequestTarget> => {
  if (url.hostname.toLowerCase() !== host) {
    return Option.none()
  }
  const groups = GITHUB_PULL_REQUEST_PATH.exec(url.pathname)?.groups
  return groups === undefined ? Option.none() : decodeTarget({ host, repository: `${groups.owner}/${groups.name}`, number: Number(groups.number) })
}
