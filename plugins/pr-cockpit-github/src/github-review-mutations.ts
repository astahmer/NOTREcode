import { Match, Schema } from 'effect'
import type { DiffSide, ReviewVerdict } from '@notrecode/pr-cockpit/domain/pull-request-activity'
import type { DraftReviewComment, PullRequestReviewResult, PullRequestReviewWrite } from '@notrecode/pr-cockpit/domain/pull-request-review'
import type { PullRequestTarget } from '@notrecode/pr-cockpit/domain/pull-request-target'
import { GITHUB_REVIEW_STANDING_FIELDS, gitHubReactionContents } from './github-pull-request-activity.ts'
import { resultOfGitHubRefusal } from './github-pull-request-actions.ts'
import type { GitHubActionRefusal } from './github-pull-request-actions.ts'
import type { GitHubGraphqlVariable, GitHubGraphqlVariables, GitHubRestRequest } from './github-port.ts'

const STANDING = `repository(owner: $owner, name: $name) { viewerPermission isArchived pullRequest(number: $number) { ${GITHUB_REVIEW_STANDING_FIELDS} } }`

export const GITHUB_REVIEW_TARGET_QUERY = `query PrCockpitReviewTarget($owner: String!, $name: String!, $number: Int!) {
  ${STANDING}
}`

/** Aliased apart: an issue comment's pull request may be null, the others may not, and GraphQL refuses to merge the two. */
export const GITHUB_REVIEW_SUBJECT_QUERY = `query PrCockpitReviewSubject($owner: String!, $name: String!, $number: Int!, $subjectId: ID!) {
  ${STANDING}
  node(id: $subjectId) {
    ... on IssueComment { ofComment: pullRequest { id } }
    ... on PullRequestReviewComment { ofThreadComment: pullRequest { id } }
    ... on PullRequestReview { ofReview: pullRequest { id } }
    ... on PullRequestReviewThread { ofThread: pullRequest { id } }
  }
}`

export interface GitHubReviewMutation {
  readonly document: string
  readonly field: string
}

interface GitHubReviewMutationCall {
  readonly mutation: GitHubReviewMutation
  readonly variables: GitHubGraphqlVariables
  readonly lost: string
}

const GITHUB_ADD_COMMENT: GitHubReviewMutation = {
  document: `mutation PrCockpitAddComment($subjectId: ID!, $body: String!) { addComment(input: { subjectId: $subjectId, body: $body }) { subject { id } } }`,
  field: 'addComment',
}

const GITHUB_REPLY_TO_THREAD: GitHubReviewMutation = {
  document: `mutation PrCockpitReplyToThread($threadId: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) { comment { id state } } }`,
  field: 'addPullRequestReviewThreadReply',
}

const GITHUB_EDIT_COMMENT: GitHubReviewMutation = {
  document: `mutation PrCockpitEditComment($commentId: ID!, $body: String!) { updateIssueComment(input: { id: $commentId, body: $body }) { issueComment { id } } }`,
  field: 'updateIssueComment',
}

const GITHUB_EDIT_THREAD_COMMENT: GitHubReviewMutation = {
  document: `mutation PrCockpitEditThreadComment($commentId: ID!, $body: String!) { updatePullRequestReviewComment(input: { pullRequestReviewCommentId: $commentId, body: $body }) { pullRequestReviewComment { id } } }`,
  field: 'updatePullRequestReviewComment',
}

const GITHUB_RESOLVE_THREAD: GitHubReviewMutation = {
  document: `mutation PrCockpitResolveThread($threadId: ID!) { resolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } } }`,
  field: 'resolveReviewThread',
}

const GITHUB_REOPEN_THREAD: GitHubReviewMutation = {
  document: `mutation PrCockpitReopenThread($threadId: ID!) { unresolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } } }`,
  field: 'unresolveReviewThread',
}

const GITHUB_ADD_REACTION: GitHubReviewMutation = {
  document: `mutation PrCockpitAddReaction($subjectId: ID!, $content: ReactionContent!) { addReaction(input: { subjectId: $subjectId, content: $content }) { reaction { content } } }`,
  field: 'addReaction',
}

const GITHUB_REMOVE_REACTION: GitHubReviewMutation = {
  document: `mutation PrCockpitRemoveReaction($subjectId: ID!, $content: ReactionContent!) { removeReaction(input: { subjectId: $subjectId, content: $content }) { reaction { content } } }`,
  field: 'removeReaction',
}

const GITHUB_SUBMIT_REVIEW: GitHubReviewMutation = {
  document: `mutation PrCockpitSubmitReview($pullRequestId: ID!, $commitOID: GitObjectID!, $event: PullRequestReviewEvent!, $body: String, $threads: [DraftPullRequestReviewThread]) { addPullRequestReview(input: { pullRequestId: $pullRequestId, commitOID: $commitOID, event: $event, body: $body, threads: $threads }) { pullRequestReview { state } } }`,
  field: 'addPullRequestReview',
}

