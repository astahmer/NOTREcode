import { Match } from 'effect'
import type { PullRequestReviewWrite } from '../../domain/pull-request-review.ts'
import { reviewFieldKey } from './pull-request-review-message.ts'

// oxlint-disable-next-line antislop/no-export-bag -- the review task key seam: the conversation, reactor, review state and quick approval modules share the resolve, reaction, reviewer, comment and write task key builders
export const resolveTaskKey = (threadId: string) => `resolve:${threadId}`
export const reactionTaskKey = (subjectId: string | null) => `reaction:${subjectId ?? 'description'}`
export const reviewerTaskKey = (reviewer: { readonly kind: string; readonly login: string }) => `reviewer:${reviewer.kind}:${reviewer.login}`
export const threadCommentsTaskKey = (threadId: string) => `comments:${threadId}`

export const writeTaskKey = (write: PullRequestReviewWrite): string =>
  Match.valueTags(write, {
    Comment: () => reviewFieldKey({ _tag: 'Comment' }),
    SubmitReview: () => reviewFieldKey({ _tag: 'Summary' }),
    Reply: reply => reviewFieldKey({ _tag: 'Reply', threadId: reply.threadId }),
    EditComment: edit => reviewFieldKey({ _tag: 'Edit', commentId: edit.commentId, place: edit.place }),
    SetThreadResolved: resolved => resolveTaskKey(resolved.threadId),
    SetReaction: reaction => reactionTaskKey(reaction.subjectId),
    SetReviewerRequested: requested => reviewerTaskKey(requested.reviewer),
  })
