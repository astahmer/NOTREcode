import { processState } from '@notrecode/kernel/process-state'
import { Match } from 'effect'
import type { ConversationEntry, PullRequestActivity } from '../../domain/pull-request-activity.ts'
import type { PullRequestReviewWrite } from '../../domain/pull-request-review.ts'
import { conversationEntriesOf } from '../../domain/pull-request-activity.ts'
import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import { reviewFieldKey } from '../pull-request-review/pull-request-review-message.ts'
import type { ReviewField } from '../pull-request-review/pull-request-review-message.ts'
import type { PullRequestReviewState } from '../pull-request-review/pull-request-review-state.ts'
import { threadCommentsOf } from '../pull-request-review/pull-request-review-state.ts'
import { reactionTaskKey, resolveTaskKey, threadCommentsTaskKey } from '../pull-request-review/review-task-keys.ts'
import type { ReactorsState } from '../pull-request-reactors/reactor-state.ts'
import { reactorsEntryKey } from '../pull-request-reactors/reactor-state.ts'
import type { ReviewContext } from '../pull-request-review/review-context.ts'

const entriesByActivity = processState({
  key: '@notrecode/pr-cockpit/conversation-entry-key#entriesByActivity',
  make: () => new WeakMap<PullRequestActivity, ReadonlyArray<ConversationEntry>>(),
})

// oxlint-disable-next-line antislop/no-export-bag -- the conversation entry memo seam: the conversation view derives cached entries, keys and shared dependency keys together; nothing else owns these pure functions
export const cachedConversationEntries = (activity: PullRequestActivity): ReadonlyArray<ConversationEntry> => {
  const held = entriesByActivity.get(activity)
  if (held !== undefined) {
    return held
  }
  const entries = conversationEntriesOf(activity)
  entriesByActivity.set(activity, entries)
  return entries
}

export const conversationEntryKeyOf = (entry: ConversationEntry): string =>
  Match.valueTags(entry, {
    Comment: comment => `comment:${comment.comment.id}`,
    Review: review => `review:${review.review.id}`,
    Thread: thread => `thread:${thread.thread.id}`,
  })

const entryIdsOf = (entry: ConversationEntry, review: PullRequestReviewState): ReadonlyArray<string> =>
  Match.valueTags(entry, {
    Comment: comment => [comment.comment.id],
    Review: reviewEntry => [reviewEntry.review.id],
    Thread: thread => {
      const comments = threadCommentsOf(thread.thread, review).comments
      return [thread.thread.id, ...comments.map(comment => comment.id)]
    },
  })

const fieldTouchesEntry = (field: ReviewField, entry: ConversationEntry, ids: ReadonlyArray<string>): boolean =>
  Match.valueTags(field, {
    Reply: reply => entry._tag === 'Thread' && reply.threadId === entry.thread.id,
    Edit: edit => ids.includes(edit.commentId),
    Comment: () => false,
    Summary: () => false,
    Line: () => false,
    Description: () => false,
  })

const writeTouchesEntry = (write: PullRequestReviewWrite, entry: ConversationEntry, ids: ReadonlyArray<string>): boolean =>
  Match.valueTags(write, {
    Reply: reply => entry._tag === 'Thread' && reply.threadId === entry.thread.id,
    EditComment: edit => ids.includes(edit.commentId),
    SetThreadResolved: resolve => entry._tag === 'Thread' && resolve.threadId === entry.thread.id,
    SetReaction: reaction => reaction.subjectId !== null && ids.includes(reaction.subjectId),
    Comment: () => false,
    SetReviewerRequested: () => false,
    SubmitReview: () => false,
  })

const taskTouchesEntry = (key: string, entry: ConversationEntry, ids: ReadonlyArray<string>): boolean => {
  if (entry._tag === 'Thread') {
    const threadId = entry.thread.id
    if (key === resolveTaskKey(threadId) || key === threadCommentsTaskKey(threadId) || key === reviewFieldKey({ _tag: 'Reply', threadId })) {
      return true
    }
  }
  return ids.some(
    id =>
      key === reactionTaskKey(id) ||
      key === reviewFieldKey({ _tag: 'Edit', commentId: id, place: 'conversation' }) ||
      key === reviewFieldKey({ _tag: 'Edit', commentId: id, place: 'thread' }),
  )
}

export const conversationEntryDependencyKey = (entry: ConversationEntry, review: PullRequestReviewState, reactors: ReactorsState): string => {
  const ids = entryIdsOf(entry, review)
  const texts = review.drafts.texts.filter(({ field }) => fieldTouchesEntry(field, entry, ids))
  const closedTexts = review.drafts.closedTexts.filter(({ field }) => fieldTouchesEntry(field, entry, ids))
  const unanswered = review.drafts.unanswered.filter(write => writeTouchesEntry(write, entry, ids))
  const tasks = review.tasks.filter(task => taskTouchesEntry(task.key, entry, ids))
  const thread =
    entry._tag === 'Thread'
      ? [
          review.threadFolds[entry.thread.id] ?? null,
          review.heldReplies.includes(entry.thread.id),
          review.laterComments[entry.thread.id] ?? null,
          review.threadReadings[entry.thread.id] ?? null,
        ]
      : null
  return JSON.stringify([texts, closedTexts, unanswered, tasks, thread, reactorsEntryKey(reactors, ids), writingOfEntry(entry, review, ids)])
}

const writingOfEntry = (entry: ConversationEntry, review: PullRequestReviewState, ids: ReadonlyArray<string>): ReadonlyArray<readonly [string, unknown]> => {
  const keys = [
    ...(entry._tag === 'Thread' ? [reviewFieldKey({ _tag: 'Reply', threadId: entry.thread.id })] : []),
    ...ids.flatMap(id => [
      reviewFieldKey({ _tag: 'Edit', commentId: id, place: 'conversation' }),
      reviewFieldKey({ _tag: 'Edit', commentId: id, place: 'thread' }),
    ]),
  ]
  return keys.flatMap(key => (Object.hasOwn(review.writing, key) ? [[key, review.writing[key]] as const] : []))
}

export const sharedEntryContextKey = (context: ReviewContext): string =>
  JSON.stringify({
    newestHeadSha: context.newestHeadSha,
    pullRequest: pullRequestTargetKey(context.pullRequest),
    pullRequestUrl: context.pullRequestUrl,
    permissions: context.permissions,
    nowMillis: context.nowMillis,
    handoffView: context.handoffView,
    restored: context.review.restored,
    fieldToFocusOnClose: context.review.fieldToFocusOnClose,
    dialog: context.review.dialog,
    reactionPicker: context.review.reactionPicker,
    handedOff: context.review.handedOff,
    choosingLines: context.review.choosingLines,
    writingPeople: context.writingPeople ?? [],
  })
