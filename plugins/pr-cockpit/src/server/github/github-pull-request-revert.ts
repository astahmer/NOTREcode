import { Effect, Option, Schema } from 'effect'
import type { ForgeHost } from '../../domain/forge-repository.ts'
import type { PullRequestActionResult } from '../../domain/pull-request-action.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { ForgeRequestFailed } from '../forge/forge-strategy.ts'
import type { ForgeError, ForgePullRequestNotFound } from '../forge/forge-strategy.ts'
import { gitHubActionRefusalOf, resultOfGitHubRefusal } from './github-pull-request-actions.ts'
import type { GitHubActionPullRequest, GitHubActionRefusal } from './github-pull-request-actions.ts'
import type { GitHubGraphqlError, GitHubGraphqlVariables } from './github-port.ts'

const GITHUB_REVERT_PULL_REQUEST_MUTATION = `mutation PrCockpitRevertPullRequest($pullRequestId: ID!) {
  revertPullRequest(input: { pullRequestId: $pullRequestId }) {
    revertPullRequest { id }
  }
}`

const GitHubRevertPullRequestData = Schema.Struct({
  revertPullRequest: Schema.NullOr(
    Schema.Struct({
      revertPullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String })),
    }),
  ),
})

const decodeRevertData = Schema.decodeUnknownOption(GitHubRevertPullRequestData)

type GitHubRevertMutationOutcome =
  | { readonly _tag: 'Accepted'; readonly data: unknown }
  | { readonly _tag: 'Unconfirmed'; readonly message: string; readonly words?: string }
  | { readonly _tag: 'Forbidden'; readonly message: string }
  | { readonly _tag: 'Refused'; readonly message: string }

const GITHUB_REVERT_REFUSAL_TYPES: ReadonlySet<string> = new Set([
  'FORBIDDEN',
  'INSUFFICIENT_SCOPES',
  'NOT_FOUND',
  'RATE_LIMIT',
  'RATE_LIMITED',
  'STALE_DATA',
  'UNPROCESSABLE',
])

export const gitHubRevertRefusalOf = (errors: ReadonlyArray<GitHubGraphqlError>): GitHubActionRefusal | null =>
  errors.length > 0 && errors.every(error => error.type !== undefined && GITHUB_REVERT_REFUSAL_TYPES.has(error.type)) ? gitHubActionRefusalOf(errors) : null

export interface GitHubRevertContext {
  readonly host: ForgeHost
  readonly readActionTarget: (pullRequest: PullRequestTarget) => Effect.Effect<GitHubActionPullRequest, ForgeError | ForgePullRequestNotFound>
  readonly sendMutation: (
    pullRequest: PullRequestTarget,
    what: { readonly name: string; readonly lost: string },
    mutation: string,
    variables: GitHubGraphqlVariables,
    accepted: (data: typeof Schema.Json.Type) => boolean,
  ) => Effect.Effect<GitHubRevertMutationOutcome, ForgeError | ForgePullRequestNotFound>
}

const gitHubRevertLostMessage = (pullRequest: PullRequestTarget, words?: string): string => {
  const lost = `GitHub did not confirm whether the revert pull request for ${pullRequest.repository}#${pullRequest.number} was opened.`
  return words === undefined || words === '' ? lost : `${lost} ${words}`
}

export const revertGitHubPullRequest = Effect.fn('github pull request revert')(function* (
  context: GitHubRevertContext,
  pullRequest: PullRequestTarget,
): Effect.fn.Return<PullRequestActionResult, ForgeError | ForgePullRequestNotFound> {
  const found = yield* context.readActionTarget(pullRequest)
  if (found.state !== 'MERGED') {
    return {
      _tag: 'Blocked',
      message: `${pullRequest.repository}#${pullRequest.number} is not merged: only a merged pull request can be reverted.`,
    } satisfies PullRequestActionResult
  }
  const outcome = yield* context.sendMutation(
    pullRequest,
    { name: 'revert', lost: 'opening the revert pull request for' },
    GITHUB_REVERT_PULL_REQUEST_MUTATION,
    { pullRequestId: found.id },
    data => Option.exists(decodeRevertData(data), answer => answer.revertPullRequest !== null && answer.revertPullRequest.revertPullRequest !== null),
  )
  if (outcome._tag === 'Accepted') {
    return { _tag: 'Done' } satisfies PullRequestActionResult
  }
  if (outcome._tag === 'Unconfirmed') {
    return yield* new ForgeRequestFailed({ host: context.host, message: gitHubRevertLostMessage(pullRequest, outcome.words), unknown: true })
  }

  return resultOfGitHubRefusal(outcome)
})
