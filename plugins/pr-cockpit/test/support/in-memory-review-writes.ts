import type { DateTime } from 'effect'
import type { PullRequestActivity, PullRequestComment, Reaction, ReviewThread, SubmittedReview } from '../../src/domain/pull-request-activity.ts'
import type { PullRequestActionResult } from '../../src/domain/pull-request-action.ts'
import type { DraftReviewComment, PullRequestReviewWrite } from '../../src/domain/pull-request-review.ts'

export type InMemoryActivityWrite = Exclude<PullRequestReviewWrite, { readonly _tag: 'SetReviewerRequested' }>

export interface InMemoryWriteContext {
  readonly viewer: string
  readonly now: DateTime.Utc
  readonly nextId: () => string
}

export interface InMemoryWriteOutcome {
  readonly activity: PullRequestActivity
  readonly result: PullRequestActionResult
}

const done: PullRequestActionResult = { _tag: 'Done' }

const withReaction = (reactions: ReadonlyArray<Reaction>, write: Extract<InMemoryActivityWrite, { readonly _tag: 'SetReaction' }>): ReadonlyArray<Reaction> => {
  const found = reactions.find(reaction => reaction.content === write.content)
  if ((found?.viewerHasReacted ?? false) === write.reacted) {
    return reactions
  }
  const count = (found?.count ?? 0) + (write.reacted ? 1 : -1)
  const next = { content: write.content, count, viewerHasReacted: write.reacted }
  return found === undefined
    ? [...reactions, next]
    : reactions.flatMap(reaction => (reaction.content !== write.content ? [reaction] : count === 0 ? [] : [next]))
}

const submittedStates = { comment: 'commented', approve: 'approved', 'request-changes': 'changes-requested' } as const

export const applyInMemoryReviewWrite = (
  activity: PullRequestActivity,
  write: InMemoryActivityWrite,
  { viewer, now, nextId }: InMemoryWriteContext,
): InMemoryWriteOutcome => {
  const remark = (body: string) => {
    const id = nextId()
    return {
      id,
      author: { login: viewer, avatarUrl: `https://avatars.example/${viewer}` },
      body,
      createdAt: now,
      editedAt: null,
      isHidden: false,
      reactions: [],
    }
  }
  const commentOf = (body: string): PullRequestComment => {
    const written = remark(body)
    return { ...written, url: `https://forge.example/comments/${written.id}`, viewerCanEdit: true }
  }
  const threadOf = ({ anchor, body }: DraftReviewComment): ReviewThread => ({
    id: nextId(),
    path: anchor.path,
    side: anchor.end.side,
    line: anchor.end.line,
    startLine: anchor.start?.line ?? null,
    diffHunk: '',
    isResolved: false,
    isOutdated: false,
    viewerCanReply: true,
    viewerCanToggleResolved: true,
    comments: [commentOf(body)],
    nextCommentsCursor: null,
  })
  const accepted = (next: Partial<PullRequestActivity>): InMemoryWriteOutcome => ({ activity: { ...activity, ...next }, result: done })
  const refused = (result: PullRequestActionResult): InMemoryWriteOutcome => ({ activity, result })
  const missing = refused({ _tag: 'Blocked', message: 'In-memory forge no longer shows this: it was deleted.' })
  const updateThread = (threadId: string, may: (thread: ReviewThread) => boolean, update: (thread: ReviewThread) => ReviewThread) => {
    const thread = activity.threads.find(({ id }) => id === threadId)
    if (thread === undefined) {
      return missing
    }
    return may(thread)
      ? accepted({ threads: activity.threads.map(other => (other === thread ? update(thread) : other)) })
      : refused({ _tag: 'NotPermitted', message: 'In-memory forge: the viewer may not do this to the thread' })
  }

  switch (write._tag) {
    case 'Comment':
      return accepted({ comments: [...activity.comments, commentOf(write.body)] })
    case 'Reply':
      return updateThread(
        write.threadId,
        thread => thread.viewerCanReply,
        thread => ({ ...thread, comments: [...thread.comments, commentOf(write.body)] }),
      )
    case 'SetThreadResolved':
      return updateThread(
        write.threadId,
        thread => thread.viewerCanToggleResolved,
        thread => ({ ...thread, isResolved: write.resolved }),
      )
    case 'EditComment': {
      const candidates = write.place === 'conversation' ? activity.comments : activity.threads.flatMap(thread => thread.comments)
      const found = candidates.find(comment => comment.id === write.commentId)
      if (found === undefined) {
        return missing
      }
      if (!found.viewerCanEdit) {
        return refused({ _tag: 'NotPermitted', message: 'In-memory forge: the viewer may not edit this comment' })
      }
      const edit = (comment: PullRequestComment) => (comment === found ? { ...comment, body: write.body, editedAt: now } : comment)
      return accepted({
        comments: activity.comments.map(edit),
        threads: activity.threads.map(thread => ({ ...thread, comments: thread.comments.map(edit) })),
      })
    }
    case 'SetReaction': {
      const { subjectId } = write
      if (subjectId === null) {
        return accepted({ reactions: withReaction(activity.reactions, write) })
      }
      const subjects = [...activity.comments, ...activity.reviews, ...activity.threads.flatMap(thread => thread.comments)]
      if (!subjects.some(({ id }) => id === subjectId)) {
        return missing
      }
      const react = <Subject extends PullRequestComment | SubmittedReview>(subject: Subject): Subject =>
        subject.id === subjectId ? { ...subject, reactions: withReaction(subject.reactions, write) } : subject
      return accepted({
        comments: activity.comments.map(react),
        reviews: activity.reviews.map(react),
        threads: activity.threads.map(thread => ({ ...thread, comments: thread.comments.map(react) })),
      })
    }
    case 'SubmitReview': {
      const written = remark(write.body)
      return accepted({
        reviews: [
          ...activity.reviews,
          {
            ...written,
            url: `https://forge.example/reviews/${written.id}`,
            state: submittedStates[write.verdict],
            commitSha: write.expectedHeadSha,
            viewerDidAuthor: true,
          },
        ],
        threads: [...activity.threads, ...write.comments.map(threadOf)],
      })
    }
  }
}
