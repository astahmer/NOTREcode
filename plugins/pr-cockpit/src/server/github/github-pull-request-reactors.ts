import { Schema } from 'effect'
import type { ReactionContent } from '../../domain/pull-request-activity.ts'
import type { PullRequestReactors, ReactionReactors } from '../../domain/pull-request-reactors.ts'

const reactorContents = {
  THUMBS_UP: 'thumbs-up',
  THUMBS_DOWN: 'thumbs-down',
  LAUGH: 'laugh',
  HOORAY: 'hooray',
  CONFUSED: 'confused',
  HEART: 'heart',
  ROCKET: 'rocket',
  EYES: 'eyes',
} as const satisfies Record<string, ReactionContent>

const GitHubReactor = Schema.NullOr(Schema.Struct({ login: Schema.String }))

const GitHubReactors = Schema.Struct({
  content: Schema.Literals(['THUMBS_UP', 'THUMBS_DOWN', 'LAUGH', 'HOORAY', 'CONFUSED', 'HEART', 'ROCKET', 'EYES']),
  viewerHasReacted: Schema.Boolean,
  reactors: Schema.Struct({
    totalCount: Schema.Int,
    nodes: Schema.Array(GitHubReactor),
  }),
})

const GitHubReactionGroups = Schema.NullOr(Schema.Array(GitHubReactors))

const GITHUB_REACTOR_NODE_FIELDS = '... on User { login } ... on Bot { login } ... on Organization { login } ... on Mannequin { login }'

const GITHUB_REACTION_GROUPS_FIELDS = `reactionGroups {
      content
      viewerHasReacted
      reactors(first: 20) {
        totalCount
        nodes { ${GITHUB_REACTOR_NODE_FIELDS} }
      }
    }`

export const GITHUB_PULL_REQUEST_REACTORS_QUERY = `query PrCockpitPullRequestReactors($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      ${GITHUB_REACTION_GROUPS_FIELDS}
    }
  }
}`

export const GITHUB_PULL_REQUEST_REMARK_REACTORS_QUERY = `query PrCockpitPullRequestRemarkReactors($owner: String!, $name: String!, $number: Int!, $subjectId: ID!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { id }
  }
  node(id: $subjectId) {
    ... on Reactable {
      ${GITHUB_REACTION_GROUPS_FIELDS}
    }
    ... on IssueComment { ofComment: pullRequest { id } }
    ... on PullRequestReview { ofReview: pullRequest { id } }
    ... on PullRequestReviewComment { ofThreadComment: pullRequest { id } }
  }
}`

const GitHubReactableNode = Schema.Struct({
  reactionGroups: Schema.optionalKey(GitHubReactionGroups),
})

const RemarkPullRequest = Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.String })))

const GitHubRemarkReactorsNode = Schema.Struct({
  ...GitHubReactableNode.fields,
  ofComment: RemarkPullRequest,
  ofReview: RemarkPullRequest,
  ofThreadComment: RemarkPullRequest,
})

export const GitHubPullRequestReactorsData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          id: Schema.String,
          reactionGroups: GitHubReactionGroups,
        }),
      ),
    }),
  ),
})

export const GitHubPullRequestRemarkReactorsData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String })),
    }),
  ),
  node: Schema.optionalKey(Schema.NullOr(GitHubRemarkReactorsNode)),
})

const namesOf = (nodes: ReadonlyArray<{ readonly login: string } | null>, viewerLogin: string, viewerHasReacted: boolean): ReadonlyArray<string> => {
  const names = nodes.map(node => (node === null ? 'someone' : node.login === viewerLogin ? 'you' : node.login))
  const viewerIndex = names.indexOf('you')
  if (viewerIndex > 0) {
    return ['you', ...names.slice(0, viewerIndex), ...names.slice(viewerIndex + 1)]
  }
  if (viewerIndex === 0) {
    return names
  }
  return viewerHasReacted ? ['you', ...names.slice(0, 19)] : names
}

const reactorsOf = (groups: typeof GitHubReactionGroups.Type, viewerLogin: string): ReadonlyArray<ReactionReactors> =>
  (groups ?? []).flatMap(group =>
    group.reactors.totalCount === 0
      ? []
      : [
          {
            content: reactorContents[group.content],
            count: group.reactors.totalCount,
            names: namesOf(group.reactors.nodes, viewerLogin, group.viewerHasReacted),
          },
        ],
  )

export const toPullRequestReactors = (data: typeof GitHubPullRequestReactorsData.Type, viewerLogin: string): PullRequestReactors | null => {
  const pullRequest = data.repository?.pullRequest ?? null
  return pullRequest === null ? null : { reactions: reactorsOf(pullRequest.reactionGroups, viewerLogin) }
}

export const toPullRequestRemarkReactors = (data: typeof GitHubPullRequestRemarkReactorsData.Type, viewerLogin: string): PullRequestReactors | null => {
  const pullRequestId = data.repository?.pullRequest?.id
  const node = data.node ?? null
  if (pullRequestId === undefined || node === null || node.reactionGroups === undefined) {
    return null
  }
  const subjectPullRequestId = node.ofComment?.id ?? node.ofReview?.id ?? node.ofThreadComment?.id ?? null
  return subjectPullRequestId === pullRequestId ? { reactions: reactorsOf(node.reactionGroups, viewerLogin) } : null
}
