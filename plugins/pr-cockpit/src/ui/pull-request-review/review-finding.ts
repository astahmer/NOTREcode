import type { PullRequestActivity, ReviewThread } from '../../domain/pull-request-activity.ts'
import type { FindingForPrompt } from '../pull-request-actions/thread-handoff.ts'
import { threadCommentsOf } from './pull-request-review-state.ts'
import type { PullRequestReviewState } from './pull-request-review-state.ts'
import { threadPlaceOf } from './review-thread-view.ts'

export const findingOfThread = (thread: ReviewThread, review: PullRequestReviewState): FindingForPrompt => {
  const { comments, nextCommentsCursor } = threadCommentsOf(thread, review)
  return {
    url: comments[0]?.url ?? null,
    place: threadPlaceOf(thread),
    diffHunk: thread.diffHunk,
    comments,
    unread: nextCommentsCursor !== null,
    outdated: thread.isOutdated,
  }
}

export const findingOf = (activity: PullRequestActivity, review: PullRequestReviewState, subjectId: string): FindingForPrompt | null => {
  const thread = activity.threads.find(({ id }) => id === subjectId)
  if (thread !== undefined) {
    return findingOfThread(thread, review)
  }
  const remark = [...activity.comments, ...activity.reviews].find(({ id }) => id === subjectId)
  return remark === undefined ? null : { url: remark.url, place: null, diffHunk: null, comments: [remark], unread: false }
}
