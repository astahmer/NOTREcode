import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import { makePullRequestFile, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { useBrowserPage } from '../../support/ui/browser-page.ts'
import { ReviewMessage, reviewFieldKey } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import type { ClosedText, KeptComment, ReviewDrafts, ReviewField } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { initialReviewState, reviewAfter, submissionStandingOf, unansweredWriteOf } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import type { PullRequestReviewState, ReviewFacts, ReviewStep } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import { noReviewDrafts, shownDraftsAfter } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { keepReviewDrafts, readReviewDrafts, reviewDraftsStorageKey } from '../../../src/ui/pull-request-review/review-drafts-storage.ts'
import {
  EDIT_CHANGED_WARNING,
  editChangedSinceStarted,
  unfinishedCommentCountForDiscardQuestion,
  unfinishedCommentCountForSubmit,
} from '../../../src/ui/pull-request-review/review-closed-texts.ts'
import { writingModeOf } from '../../../src/ui/pull-request-review/writing-state.ts'

const facts: ReviewFacts = {
  headSha: 'aaaa',
  shownHeadSha: 'aaaa',
  newestHeadSha: null,
  detailHeadSha: 'aaaa',
  detailReading: false,
  pullRequestOpen: true,
  dialogOpen: true,
  loadingNewCommits: false,
  viewerApproved: false,
  diffOnScreen: true,
  verdicts: ['comment', 'approve', 'request-changes'],
  diff: { _tag: 'Read', files: [makePullRequestFile()] },
  filesTruncated: false,
  filesAtLimit: false,
  newCommits: 'none',
}

const target = makePullRequestTarget(7)
const anchor = (line: number) => ({ path: 'src/queue.ts', start: null, end: { side: 'new' as const, line } })
const range = { path: 'src/queue.ts', start: { side: 'new' as const, line: 2 }, end: { side: 'new' as const, line: 4 } }
const quoteAtomic = quotedLinesAt(parseUnifiedPatch(makePullRequestFile().patch ?? ''), anchor(2)) ?? {
  before: 'const open = false',
  lines: ['const open = true'],
  after: null,
}
const lineField: ReviewField = { _tag: 'Line', anchor: anchor(2), quote: quoteAtomic }
const rangeField: ReviewField = { _tag: 'Line', anchor: range, quote: quoteAtomic }
const replyField: ReviewField = { _tag: 'Reply', threadId: 'thread-1' }
const editField: ReviewField = { _tag: 'Edit', commentId: 'comment-1', place: 'conversation' }
const keptComment: KeptComment = { anchor: anchor(2), quote: quoteAtomic, body: 'Old body' }

const after = (review: PullRequestReviewState, ...messages: ReadonlyArray<ReviewMessage>) => {
  let step: ReviewStep = { review, asks: [] }
  for (const message of messages) {
    step = reviewAfter(step.review, message, facts)
  }
  return step
}

const closed = (field: ReviewField, text: string, started = ''): ClosedText => ({ field, text, started })

describe('closed field texts', () => {
  it('closes and reopens a line comment, reply and published edit, keeping the text and its start', () => {
    for (const [field, started, text, openedWith] of [
      [lineField, '', 'Why open?', ''],
      [replyField, '', 'Because.', ''],
      [editField, 'Original body', 'Changed body', 'Original body'],
    ] as const) {
      const opened = after(initialReviewState, ReviewMessage.OpenedField({ field, text: openedWith }))
      const typed = after(opened.review, ReviewMessage.TypedText({ field, text }))
      const previewed = after(typed.review, ReviewMessage.SelectedWritingMode({ field, mode: 'preview', focusTextarea: false }))
      expect(writingModeOf(previewed.review.writing, reviewFieldKey(field))).toBe('preview')
      const closedStep = after(previewed.review, ReviewMessage.ClosedField({ field }))
      expect(closedStep.review.drafts.texts).toEqual([])
      expect(closedStep.review.drafts.closedTexts).toEqual([closed(field, text, started)])
      expect(closedStep.asks).toEqual([])

      const reopened = after(closedStep.review, ReviewMessage.OpenedField({ field, text: openedWith }))
      expect(reopened.review.drafts.closedTexts).toEqual([])
      expect(reopened.review.drafts.texts).toEqual([field._tag === 'Edit' ? { field, text, started } : { field, text }])
      expect(reopened.asks).toEqual([{ _tag: 'FocusField', field }])
      expect(writingModeOf(reopened.review.writing, reviewFieldKey(field))).toBe('write')
    }
  })

  it('keeps a line range on the same range when reopened', () => {
    const opened = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: rangeField, text: '' }),
      ReviewMessage.TypedText({ field: rangeField, text: 'Both lines' }),
    )
    const away = after(opened.review, ReviewMessage.ClosedField({ field: rangeField }))
    expect(away.review.drafts.closedTexts).toEqual([closed(rangeField, 'Both lines')])
    const back = after(away.review, ReviewMessage.OpenedField({ field: rangeField, text: '' }))
    expect(back.review.drafts.texts).toEqual([{ field: rangeField, text: 'Both lines' }])
    expect(back.review.drafts.closedTexts).toEqual([])
  })

  it('leaves nothing behind for blank or unchanged text', () => {
    const unchanged = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: editField, text: 'Original body' }),
      ReviewMessage.ClosedField({ field: editField }),
    )
    expect(unchanged.review.drafts).toEqual(noReviewDrafts)

    const blank = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: replyField, text: '' }),
      ReviewMessage.TypedText({ field: replyField, text: '   ' }),
      ReviewMessage.ClosedField({ field: replyField }),
    )
    expect(blank.review.drafts).toEqual(noReviewDrafts)

    const editUnchanged = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: editField, text: 'Original body' }),
      ReviewMessage.TypedText({ field: editField, text: 'Original body' }),
      ReviewMessage.ClosedField({ field: editField }),
    )
    expect(editUnchanged.review.drafts).toEqual(noReviewDrafts)
  })

  it('says when the edited comment changed on GitHub since the edit began', () => {
    const entry = closed(editField, 'Changed body', 'Original body')
    expect(editChangedSinceStarted(entry, 'Original body')).toBe(false)
    expect(editChangedSinceStarted(entry, 'New body on GitHub')).toBe(true)
    expect(EDIT_CHANGED_WARNING).toBe('The comment changed on GitHub since this edit began.')
    expect(editChangedSinceStarted(closed(lineField, 'Why?', ''), 'Anything')).toBe(false)
  })

  it('discards one closed text and asks for a sensible place for focus', () => {
    const closedStep = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: replyField, text: '' }),
      ReviewMessage.TypedText({ field: replyField, text: 'Because.' }),
      ReviewMessage.ClosedField({ field: replyField }),
    )
    const discarded = after(closedStep.review, ReviewMessage.DiscardedFieldText({ field: replyField }))
    expect(discarded.review.drafts).toEqual(noReviewDrafts)
    expect(discarded.asks).toEqual([{ _tag: 'FocusAfterDiscard', field: replyField }])
    expect(after(discarded.review, ReviewMessage.CompletedFocusAfterDiscard({ found: true })).asks).toEqual([])
    expect(after(discarded.review, ReviewMessage.CompletedFocusAfterDiscard({ found: false })).asks).toEqual([{ _tag: 'FocusViewButton' }])
  })
})

