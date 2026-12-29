import { Effect, Schema } from 'effect'
import type { PullRequestTimeline, PullRequestTimelineEvent, TimelineReviewer } from '../../domain/pull-request-timeline.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { ForgeError, ForgePullRequestNotFound } from '../forge/forge-strategy.ts'
import type { GitHubGraphqlResponse, GitHubGraphqlVariables } from './github-port.ts'

export const GITHUB_TIMELINE_PAGE_SIZE = 100

const TIMELINE_ITEM_TYPES = [
  'PULL_REQUEST_COMMIT',
  'HEAD_REF_FORCE_PUSHED_EVENT',
  'REVIEW_REQUESTED_EVENT',
  'REVIEW_REQUEST_REMOVED_EVENT',
  'REVIEW_DISMISSED_EVENT',
  'LABELED_EVENT',
  'UNLABELED_EVENT',
  'READY_FOR_REVIEW_EVENT',
  'CONVERT_TO_DRAFT_EVENT',
  'RENAMED_TITLE_EVENT',
  'BASE_REF_CHANGED_EVENT',
  'HEAD_REF_DELETED_EVENT',
  'HEAD_REF_RESTORED_EVENT',
  'CLOSED_EVENT',
  'REOPENED_EVENT',
  'MERGED_EVENT',
]

const TIMELINE_FIELDS = `
      __typename
      ... on PullRequestCommit {
        id
        commit {
          oid
          messageHeadline
          committedDate
          author { name user { login } }
          parents(first: 1) { totalCount }
        }
      }
      ... on HeadRefForcePushedEvent { id createdAt actor { login avatarUrl } beforeCommit { oid } afterCommit { oid } }
      ... on ReviewRequestedEvent { id createdAt actor { login avatarUrl } requestedReviewer { ...TimelineReviewer } }
      ... on ReviewRequestRemovedEvent { id createdAt actor { login avatarUrl } requestedReviewer { ...TimelineReviewer } }
      ... on ReviewDismissedEvent { id createdAt actor { login avatarUrl } dismissalMessage }
      ... on LabeledEvent { id createdAt actor { login avatarUrl } label { name color } }
      ... on UnlabeledEvent { id createdAt actor { login avatarUrl } label { name color } }
      ... on ReadyForReviewEvent { id createdAt actor { login avatarUrl } }
      ... on ConvertToDraftEvent { id createdAt actor { login avatarUrl } }
      ... on RenamedTitleEvent { id createdAt actor { login avatarUrl } previousTitle currentTitle }
      ... on BaseRefChangedEvent { id createdAt actor { login avatarUrl } previousRefName currentRefName }
      ... on HeadRefDeletedEvent { id createdAt actor { login avatarUrl } headRefName }
      ... on HeadRefRestoredEvent { id createdAt actor { login avatarUrl } }
      ... on ClosedEvent { id createdAt actor { login avatarUrl } }
      ... on ReopenedEvent { id createdAt actor { login avatarUrl } }
      ... on MergedEvent { id createdAt actor { login avatarUrl } mergeRefName }`

const timelineQuery = (reviewerFragment: string) => `query PrCockpitPullRequestTimeline($owner: String!, $name: String!, $number: Int!, $before: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      timelineItems(last: ${GITHUB_TIMELINE_PAGE_SIZE}, before: $before, itemTypes: [${TIMELINE_ITEM_TYPES.join(', ')}]) {
        pageInfo { hasPreviousPage startCursor }
        nodes {${TIMELINE_FIELDS}
        }
      }
    }
  }
}
${reviewerFragment}`

/** GitHub refuses a whole query that names a team's fields when the token lacks `read:org`. */
export const GITHUB_PULL_REQUEST_TIMELINE_QUERY = timelineQuery(
  'fragment TimelineReviewer on RequestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Team { slug organization { login } } }',
)

export const GITHUB_PULL_REQUEST_TIMELINE_WITHOUT_TEAMS_QUERY = timelineQuery(
  'fragment TimelineReviewer on RequestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } }',
)

const GitHubTimelineData = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          timelineItems: Schema.Struct({
            pageInfo: Schema.Struct({ hasPreviousPage: Schema.Boolean, startCursor: Schema.NullOr(Schema.String) }),
            nodes: Schema.Array(Schema.Json),
          }),
        }),
      ),
    }),
  ),
})
type GitHubTimelineData = typeof GitHubTimelineData.Type

const GitHubActor = Schema.NullOr(Schema.Struct({ login: Schema.String, avatarUrl: Schema.optionalKey(Schema.String) }))

