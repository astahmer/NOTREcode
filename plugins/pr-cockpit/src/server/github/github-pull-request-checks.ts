import { Schema } from 'effect'
import type { CheckOutcome } from '../../domain/checks-rollup.ts'
import type { PullRequestCheck } from '../../domain/pull-request-checks.ts'

/** GitHub's maximum page size. */
const GITHUB_CHECKS_PAGE_SIZE = 100

export const GITHUB_PULL_REQUEST_CHECKS_QUERY = `query PrCockpitPullRequestChecks($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: ${GITHUB_CHECKS_PAGE_SIZE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          __typename
          ... on CheckRun { name status conclusion detailsUrl startedAt completedAt isRequired(pullRequestNumber: $number) checkSuite { workflowRun { workflow { name } } } }
          ... on StatusContext { context state targetUrl createdAt isRequired(pullRequestNumber: $number) }
        }
      } } } } }
    }
  }
}`

const GitHubCheckRun = Schema.Struct({
  __typename: Schema.Literal('CheckRun'),
  name: Schema.String,
  status: Schema.Literals(['QUEUED', 'IN_PROGRESS', 'COMPLETED', 'WAITING', 'PENDING', 'REQUESTED']),
  conclusion: Schema.NullOr(
    Schema.Literals(['ACTION_REQUIRED', 'TIMED_OUT', 'CANCELLED', 'FAILURE', 'SUCCESS', 'NEUTRAL', 'SKIPPED', 'STARTUP_FAILURE', 'STALE']),
  ),
  detailsUrl: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  isRequired: Schema.NullOr(Schema.Boolean),
  checkSuite: Schema.NullOr(Schema.Struct({ workflowRun: Schema.NullOr(Schema.Struct({ workflow: Schema.Struct({ name: Schema.String }) })) })),
})
type GitHubCheckRun = typeof GitHubCheckRun.Type

const GitHubStatusContext = Schema.Struct({
  __typename: Schema.Literal('StatusContext'),
  context: Schema.String,
  state: Schema.Literals(['EXPECTED', 'ERROR', 'FAILURE', 'PENDING', 'SUCCESS']),
  targetUrl: Schema.NullOr(Schema.String),
  createdAt: Schema.DateTimeUtcFromString,
  isRequired: Schema.NullOr(Schema.Boolean),
})
type GitHubStatusContext = typeof GitHubStatusContext.Type

const GitHubCheckContext = Schema.Union([GitHubCheckRun, GitHubStatusContext])

/** `statusCheckRollup` is `null` when nothing ran on the commit. */
const GitHubChecksPullRequest = Schema.Struct({
  headRefOid: Schema.String,
  commits: Schema.Struct({
    nodes: Schema.NullOr(
      Schema.Array(
        Schema.NullOr(
          Schema.Struct({
            commit: Schema.Struct({
              statusCheckRollup: Schema.NullOr(
                Schema.Struct({
                  contexts: Schema.Struct({
                    pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
                    nodes: Schema.Array(Schema.NullOr(GitHubCheckContext)),
                  }),
                }),
              ),
            }),
          }),
        ),
      ),
    ),
  }),
})

export const GitHubPullRequestChecksData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(GitHubChecksPullRequest) })),
})
export type GitHubPullRequestChecksData = typeof GitHubPullRequestChecksData.Type

/** A check run that has not completed: `WAITING` waits for someone to approve a deployment, the rest are queued or running. */
const runningOutcomeOf = (status: GitHubCheckRun['status']): CheckOutcome => (status === 'WAITING' ? 'action-required' : 'pending')

/** How a completed check run ended; `STALE` is one GitHub gave up on, and no conclusion at all reads as neutral. */
const conclusionOutcomes = {
  SUCCESS: 'success',
  FAILURE: 'failure',
  TIMED_OUT: 'failure',
  STARTUP_FAILURE: 'failure',
  CANCELLED: 'cancelled',
  ACTION_REQUIRED: 'action-required',
  NEUTRAL: 'neutral',
  STALE: 'neutral',
  SKIPPED: 'skipped',
} as const satisfies Record<NonNullable<GitHubCheckRun['conclusion']>, CheckOutcome>

/** `ERROR` is a failed status, `EXPECTED` one a required context has not reported yet. */
const statusOutcomes = {
  SUCCESS: 'success',
  FAILURE: 'failure',
  ERROR: 'failure',
  PENDING: 'pending',
  EXPECTED: 'pending',
} as const satisfies Record<GitHubStatusContext['state'], CheckOutcome>

const fromCheckRun = (run: GitHubCheckRun): PullRequestCheck => ({
  name: run.name,
  workflow: run.checkSuite?.workflowRun?.workflow.name ?? null,
  status: run.status === 'COMPLETED' ? (run.conclusion === null ? 'neutral' : conclusionOutcomes[run.conclusion]) : runningOutcomeOf(run.status),
  detailsUrl: run.detailsUrl,
  isRequired: run.isRequired,
  startedAt: run.startedAt,
  completedAt: run.completedAt,
})

/** A status carries one time, when it was last set: when it started while pending, when it finished once it has. */
const fromStatusContext = (status: GitHubStatusContext): PullRequestCheck => {
  const outcome = statusOutcomes[status.state]
  return {
    name: status.context,
    workflow: null,
    status: outcome,
    detailsUrl: status.targetUrl,
    isRequired: status.isRequired,
    startedAt: outcome === 'pending' ? status.createdAt : null,
    completedAt: outcome === 'pending' ? null : status.createdAt,
  }
}

export const toPullRequestChecksPage = (pullRequest: typeof GitHubChecksPullRequest.Type) => {
  const rollup = pullRequest.commits.nodes?.at(-1)?.commit.statusCheckRollup ?? null
  if (rollup === null) {
    return { headSha: pullRequest.headRefOid, checks: [], after: null }
  }
  const { hasNextPage, endCursor } = rollup.contexts.pageInfo
  return {
    headSha: pullRequest.headRefOid,
    checks: rollup.contexts.nodes.flatMap(node => {
      if (node === null) {
        return []
      }
      return [node.__typename === 'CheckRun' ? fromCheckRun(node) : fromStatusContext(node)]
    }),
    after: hasNextPage ? endCursor : null,
  }
}