describe('closed texts in storage and windows', () => {
  const target = makePullRequestTarget(7)
  const key = reviewDraftsStorageKey(target)

  it.effect('reads drafts written before closed texts existed', () =>
    Effect.gen(function* () {
      useBrowserPage()
      globalThis.localStorage.setItem(key, JSON.stringify({ comments: [keptComment], texts: [], unanswered: [] }))
      const read = yield* readReviewDrafts(target)
      expect(read.setAsideAs).toBeNull()
      expect(read.drafts.closedTexts).toEqual([])
      expect(read.drafts.comments).toEqual([keptComment])
    }),
  )

  it.effect('stores closed edits and other closed texts and reaches another window', () =>
    Effect.gen(function* () {
      useBrowserPage()
      const closedDrafts: ReviewDrafts = { ...noReviewDrafts, closedTexts: [closed(editField, 'Changed body', 'Original body')] }
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: closedDrafts })
      expect((yield* readReviewDrafts(target)).drafts).toEqual(closedDrafts)
      const heard = shownDraftsAfter(noReviewDrafts, { before: noReviewDrafts, after: closedDrafts })
      expect(heard).toEqual(closedDrafts)
    }),
  )

  it('moves between open and closed in other windows without keeping both', () => {
    const closedDrafts: ReviewDrafts = { ...noReviewDrafts, closedTexts: [closed(replyField, 'Because.')] }
    const openDrafts: ReviewDrafts = { ...noReviewDrafts, texts: [{ field: replyField, text: 'Because.' }] }
    const other = shownDraftsAfter(closedDrafts, { before: closedDrafts, after: openDrafts })
    expect(other).toEqual(openDrafts)
    const back = shownDraftsAfter(openDrafts, { before: openDrafts, after: closedDrafts })
    expect(back).toEqual(closedDrafts)
    const removed = shownDraftsAfter(openDrafts, { before: openDrafts, after: noReviewDrafts })
    expect(removed).toEqual(noReviewDrafts)
  })

  it('keeps a differing text instead of dropping it silently', () => {
    const mine: ReviewDrafts = { ...noReviewDrafts, closedTexts: [closed(replyField, 'Mine')] }
    const theirs: ReviewDrafts = {
      ...noReviewDrafts,
      texts: [{ field: { _tag: 'Reply', threadId: 'thread-1' }, text: 'Theirs' }],
    }
    const heard = shownDraftsAfter(mine, { before: { ...noReviewDrafts, closedTexts: [closed(replyField, 'Theirs')] }, after: theirs })
    expect(heard).toEqual(mine)
  })

  it('takes a closed text discarded in another window, and keeps a differing local closed text', () => {
    const mine: ReviewDrafts = { ...noReviewDrafts, closedTexts: [closed(replyField, 'Mine')] }
    const theirs: ReviewDrafts = { ...noReviewDrafts, closedTexts: [closed(replyField, 'Theirs')] }
    const discarded = after(
      { ...initialReviewState, restored: true, drafts: mine, kept: mine },
      ReviewMessage.ChangedKeptDrafts({ change: { before: mine, after: noReviewDrafts } }),
    ).review
    expect(discarded.drafts).toEqual(noReviewDrafts)
    expect(discarded.kept).toEqual(noReviewDrafts)

    const kept = after(
      { ...initialReviewState, restored: true, drafts: mine, kept: mine },
      ReviewMessage.ChangedKeptDrafts({ change: { before: theirs, after: noReviewDrafts } }),
    ).review
    expect(kept.drafts).toEqual(mine)
    expect(kept.kept).toEqual(mine)
  })
})