const GitHubReviewer = Schema.NullOr(
  Schema.Struct({
    __typename: Schema.String,
    login: Schema.optionalKey(Schema.String),
    slug: Schema.optionalKey(Schema.String),
    organization: Schema.optionalKey(Schema.Struct({ login: Schema.String })),
  }),
)

const GitHubLabel = Schema.Struct({ name: Schema.String, color: Schema.String })

const GitHubTimelineNodeFields = {
  id: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  actor: GitHubActor,
}

const GitHubTimelineCommitNode = Schema.Struct({
  __typename: Schema.Literal('PullRequestCommit'),
  id: Schema.String,
  commit: Schema.Struct({
    oid: Schema.String,
    messageHeadline: Schema.String,
    committedDate: Schema.DateTimeUtcFromString,
    author: Schema.NullOr(
      Schema.Struct({
        name: Schema.NullOr(Schema.String),
        user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
      }),
    ),
    parents: Schema.Struct({ totalCount: Schema.Int }),
  }),
})

const withActor = <Fields extends Schema.Struct.Fields>(typename: string, fields: Fields) =>
  Schema.Struct({ __typename: Schema.Literal(typename), ...GitHubTimelineNodeFields, ...fields })

const githubForcePushedNode = withActor('HeadRefForcePushedEvent', {
  beforeCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
  afterCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
})

const githubReviewRequestedNode = withActor('ReviewRequestedEvent', { requestedReviewer: GitHubReviewer })

const githubReviewRequestRemovedNode = withActor('ReviewRequestRemovedEvent', { requestedReviewer: GitHubReviewer })

const githubReviewDismissedNode = withActor('ReviewDismissedEvent', {
  dismissalMessage: Schema.NullOr(Schema.String),
})

const githubLabeledNode = withActor('LabeledEvent', { label: GitHubLabel })

const githubUnlabeledNode = withActor('UnlabeledEvent', { label: GitHubLabel })

const githubReadyForReviewNode = withActor('ReadyForReviewEvent', {})

const githubConvertToDraftNode = withActor('ConvertToDraftEvent', {})

const githubRenamedTitleNode = withActor('RenamedTitleEvent', { previousTitle: Schema.String, currentTitle: Schema.String })

const githubBaseRefChangedNode = withActor('BaseRefChangedEvent', { previousRefName: Schema.String, currentRefName: Schema.String })

const githubHeadRefDeletedNode = withActor('HeadRefDeletedEvent', { headRefName: Schema.String })

const githubHeadRefRestoredNode = withActor('HeadRefRestoredEvent', {})

const githubClosedNode = withActor('ClosedEvent', {})

const githubReopenedNode = withActor('ReopenedEvent', {})

const githubMergedNode = withActor('MergedEvent', { mergeRefName: Schema.String })

const decodeTimelineData = Schema.decodeUnknownEffect(GitHubTimelineData)

const decodeCommitNode = Schema.decodeUnknownEffect(GitHubTimelineCommitNode)

const decodeForcePushedNode = Schema.decodeUnknownEffect(githubForcePushedNode)

const decodeReviewRequestedNode = Schema.decodeUnknownEffect(githubReviewRequestedNode)

const decodeReviewRequestRemovedNode = Schema.decodeUnknownEffect(githubReviewRequestRemovedNode)

const decodeReviewDismissedNode = Schema.decodeUnknownEffect(githubReviewDismissedNode)

const decodeLabeledNode = Schema.decodeUnknownEffect(githubLabeledNode)

const decodeUnlabeledNode = Schema.decodeUnknownEffect(githubUnlabeledNode)

const decodeReadyForReviewNode = Schema.decodeUnknownEffect(githubReadyForReviewNode)

const decodeConvertToDraftNode = Schema.decodeUnknownEffect(githubConvertToDraftNode)

const decodeRenamedTitleNode = Schema.decodeUnknownEffect(githubRenamedTitleNode)

const decodeBaseRefChangedNode = Schema.decodeUnknownEffect(githubBaseRefChangedNode)

const decodeHeadRefDeletedNode = Schema.decodeUnknownEffect(githubHeadRefDeletedNode)

const decodeHeadRefRestoredNode = Schema.decodeUnknownEffect(githubHeadRefRestoredNode)

const decodeClosedNode = Schema.decodeUnknownEffect(githubClosedNode)

const decodeReopenedNode = Schema.decodeUnknownEffect(githubReopenedNode)

const decodeMergedNode = Schema.decodeUnknownEffect(githubMergedNode)

const decodeNodeEnvelope = Schema.decodeUnknownOption(Schema.Struct({ __typename: Schema.String }))