const MutationAnswer = Schema.Record(Schema.String, Schema.Unknown)

const isMutationAnswer = Schema.is(MutationAnswer)

// oxlint-disable-next-line antislop/no-export-bag -- the GitHub review mutation seam: the GitHub strategy and viewed files modules plus review tests share the review queries, acceptance check, held check, refusal and mutation builders
export const acceptedBy =
  (mutation: GitHubReviewMutation) =>
  (data: typeof Schema.Json.Type): boolean =>
    isMutationAnswer(data) && data[mutation.field] !== null && data[mutation.field] !== undefined

const isPendingReply = Schema.is(
  Schema.Struct({ addPullRequestReviewThreadReply: Schema.Struct({ comment: Schema.Struct({ state: Schema.Literal('PENDING') }) }) }),
)

export const isHeldInPendingReview = (data: typeof Schema.Json.Type): boolean => isPendingReply(data)

export const reviewRefusalOf = (refusal: Exclude<GitHubActionRefusal, { readonly _tag: 'NotFound' }>): PullRequestReviewResult =>
  /pending review/i.test(refusal.message)
    ? {
        _tag: 'Blocked',
        message: `You have a review of this pull request on GitHub that you never submitted, and GitHub takes one at a time. Submit or delete it on GitHub, then submit this one. (${refusal.message})`,
      }
    : resultOfGitHubRefusal(refusal)

const gitHubReviewEvents = {
  comment: 'COMMENT',
  approve: 'APPROVE',
  'request-changes': 'REQUEST_CHANGES',
} as const satisfies Record<ReviewVerdict, string>

const gitHubSides = { old: 'LEFT', new: 'RIGHT' } as const satisfies Record<DiffSide, string>

const gitHubDraftThreadOf = ({ anchor, body }: DraftReviewComment): GitHubGraphqlVariable => ({
  path: anchor.path,
  body,
  line: anchor.end.line,
  side: gitHubSides[anchor.end.side],
  ...(anchor.start === null ? null : { startLine: anchor.start.line, startSide: gitHubSides[anchor.start.side] }),
})

export const subjectIdOf = (write: PullRequestReviewWrite): string | null =>
  Match.valueTags(write, {
    Reply: write => write.threadId,
    SetThreadResolved: write => write.threadId,
    EditComment: write => write.commentId,
    SetReaction: write => write.subjectId,
    Comment: () => null,
    SetReviewerRequested: () => null,
    SubmitReview: () => null,
  })

export type GitHubGraphqlReviewWrite = Exclude<PullRequestReviewWrite, { readonly _tag: 'SetReviewerRequested' }>

export const gitHubReviewMutationOf = (write: GitHubGraphqlReviewWrite, pullRequestId: string): GitHubReviewMutationCall =>
  Match.valueTags(write, {
    Comment: write => ({ mutation: GITHUB_ADD_COMMENT, variables: { subjectId: pullRequestId, body: write.body }, lost: 'your comment on' }),
    Reply: write => ({ mutation: GITHUB_REPLY_TO_THREAD, variables: { threadId: write.threadId, body: write.body }, lost: 'your reply on' }),
    EditComment: write => ({
      mutation: write.place === 'conversation' ? GITHUB_EDIT_COMMENT : GITHUB_EDIT_THREAD_COMMENT,
      variables: { commentId: write.commentId, body: write.body },
      lost: 'the edit of your comment on',
    }),
    SetThreadResolved: write => ({
      mutation: write.resolved ? GITHUB_RESOLVE_THREAD : GITHUB_REOPEN_THREAD,
      variables: { threadId: write.threadId },
      lost: `${write.resolved ? 'resolving' : 'reopening'} a thread of`,
    }),
    SetReaction: write => ({
      mutation: write.reacted ? GITHUB_ADD_REACTION : GITHUB_REMOVE_REACTION,
      variables: { subjectId: write.subjectId ?? pullRequestId, content: gitHubReactionContents[write.content] },
      lost: 'your reaction on',
    }),
    SubmitReview: write => ({
      mutation: GITHUB_SUBMIT_REVIEW,
      variables: {
        pullRequestId,
        commitOID: write.expectedHeadSha,
        event: gitHubReviewEvents[write.verdict],
        body: write.body.trim() === '' ? null : write.body,
        threads: write.comments.map(gitHubDraftThreadOf),
      },
      lost: 'your review of',
    }),
  })

export const gitHubReviewerRequestOf = (
  pullRequest: PullRequestTarget,
  { reviewer, requested }: Extract<PullRequestReviewWrite, { readonly _tag: 'SetReviewerRequested' }>,
): GitHubRestRequest => ({
  method: requested ? 'POST' : 'DELETE',
  path: `/repos/${pullRequest.repository}/pulls/${pullRequest.number}/requested_reviewers`,
  body: reviewer.kind === 'team' ? { reviewers: [], team_reviewers: [reviewer.login] } : { reviewers: [reviewer.login] },
})