describe('closed texts and pending writes', () => {
  const reply = { _tag: 'Reply', threadId: 'thread-1', body: 'Because.' } as const
  const sendReply = (review: PullRequestReviewState) =>
    after(
      review,
      ReviewMessage.OpenedField({ field: replyField, text: '' }),
      ReviewMessage.TypedText({ field: replyField, text: reply.body }),
      ReviewMessage.SubmittedField({ field: replyField }),
    )

  it('keeps text and maybe-sent protection when cancelled after an unconfirmed send, reopening both, and only discard clears them', () => {
    const sent = sendReply(initialReviewState)
    expect(sent.asks).toEqual([{ _tag: 'Write', write: reply }])
    const unconfirmed = after(
      sent.review,
      ReviewMessage.SucceededWriteReview({ pullRequest: target, write: reply, output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
    )
    const cancelled = after(unconfirmed.review, ReviewMessage.ClosedField({ field: replyField }))
    expect(cancelled.review.drafts.texts).toEqual([])
    expect(cancelled.review.drafts.closedTexts).toEqual([closed(replyField, reply.body)])
    expect(cancelled.review.drafts.unanswered).toEqual([reply])

    const reopened = after(cancelled.review, ReviewMessage.OpenedField({ field: replyField, text: '' }))
    expect(reopened.review.drafts.texts).toEqual([{ field: replyField, text: reply.body }])
    expect(reopened.review.drafts.unanswered).toEqual([reply])
    expect(after(reopened.review, ReviewMessage.SubmittedField({ field: replyField })).asks).toEqual([])

    const discarded = after(cancelled.review, ReviewMessage.DiscardedFieldText({ field: replyField }))
    expect(discarded.review.drafts).toEqual(noReviewDrafts)
    expect(discarded.review.tasks).toEqual([])
  })

  it('keeps one copy while a send is running: success leaves nothing, failure leaves the text', () => {
    const sent = sendReply(initialReviewState)
    const cancelled = after(sent.review, ReviewMessage.ClosedField({ field: replyField }))
    expect(cancelled.review.drafts.texts).toEqual([])
    expect(cancelled.review.drafts.closedTexts).toEqual([])
    expect(cancelled.review.drafts.unanswered).toEqual([reply])

    const done = after(cancelled.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write: reply, output: { _tag: 'Done' } }))
    expect(done.review.drafts).toEqual(noReviewDrafts)
    expect(done.review.tasks).toEqual([])

    const failed = after(
      cancelled.review,
      ReviewMessage.SucceededWriteReview({ pullRequest: target, write: reply, output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
    )
    expect(failed.review.drafts.closedTexts).toEqual([])
    expect(failed.review.drafts.texts).toEqual([{ field: replyField, text: reply.body }])
    expect(failed.review.drafts.unanswered).toEqual([reply])
    expect(failed.review.tasks).toEqual([{ key: 'reply:thread-1', failure: { _tag: 'Failed', message: 'GitHub timed out' } }])
  })

  it('keeps the text of a refused reply, and cancelling then reopening sends once more', () => {
    const sent = sendReply(initialReviewState)
    const refused = after(
      sent.review,
      ReviewMessage.SucceededWriteReview({ pullRequest: target, write: reply, output: { _tag: 'Blocked', message: 'The conversation is locked.' } }),
    )
    expect(refused.review.drafts.unanswered).toEqual([])
    expect(refused.review.drafts.texts).toEqual([{ field: replyField, text: reply.body }])
    const cancelled = after(refused.review, ReviewMessage.ClosedField({ field: replyField }))
    expect(cancelled.review.drafts.closedTexts).toEqual([closed(replyField, reply.body)])
    expect(cancelled.review.drafts.unanswered).toEqual([])
    const reopened = after(cancelled.review, ReviewMessage.OpenedField({ field: replyField, text: '' }))
    expect(reopened.review.drafts.texts).toEqual([{ field: replyField, text: reply.body }])
    expect(after(reopened.review, ReviewMessage.SubmittedField({ field: replyField })).asks).toEqual([{ _tag: 'Write', write: reply }])
  })
})

describe('closed texts and reviews', () => {
  const withPendingComment: PullRequestReviewState = {
    ...initialReviewState,
    verdict: 'comment',
    drafts: { ...noReviewDrafts, comments: [keptComment] },
  }

  it('does not block the review when a changed pending comment edit is cancelled, sends the comment, and keeps the edit as an unfinished comment', () => {
    const opened = after(withPendingComment, ReviewMessage.OpenedField({ field: lineField, text: keptComment.body }))
    const changed = after(opened.review, ReviewMessage.TypedText({ field: lineField, text: 'New body' }))
    expect(submissionStandingOf(changed.review, { ...facts, dialogOpen: false })).toMatchObject({ _tag: 'Blocked', block: { _tag: 'UnsavedEdit' } })

    const cancelled = after(changed.review, ReviewMessage.ClosedField({ field: lineField }))
    expect(cancelled.review.drafts.closedTexts).toEqual([closed(lineField, 'New body', keptComment.body)])
    expect(cancelled.review.drafts.comments).toEqual([keptComment])
    expect(submissionStandingOf(cancelled.review, { ...facts, dialogOpen: false })).toMatchObject({
      _tag: 'Ready',
      submission: { comments: [{ anchor: keptComment.anchor, body: keptComment.body }] },
    })
    const write = {
      _tag: 'SubmitReview',
      verdict: 'comment',
      body: '',
      comments: [{ anchor: keptComment.anchor, body: keptComment.body }],
      expectedHeadSha: 'aaaa',
    } as const
    const sent = after(cancelled.review, ReviewMessage.SubmittedField({ field: { _tag: 'Summary' } }))
    expect(sent.asks).toEqual([{ _tag: 'Write', write }])
    const done = after(sent.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }))
    expect(done.review.drafts.comments).toEqual([])
    expect(done.review.drafts.closedTexts).toEqual([closed(lineField, 'New body', keptComment.body)])
  })

  it('counts closed line comments in the submit note and the discard question, and discarding comments keeps them', () => {
    const review: PullRequestReviewState = {
      ...withPendingComment,
      drafts: {
        ...noReviewDrafts,
        comments: [keptComment, { ...keptComment, anchor: anchor(4), body: 'Second' }],
        closedTexts: [closed(lineField, 'New body', keptComment.body), closed({ _tag: 'Line', anchor: anchor(9), quote: quoteAtomic }, 'Another')],
        texts: [{ field: replyField, text: 'A reply' }],
      },
    }
    expect(unfinishedCommentCountForSubmit(review)).toBe(2)
    expect(unfinishedCommentCountForDiscardQuestion(review)).toBe(2)

    const asked = after(review, ReviewMessage.ClickedDiscardKeptComments())
    const done = after(asked.review, ReviewMessage.ConfirmedDiscardKeptComments())
    expect(done.review.drafts.comments).toEqual([])
    expect(done.review.drafts.closedTexts).toEqual(review.drafts.closedTexts)
    expect(done.review.drafts.texts).toEqual(review.drafts.texts)

    const removed = after(review, ReviewMessage.RemovedKeptComment({ anchor: keptComment.anchor }))
    expect(removed.review.drafts.closedTexts).toEqual(review.drafts.closedTexts)
  })
})