const authorOfActor = (actor: { readonly login: string; readonly avatarUrl?: string | undefined } | null) =>
  actor === null ? null : { login: actor.login, avatarUrl: actor.avatarUrl ?? '' }

const reviewerOf = (
  reviewer: {
    readonly __typename: string
    readonly login?: string | undefined
    readonly slug?: string | undefined
    readonly organization?: { readonly login: string } | undefined
  } | null,
): TimelineReviewer | null => {
  if (reviewer === null) {
    return null
  }
  if (reviewer.__typename === 'Team') {
    return {
      kind: 'team',
      login: reviewer.slug === undefined ? null : reviewer.organization === undefined ? reviewer.slug : `${reviewer.organization.login}/${reviewer.slug}`,
    }
  }
  return { kind: 'person', login: reviewer.login ?? null }
}

const isJsonObject = (node: typeof Schema.Json.Type): node is Exclude<typeof Schema.Json.Type, null | string | number | boolean> =>
  node !== null && typeof node === 'object'

const mapNode = Effect.fnUntraced(function* (node: typeof Schema.Json.Type): Effect.fn.Return<PullRequestTimelineEvent | null, Schema.SchemaError> {
  if (!isJsonObject(node)) {
    return null
  }
  const envelope = decodeNodeEnvelope(node)
  if (envelope._tag === 'None') {
    return null
  }
  const {
    value: { __typename },
  } = envelope
  switch (__typename) {
    case 'PullRequestCommit': {
      const decoded = yield* decodeCommitNode(node)
      const login = decoded.commit.author?.user?.login ?? decoded.commit.author?.name ?? null
      return {
        _tag: 'Commit',
        id: decoded.id,
        sha: decoded.commit.oid,
        message: decoded.commit.messageHeadline,
        author: login === null ? null : { login, avatarUrl: '' },
        committedAt: decoded.commit.committedDate,
        isMerge: decoded.commit.parents.totalCount > 1,
      }
    }
    case 'HeadRefForcePushedEvent': {
      const decoded = yield* decodeForcePushedNode(node)
      return {
        _tag: 'ForcePushed',
        id: decoded.id,
        createdAt: decoded.createdAt,
        author: authorOfActor(decoded.actor),
        beforeSha: decoded.beforeCommit?.oid ?? null,
        afterSha: decoded.afterCommit?.oid ?? null,
      }
    }
    case 'ReviewRequestedEvent': {
      const decoded = yield* decodeReviewRequestedNode(node)
      return {
        _tag: 'ReviewRequested',
        id: decoded.id,
        createdAt: decoded.createdAt,
        author: authorOfActor(decoded.actor),
        reviewer: reviewerOf(decoded.requestedReviewer),
      }
    }
    case 'ReviewRequestRemovedEvent': {
      const decoded = yield* decodeReviewRequestRemovedNode(node)
      return {
        _tag: 'ReviewRequestRemoved',
        id: decoded.id,
        createdAt: decoded.createdAt,
        author: authorOfActor(decoded.actor),
        reviewer: reviewerOf(decoded.requestedReviewer),
      }
    }
    case 'ReviewDismissedEvent': {
      const decoded = yield* decodeReviewDismissedNode(node)
      return {
        _tag: 'ReviewDismissed',
        id: decoded.id,
        createdAt: decoded.createdAt,
        author: authorOfActor(decoded.actor),
        reason: decoded.dismissalMessage,
      }
    }
    case 'LabeledEvent': {
      const decoded = yield* decodeLabeledNode(node)
      return { _tag: 'Labeled', id: decoded.id, createdAt: decoded.createdAt, author: authorOfActor(decoded.actor), label: decoded.label }
    }
    case 'UnlabeledEvent': {
      const decoded = yield* decodeUnlabeledNode(node)
      return { _tag: 'Unlabeled', id: decoded.id, createdAt: decoded.createdAt, author: authorOfActor(decoded.actor), label: decoded.label }
    }
    case 'ReadyForReviewEvent': {
      const decoded = yield* decodeReadyForReviewNode(node)
      return { _tag: 'ReadyForReview', id: decoded.id, createdAt: decoded.createdAt, author: authorOfActor(decoded.actor) }
    }
    case 'ConvertToDraftEvent': {
      const decoded = yield* decodeConvertToDraftNode(node)
      return { _tag: 'ConvertedToDraft', id: decoded.id, createdAt: decoded.createdAt, author: authorOfActor(decoded.actor) }
    }
    case 'RenamedTitleEvent': {
      const decoded = yield* decodeRenamedTitleNode(node)
      return {
        _tag: 'RenamedTitle',
        id: decoded.id,
        createdAt: decoded.createdAt,
        author: authorOfActor(decoded.actor),
        previousTitle: decoded.previousTitle,
        currentTitle: decoded.currentTitle,
      }
    }
    case 'BaseRefChangedEvent': {
      const decoded = yield* decodeBaseRefChangedNode(node)
      return {
        _tag: 'BaseRefChanged',
        id: decoded.id,
        createdAt: decoded.createdAt,
        author: authorOfActor(decoded.actor),
        previousRefName: decoded.previousRefName,
        currentRefName: decoded.currentRefName,
      }
    }
    case 'HeadRefDeletedEvent': {
      const decoded = yield* decodeHeadRefDeletedNode(node)
      return {
        _tag: 'HeadRefDeleted',
        id: decoded.id,
        createdAt: decoded.createdAt,
        author: authorOfActor(decoded.actor),
        headRefName: decoded.headRefName,
      }
    }
    case 'HeadRefRestoredEvent': {
      const decoded = yield* decodeHeadRefRestoredNode(node)
      return { _tag: 'HeadRefRestored', id: decoded.id, createdAt: decoded.createdAt, author: authorOfActor(decoded.actor) }
    }
    case 'ClosedEvent': {
      const decoded = yield* decodeClosedNode(node)
      return { _tag: 'Closed', id: decoded.id, createdAt: decoded.createdAt, author: authorOfActor(decoded.actor) }
    }
    case 'ReopenedEvent': {
      const decoded = yield* decodeReopenedNode(node)
      return { _tag: 'Reopened', id: decoded.id, createdAt: decoded.createdAt, author: authorOfActor(decoded.actor) }
    }
    case 'MergedEvent': {
      const decoded = yield* decodeMergedNode(node)
      return {
        _tag: 'Merged',
        id: decoded.id,
        createdAt: decoded.createdAt,
        author: authorOfActor(decoded.actor),
        mergeRefName: decoded.mergeRefName,
      }
    }
    default:
      return null
  }
})