describe('closed field text corrections', () => {
  const replyWrite = { _tag: 'Reply', threadId: 'thread-1', body: 'Because' } as const
  const editWrite = { _tag: 'EditComment', commentId: 'comment-1', place: 'conversation', body: 'Changed body' } as const

  it.effect('keeps a reopened edit stored until sent or cancelled unchanged and in another window', () =>
    Effect.gen(function* () {
      const opened = after(
        initialReviewState,
        ReviewMessage.OpenedField({ field: editField, text: 'Original body' }),
        ReviewMessage.TypedText({ field: editField, text: 'Changed body' }),
      )
      const closedStep = after(opened.review, ReviewMessage.ClosedField({ field: editField }))
      const reopened = after(closedStep.review, ReviewMessage.OpenedField({ field: editField, text: 'Original body' }))
      expect(reopened.review.drafts.texts).toEqual([{ field: editField, text: 'Changed body', started: 'Original body' }])
      useBrowserPage()
      const stored = yield* keepReviewDrafts(target, { before: closedStep.review.drafts, after: reopened.review.drafts })
      expect((yield* readReviewDrafts(target)).drafts).toEqual(reopened.review.drafts)
      expect(shownDraftsAfter(closedStep.review.drafts, stored.change)).toEqual(reopened.review.drafts)

      const unchanged = after(
        reopened.review,
        ReviewMessage.TypedText({ field: editField, text: 'Original body' }),
        ReviewMessage.ClosedField({ field: editField }),
      )
      expect(unchanged.review.drafts).toEqual(noReviewDrafts)

      const sent = after(reopened.review, ReviewMessage.SubmittedField({ field: editField }))
      expect(sent.asks).toEqual([{ _tag: 'Write', write: editWrite }])
      const done = after(sent.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write: editWrite, output: { _tag: 'Done' } }))
      expect(done.review.drafts).toEqual(noReviewDrafts)
    }),
  )

  it('keeps a local open edit that differs over a cancelled edit from another window', () => {
    const local: ReviewDrafts = { ...noReviewDrafts, texts: [{ field: editField, text: 'Typing', started: 'Original body' }] }
    const before: ReviewDrafts = { ...noReviewDrafts, texts: [{ field: editField, text: 'Cancelled', started: 'Original body' }] }
    const afterCancel: ReviewDrafts = { ...noReviewDrafts, closedTexts: [closed(editField, 'Cancelled', 'Original body')] }
    expect(shownDraftsAfter(local, { before, after: afterCancel })).toEqual(local)
    expect(shownDraftsAfter(local, { before: noReviewDrafts, after: afterCancel })).toEqual(local)
  })

  it('keeps text typed after pressing send as unfinished only when it differs from the body being sent', () => {
    const replySent = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: replyField, text: '' }),
      ReviewMessage.TypedText({ field: replyField, text: 'Because' }),
      ReviewMessage.SubmittedField({ field: replyField }),
    ).review
    expect(replySent.drafts.unanswered).toEqual([replyWrite])
    const replyMore = after(replySent, ReviewMessage.TypedText({ field: replyField, text: 'Because more' }), ReviewMessage.ClosedField({ field: replyField }))
    expect(replyMore.review.drafts.texts).toEqual([])
    expect(replyMore.review.drafts.closedTexts).toEqual([closed(replyField, 'Because more', '')])
    expect(replyMore.review.drafts.unanswered).toEqual([replyWrite])
    expect(replyMore.review.tasks).toEqual([{ key: 'reply:thread-1', failure: null }])
    const replySame = after(replySent, ReviewMessage.ClosedField({ field: replyField }))
    expect(replySame.review.drafts.texts).toEqual([])
    expect(replySame.review.drafts.closedTexts).toEqual([])
    expect(replySame.review.drafts.unanswered).toEqual([replyWrite])

    const editSent = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: editField, text: 'Original body' }),
      ReviewMessage.TypedText({ field: editField, text: 'Changed body' }),
      ReviewMessage.SubmittedField({ field: editField }),
    ).review
    const editMore = after(editSent, ReviewMessage.TypedText({ field: editField, text: 'Changed more' }), ReviewMessage.ClosedField({ field: editField }))
    expect(editMore.review.drafts.texts).toEqual([])
    expect(editMore.review.drafts.closedTexts).toEqual([closed(editField, 'Changed more', 'Original body')])
    expect(editMore.review.drafts.unanswered).toEqual([editWrite])
  })

  it('drops only the text when Discarding while a send runs and keeps protection without restoring text on failure', () => {
    const sent = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: replyField, text: '' }),
      ReviewMessage.TypedText({ field: replyField, text: 'Because' }),
      ReviewMessage.SubmittedField({ field: replyField }),
    ).review
    const closedStep = after(sent, ReviewMessage.TypedText({ field: replyField, text: 'Because more' }), ReviewMessage.ClosedField({ field: replyField }))
    expect(closedStep.review.drafts.closedTexts).toEqual([closed(replyField, 'Because more', '')])
    const discarded = after(closedStep.review, ReviewMessage.DiscardedFieldText({ field: replyField }))
    expect(discarded.review.drafts.texts).toEqual([])
    expect(discarded.review.drafts.closedTexts).toEqual([])
    expect(discarded.review.drafts.unanswered).toEqual([replyWrite])
    expect(discarded.review.tasks).toEqual([{ key: 'reply:thread-1', failure: null, textDiscarded: true }])

    const unconfirmed = after(
      discarded.review,
      ReviewMessage.SucceededWriteReview({ pullRequest: target, write: replyWrite, output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
    )
    expect(unconfirmed.review.drafts.texts).toEqual([])
    expect(unconfirmed.review.drafts.closedTexts).toEqual([])
    expect(unconfirmed.review.drafts.unanswered).toEqual([replyWrite])
    expect(unconfirmed.review.tasks).toEqual([{ key: 'reply:thread-1', failure: { _tag: 'Failed', message: 'GitHub timed out' }, textDiscarded: true }])
    expect(unansweredWriteOf(unconfirmed.review, 'reply:thread-1')).toEqual(replyWrite)

    const failedWrite = after(discarded.review, ReviewMessage.FailedWriteReview({ pullRequest: target, write: replyWrite, message: 'The connection closed' }))
    expect(failedWrite.review.drafts.texts).toEqual([])
    expect(failedWrite.review.drafts.unanswered).toEqual([replyWrite])
    expect(unansweredWriteOf(failedWrite.review, 'reply:thread-1')).toEqual(replyWrite)

    const success = after(discarded.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write: replyWrite, output: { _tag: 'Done' } }))
    expect(success.review.drafts).toEqual(noReviewDrafts)
    expect(success.review.tasks).toEqual([])
  })

  it('keeps the sent text when a reply or edit send is cancelled and reopened before its answer, then fails', () => {
    const replySent = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: replyField, text: '' }),
      ReviewMessage.TypedText({ field: replyField, text: 'Because' }),
      ReviewMessage.SubmittedField({ field: replyField }),
    ).review
    const replyClosed = after(replySent, ReviewMessage.ClosedField({ field: replyField })).review
    expect(replyClosed.drafts.texts).toEqual([])
    expect(replyClosed.drafts.closedTexts).toEqual([])
    const replyReopened = after(replyClosed, ReviewMessage.OpenedField({ field: replyField, text: '' }))
    expect(replyReopened.review.drafts.texts).toEqual([{ field: replyField, text: 'Because' }])
    expect(replyReopened.asks).toEqual([{ _tag: 'FocusField', field: replyField }])
    expect(after(replyReopened.review, ReviewMessage.SubmittedField({ field: replyField })).asks).toEqual([])
    const replyFailed = after(
      replyReopened.review,
      ReviewMessage.FailedWriteReview({ pullRequest: target, write: replyWrite, message: 'The connection closed' }),
    )
    expect(replyFailed.review.drafts.texts).toEqual([{ field: replyField, text: 'Because' }])
    expect(replyFailed.review.drafts.unanswered).toEqual([replyWrite])
    expect(unansweredWriteOf(replyFailed.review, 'reply:thread-1')).toEqual(replyWrite)

    const editSent = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: editField, text: 'Original body' }),
      ReviewMessage.TypedText({ field: editField, text: 'Changed body' }),
      ReviewMessage.SubmittedField({ field: editField }),
    ).review
    const editClosed = after(editSent, ReviewMessage.ClosedField({ field: editField })).review
    const editReopened = after(editClosed, ReviewMessage.OpenedField({ field: editField, text: 'Original body' }))
    expect(editReopened.review.drafts.texts).toEqual([{ field: editField, text: 'Changed body', started: 'Original body' }])
    expect(after(editReopened.review, ReviewMessage.SubmittedField({ field: editField })).asks).toEqual([])
    const editFailed = after(editReopened.review, ReviewMessage.FailedWriteReview({ pullRequest: target, write: editWrite, message: 'The connection closed' }))
    expect(editFailed.review.drafts.texts).toEqual([{ field: editField, text: 'Changed body', started: 'Original body' }])
    expect(editFailed.review.drafts.unanswered).toEqual([editWrite])
    expect(unansweredWriteOf(editFailed.review, reviewFieldKey(editField))).toEqual(editWrite)
  })

  it('closes a reopened reply or edit on success when its text is the sent body, and keeps its own text when it differs', () => {
    const replySent = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: replyField, text: '' }),
      ReviewMessage.TypedText({ field: replyField, text: 'Because' }),
      ReviewMessage.SubmittedField({ field: replyField }),
    ).review
    const replyReopened = after(
      after(replySent, ReviewMessage.ClosedField({ field: replyField })).review,
      ReviewMessage.OpenedField({ field: replyField, text: '' }),
    )
    const replyDone = after(replyReopened.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write: replyWrite, output: { _tag: 'Done' } }))
    expect(replyDone.review.drafts).toEqual(noReviewDrafts)
    expect(replyDone.review.tasks).toEqual([])

    const editSent = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: editField, text: 'Original body' }),
      ReviewMessage.TypedText({ field: editField, text: 'Changed body' }),
      ReviewMessage.SubmittedField({ field: editField }),
    ).review
    const editReopened = after(
      after(editSent, ReviewMessage.ClosedField({ field: editField })).review,
      ReviewMessage.OpenedField({ field: editField, text: 'Original body' }),
    )
    const editDone = after(editReopened.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write: editWrite, output: { _tag: 'Done' } }))
    expect(editDone.review.drafts).toEqual(noReviewDrafts)
    expect(editDone.review.tasks).toEqual([])

    const editAgainSent = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: editField, text: 'Original body' }),
      ReviewMessage.TypedText({ field: editField, text: 'Changed body' }),
      ReviewMessage.SubmittedField({ field: editField }),
    ).review
    const editAgainReopened = after(
      after(editAgainSent, ReviewMessage.ClosedField({ field: editField })).review,
      ReviewMessage.OpenedField({ field: editField, text: 'Original body' }),
    )
    const editOwn = after(editAgainReopened.review, ReviewMessage.TypedText({ field: editField, text: 'Changed body plus' }))
    const editOwnDone = after(editOwn.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write: editWrite, output: { _tag: 'Done' } }))
    expect(editOwnDone.review.drafts.texts).toEqual([{ field: editField, text: 'Changed body plus', started: 'Changed body' }])
    expect(editOwnDone.review.tasks).toEqual([])

    const replyOwnSent = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: replyField, text: '' }),
      ReviewMessage.TypedText({ field: replyField, text: 'Because' }),
      ReviewMessage.SubmittedField({ field: replyField }),
    ).review
    const replyOwnReopened = after(
      after(replyOwnSent, ReviewMessage.ClosedField({ field: replyField })).review,
      ReviewMessage.OpenedField({ field: replyField, text: '' }),
    )
    const replyOwn = after(replyOwnReopened.review, ReviewMessage.TypedText({ field: replyField, text: 'Because plus' }))
    const replyOwnDone = after(replyOwn.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write: replyWrite, output: { _tag: 'Done' } }))
    expect(replyOwnDone.review.drafts.texts).toEqual([{ field: replyField, text: 'Because plus' }])
    expect(replyOwnDone.review.drafts.closedTexts).toEqual([])
    expect(replyOwnDone.review.tasks).toEqual([])
  })
})