export interface GitHubPullRequestTimelineDependencies {
  readonly runReadQuery: (query: string, variables: GitHubGraphqlVariables) => Effect.Effect<GitHubGraphqlResponse, ForgeError>
  readonly missingPullRequest: (pullRequest: PullRequestTarget, response: GitHubGraphqlResponse) => ForgeError | ForgePullRequestNotFound
  readonly unreadableAnswer: (what: string, response: GitHubGraphqlResponse, reason: string) => ForgeError
}

const toPullRequestTimelinePage = Effect.fnUntraced(function* (
  pullRequest: NonNullable<NonNullable<GitHubTimelineData['repository']>['pullRequest']>,
): Effect.fn.Return<PullRequestTimeline, Schema.SchemaError> {
  const mapped = yield* Effect.forEach(pullRequest.timelineItems.nodes, mapNode)
  const events = mapped.filter((event): event is PullRequestTimelineEvent => event !== null)
  const { hasPreviousPage, startCursor } = pullRequest.timelineItems.pageInfo

  return { events, hasEarlier: hasPreviousPage, earlierCursor: hasPreviousPage ? startCursor : null }
})

export const readPullRequestTimeline = (
  pullRequest: PullRequestTarget,
  before: string | null,
  dependencies: GitHubPullRequestTimelineDependencies,
): Effect.Effect<PullRequestTimeline, ForgeError | ForgePullRequestNotFound> => {
  const owner = pullRequest.repository.split('/')[0] ?? ''
  const name = pullRequest.repository.split('/')[1] ?? ''
  const variables = { owner, name, number: pullRequest.number, before }
  const attempt = (query: string, mayFallBack: boolean): Effect.Effect<PullRequestTimeline, ForgeError | ForgePullRequestNotFound> =>
    Effect.gen(function* () {
      const response = yield* dependencies.runReadQuery(query, variables)
      const decoded = yield* Effect.result(decodeTimelineData(response.data))
      if (decoded._tag === 'Failure') {
        return mayFallBack
          ? yield* attempt(GITHUB_PULL_REQUEST_TIMELINE_WITHOUT_TEAMS_QUERY, false)
          : yield* dependencies.unreadableAnswer('pull request timeline', response, decoded.failure.message)
      }
      const found = decoded.success.repository?.pullRequest ?? null
      if (found === null) {
        return yield* dependencies.missingPullRequest(pullRequest, response)
      }
      return yield* toPullRequestTimelinePage(found).pipe(
        Effect.mapError(error => dependencies.unreadableAnswer('pull request timeline', response, error.message)),
      )
    })
  return attempt(GITHUB_PULL_REQUEST_TIMELINE_QUERY, true)
}