describe('closed field unconfirmed send corrections', () => {
  const editWrite = { _tag: 'EditComment', commentId: 'comment-1', place: 'conversation', body: 'Changed body' } as const
  const replyWrite = { _tag: 'Reply', threadId: 'thread-1', body: 'A' } as const

  it.effect('restores an unanswered edit or reply body after reload when reopening and keeps it on It is not there', () =>
    Effect.gen(function* () {
      useBrowserPage()
      const editSent = after(
        initialReviewState,
        ReviewMessage.OpenedField({ field: editField, text: 'Original body' }),
        ReviewMessage.TypedText({ field: editField, text: 'Changed body' }),
        ReviewMessage.SubmittedField({ field: editField }),
      ).review
      const editCancelled = after(editSent, ReviewMessage.ClosedField({ field: editField })).review
      expect(editCancelled.drafts.texts).toEqual([])
      expect(editCancelled.drafts.closedTexts).toEqual([])
      expect(editCancelled.drafts.unanswered).toEqual([editWrite])
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: editCancelled.drafts })
      const editFresh = after(initialReviewState, ReviewMessage.RestoredDrafts({ drafts: (yield* readReviewDrafts(target)).drafts, setAsideAs: null })).review
      expect(editFresh.tasks).toEqual([])
      const editReopened = after(editFresh, ReviewMessage.OpenedField({ field: editField, text: 'Original body' }))
      expect(editReopened.review.drafts.texts).toEqual([{ field: editField, text: 'Changed body', started: 'Original body' }])
      const editNotThere = after(editReopened.review, ReviewMessage.ToldWhetherSent({ taskKey: reviewFieldKey(editField), sent: false }))
      expect(editNotThere.review.drafts.texts).toEqual([{ field: editField, text: 'Changed body', started: 'Original body' }])
      expect(editNotThere.review.drafts.unanswered).toEqual([])

      useBrowserPage()
      const replySent = after(
        initialReviewState,
        ReviewMessage.OpenedField({ field: replyField, text: '' }),
        ReviewMessage.TypedText({ field: replyField, text: 'A' }),
        ReviewMessage.SubmittedField({ field: replyField }),
      ).review
      const replyCancelled = after(replySent, ReviewMessage.ClosedField({ field: replyField })).review
      expect(replyCancelled.drafts.texts).toEqual([])
      expect(replyCancelled.drafts.closedTexts).toEqual([])
      expect(replyCancelled.drafts.unanswered).toEqual([replyWrite])
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: replyCancelled.drafts })
      const replyFresh = after(initialReviewState, ReviewMessage.RestoredDrafts({ drafts: (yield* readReviewDrafts(target)).drafts, setAsideAs: null })).review
      expect(replyFresh.tasks).toEqual([])
      const replyReopened = after(replyFresh, ReviewMessage.OpenedField({ field: replyField, text: '' }))
      expect(replyReopened.review.drafts.texts).toEqual([{ field: replyField, text: 'A' }])
      const replyNotThere = after(replyReopened.review, ReviewMessage.ToldWhetherSent({ taskKey: reviewFieldKey(replyField), sent: false }))
      expect(replyNotThere.review.drafts.texts).toEqual([{ field: replyField, text: 'A' }])
      expect(replyNotThere.review.drafts.unanswered).toEqual([])
    }),
  )

  it.effect('stores an open edit with unknown start after It is not there, reloads it, and never warns falsely after Cancel', () =>
    Effect.gen(function* () {
      useBrowserPage()
      const sent = after(
        initialReviewState,
        ReviewMessage.OpenedField({ field: editField, text: 'Original body' }),
        ReviewMessage.TypedText({ field: editField, text: 'Changed body' }),
        ReviewMessage.SubmittedField({ field: editField }),
      ).review
      const cancelled = after(sent, ReviewMessage.ClosedField({ field: editField })).review
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: cancelled.drafts })
      const fresh = after(initialReviewState, ReviewMessage.RestoredDrafts({ drafts: (yield* readReviewDrafts(target)).drafts, setAsideAs: null })).review
      const notThere = after(fresh, ReviewMessage.ToldWhetherSent({ taskKey: reviewFieldKey(editField), sent: false })).review
      expect(notThere.drafts.texts).toEqual([{ field: editField, text: 'Changed body' }])
      expect(notThere.drafts.unanswered).toEqual([])
      yield* keepReviewDrafts(target, { before: noReviewDrafts, after: notThere.drafts })
      const second = (yield* readReviewDrafts(target)).drafts
      expect(second.texts).toEqual([{ field: editField, text: 'Changed body' }])
      const reloaded = after(initialReviewState, ReviewMessage.RestoredDrafts({ drafts: second, setAsideAs: null })).review
      expect(reloaded.drafts.texts).toEqual([{ field: editField, text: 'Changed body' }])
      const closedStep = after(reloaded, ReviewMessage.ClosedField({ field: editField })).review
      expect(closedStep.drafts.closedTexts).toEqual([closed(editField, 'Changed body', '')])
      expect(editChangedSinceStarted(closedStep.drafts.closedTexts[0]!, 'Original body')).toBe(false)
    }),
  )

  it('keeps ordinary text typed after Discarding during a send through both failure and success of the older send', () => {
    const sent = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: replyField, text: '' }),
      ReviewMessage.TypedText({ field: replyField, text: 'A' }),
      ReviewMessage.SubmittedField({ field: replyField }),
    ).review
    const closedDuringSend = after(
      sent,
      ReviewMessage.TypedText({ field: replyField, text: 'A more' }),
      ReviewMessage.ClosedField({ field: replyField }),
    ).review
    const discarded = after(closedDuringSend, ReviewMessage.DiscardedFieldText({ field: replyField })).review
    expect(discarded.drafts.unanswered).toEqual([replyWrite])
    expect(discarded.tasks).toEqual([{ key: 'reply:thread-1', failure: null, textDiscarded: true }])
    const reopened = after(discarded, ReviewMessage.OpenedField({ field: replyField, text: '' }))
    expect(reopened.review.drafts.texts).toEqual([{ field: replyField, text: '' }])
    const cancelled = after(
      reopened.review,
      ReviewMessage.TypedText({ field: replyField, text: 'Another text.' }),
      ReviewMessage.ClosedField({ field: replyField }),
    )
    expect(cancelled.review.drafts.texts).toEqual([])
    expect(cancelled.review.drafts.closedTexts).toEqual([closed(replyField, 'Another text.', '')])
    expect(cancelled.review.drafts.unanswered).toEqual([replyWrite])

    const failed = after(cancelled.review, ReviewMessage.FailedWriteReview({ pullRequest: target, write: replyWrite, message: 'The connection closed' }))
    expect(failed.review.drafts.closedTexts).toEqual([closed(replyField, 'Another text.', '')])
    expect(failed.review.drafts.texts).toEqual([])
    expect(failed.review.tasks).toEqual([{ key: 'reply:thread-1', failure: { _tag: 'Failed', message: 'The connection closed' }, textDiscarded: true }])

    const done = after(cancelled.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write: replyWrite, output: { _tag: 'Done' } }))
    expect(done.review.drafts.closedTexts).toEqual([closed(replyField, 'Another text.', '')])
    expect(done.review.drafts.texts).toEqual([])
    expect(done.review.drafts.unanswered).toEqual([])
    expect(done.review.tasks).toEqual([])
  })

  it('moves a closed edit start to the saved body after its own save', () => {
    const saved = { _tag: 'EditComment', commentId: 'comment-1', place: 'conversation', body: 'Saved body' } as const
    const sent = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: editField, text: 'Original body' }),
      ReviewMessage.TypedText({ field: editField, text: 'Saved body' }),
      ReviewMessage.SubmittedField({ field: editField }),
    ).review
    const cancelled = after(sent, ReviewMessage.TypedText({ field: editField, text: 'After save' }), ReviewMessage.ClosedField({ field: editField })).review
    expect(cancelled.drafts.closedTexts).toEqual([closed(editField, 'After save', 'Original body')])
    const done = after(cancelled, ReviewMessage.SucceededWriteReview({ pullRequest: target, write: saved, output: { _tag: 'Done' } })).review
    expect(done.drafts.closedTexts).toEqual([closed(editField, 'After save', 'Saved body')])
    expect(editChangedSinceStarted(done.drafts.closedTexts[0]!, 'Saved body')).toBe(false)
  })
})
