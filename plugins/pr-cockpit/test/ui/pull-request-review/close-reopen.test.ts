import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestFile, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import {
  closeReopenAfterRead,
  closeReopenFailureText,
  closeReopenIsRunning,
  closeReopenLabel,
  closeReopenOfferOf,
  closeReopenPastTense,
} from '../../../src/ui/pull-request-review/close-reopen.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import type { ReviewField } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { initialReviewState, reviewAfter } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import type { PullRequestReviewState, ReviewFacts, ReviewStep } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'

const target = makePullRequestTarget(7)
const comment: ReviewField = { _tag: 'Comment' }
const facts: ReviewFacts = {
  headSha: 'aaaa',
  shownHeadSha: 'aaaa',
  newestHeadSha: null,
  detailHeadSha: 'aaaa',
  detailReading: false,
  pullRequestOpen: true,
  dialogOpen: false,
  loadingNewCommits: false,
  viewerApproved: false,
  diffOnScreen: false,
  verdicts: ['comment', 'approve', 'request-changes'],
  diff: { _tag: 'Read', files: [makePullRequestFile()] },
  filesTruncated: false,
  filesAtLimit: false,
  newCommits: 'none',
}

const after = (review: PullRequestReviewState, ...messages: ReadonlyArray<ReviewMessage>) => {
  let step: ReviewStep = { review, asks: [] }
  for (const message of messages) {
    step = reviewAfter(step.review, message, facts)
  }
  return step
}

const writeComment = (body: string) => ({ _tag: 'Comment', body }) as const

describe('close/reopen offer and words', () => {
  it('offers close on an open draft, reopen on closed, and nothing on merged', () => {
    const all = ['merge', 'ready', 'close', 'reopen'] as const
    expect(closeReopenOfferOf('open', all)).toBe('close')
    expect(closeReopenOfferOf('closed', all)).toBe('reopen')
    expect(closeReopenOfferOf('merged', all)).toBeNull()
    expect(closeReopenOfferOf('open', ['merge', 'ready'])).toBeNull()
    expect(closeReopenOfferOf('closed', ['close'])).toBeNull()
  })

  it('labels the box-empty and with-comment buttons without a dangerous tone and writes the failure sentence', () => {
    expect(closeReopenLabel('close', false)).toBe('Close pull request')
    expect(closeReopenLabel('close', true)).toBe('Close with comment')
    expect(closeReopenLabel('reopen', false)).toBe('Reopen pull request')
    expect(closeReopenLabel('reopen', true)).toBe('Reopen with comment')
    expect(closeReopenPastTense('close')).toBe('closed')
    expect(closeReopenPastTense('reopen')).toBe('reopened')
    expect(closeReopenFailureText('close', true, 'The branch was deleted.')).toBe(
      'Your comment was posted, but the pull request could not be closed: The branch was deleted.',
    )
    expect(closeReopenFailureText('reopen', false, 'GitHub refused')).toBe('The pull request could not be reopened: GitHub refused.')
  })
})

describe('reviewAfter: close or reopen with a comment', () => {
  it('sends the comment first, then closes or reopens only after it is accepted, emptying the box', () => {
    const typed = after(initialReviewState, ReviewMessage.TypedText({ field: comment, text: 'Ship it.' })).review
    const write = writeComment('Ship it.')
    const first = after(typed, ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }))
    expect(first.asks).toEqual([{ _tag: 'Write', write }])
    expect(first.review.closeReopen).toEqual({ _tag: 'Commenting', action: 'close', pullRequest: target })
    expect(first.review.drafts.unanswered).toEqual([write])

    const accepted = after(first.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }))
    expect(accepted.asks).toEqual([{ _tag: 'RunCloseReopenAction', action: 'close', pullRequest: target }])
    expect(accepted.review.closeReopen).toEqual({
      _tag: 'Acting',
      action: 'close',
      pullRequest: target,
      commentPosted: true,
      failure: null,
      awaitingRead: false,
    })
    expect(accepted.review.drafts).toEqual({ comments: [], texts: [], closedTexts: [], unanswered: [] })

    const settled = after(accepted.review, ReviewMessage.SettledCloseReopen({ action: 'close', failure: null }))
    expect(settled.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', awaitingRead: true })
    expect(settled.asks).toEqual([])

    const reopen = after(typed, ReviewMessage.ClickedCloseReopen({ action: 'reopen', pullRequest: target, comment: 'Ship it.' }))
    expect(reopen.asks).toEqual([{ _tag: 'Write', write }])
    const reopenAccepted = after(reopen.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }))
    expect(reopenAccepted.asks).toEqual([{ _tag: 'RunCloseReopenAction', action: 'reopen', pullRequest: target }])
  })

  it('closes or reopens without a comment at once when the box is empty', () => {
    const close = after(initialReviewState, ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }))
    expect(close.asks).toEqual([{ _tag: 'RunCloseReopenAction', action: 'close', pullRequest: target }])
    expect(close.review.closeReopen).toMatchObject({
      _tag: 'Acting',
      action: 'close',
      commentPosted: false,
      failure: null,
    })
    const reopen = after(initialReviewState, ReviewMessage.ClickedCloseReopen({ action: 'reopen', pullRequest: target, comment: null }))
    expect(reopen.asks).toEqual([{ _tag: 'RunCloseReopenAction', action: 'reopen', pullRequest: target }])
    expect(PullRequestAction.cases.close.make({})).toEqual({ _tag: 'close' })
    expect(PullRequestAction.cases.reopen.make({})).toEqual({ _tag: 'reopen' })
  })

  it('closes nothing and keeps the text when the comment is refused, fails or is unconfirmed; pressing again sends nothing twice', () => {
    const typed = after(initialReviewState, ReviewMessage.TypedText({ field: comment, text: 'Ship it.' })).review
    const write = writeComment('Ship it.')
    const started = after(typed, ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' })).review

    const refused = after(
      started,
      ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Blocked', message: 'The conversation is locked.' } }),
    )
    expect(refused.asks).toEqual([])
    expect(refused.review.closeReopen).toBeNull()
    expect(refused.review.drafts.texts).toEqual([{ field: comment, text: 'Ship it.' }])
    expect(refused.review.tasks.find(task => task.key === 'comment')?.failure).toEqual({ _tag: 'Refused', message: 'The conversation is locked.' })

    const failed = after(started, ReviewMessage.FailedWriteReview({ pullRequest: target, write, message: 'The connection closed' }))
    expect(failed.asks).toEqual([])
    expect(failed.review.closeReopen).toBeNull()
    expect(failed.review.drafts.texts).toEqual([{ field: comment, text: 'Ship it.' }])

    const unconfirmed = after(
      started,
      ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
    )
    expect(unconfirmed.asks).toEqual([])
    expect(unconfirmed.review.closeReopen).toBeNull()
    expect(unconfirmed.review.drafts.texts).toEqual([{ field: comment, text: 'Ship it.' }])
    expect(unconfirmed.review.drafts.unanswered).toEqual([write])
    const again = after(unconfirmed.review, ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }))
    expect(again.asks).toEqual([])
    expect(again.review.drafts.unanswered).toEqual([write])
  })

  it('keeps the comment box emptied and reports the reason when the comment was posted but closing failed, then retries only closing', () => {
    const write = writeComment('Ship it.')
    const started = after(
      initialReviewState,
      ReviewMessage.TypedText({ field: comment, text: 'Ship it.' }),
      ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }),
    ).review
    const acting = after(started, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } })).review
    const failed = after(acting, ReviewMessage.SettledCloseReopen({ action: 'close', failure: 'The pull request is locked.' })).review
    expect(failed.closeReopen).toEqual({
      _tag: 'Failed',
      action: 'close',
      pullRequest: target,
      commentPosted: true,
      message: 'The pull request is locked.',
    })
    expect(failed.drafts).toEqual({ comments: [], texts: [], closedTexts: [], unanswered: [] })
    expect(closeReopenFailureText('close', true, 'The pull request is locked.')).toBe(
      'Your comment was posted, but the pull request could not be closed: The pull request is locked.',
    )

    const retried = after(failed, ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }))
    expect(retried.asks).toEqual([{ _tag: 'RunCloseReopenAction', action: 'close', pullRequest: target }])
    expect(retried.review.closeReopen).toMatchObject({ _tag: 'Acting', commentPosted: true, action: 'close' })
    const pressedAgain = after(retried.review, ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }))
    expect(pressedAgain.asks).toEqual([])
    const done = after(retried.review, ReviewMessage.SettledCloseReopen({ action: 'close', failure: null })).review
    expect(done.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', awaitingRead: true })
  })

  it('keeps text typed while the writes run, does not send it, and ignores commands while acting', () => {
    const write = writeComment('Ship it.')
    const started = after(
      initialReviewState,
      ReviewMessage.TypedText({ field: comment, text: 'Ship it.' }),
      ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }),
    ).review
    const typedMore = after(started, ReviewMessage.TypedText({ field: comment, text: 'Ship it, and thanks.' })).review
    const accepted = after(typedMore, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }))
    expect(accepted.asks).toEqual([{ _tag: 'RunCloseReopenAction', action: 'close', pullRequest: target }])
    expect(accepted.review.drafts.texts).toEqual([{ field: comment, text: 'Ship it, and thanks.' }])
    expect(accepted.review.drafts.unanswered).toEqual([])
    const entered = after(accepted.review, ReviewMessage.SubmittedField({ field: comment }))
    expect(entered.asks).toEqual([])
    const settled = after(accepted.review, ReviewMessage.SettledCloseReopen({ action: 'close', failure: null })).review
    expect(settled.drafts.texts).toEqual([{ field: comment, text: 'Ship it, and thanks.' }])
  })

  it('ignores a stale result for another action and abandons the pending action', () => {
    const started = after(initialReviewState, ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null })).review
    const stale = after(started, ReviewMessage.SettledCloseReopen({ action: 'reopen', failure: 'nope' })).review
    expect(stale.closeReopen).toEqual(started.closeReopen)
    expect(after(started, ReviewMessage.AbandonedCloseReopen()).review.closeReopen).toBeNull()
  })
})

describe('close/reopen answers and busy reads', () => {
  const otherTarget = makePullRequestTarget(8)
  const write = writeComment('Ship it.')

  it('ignores comment answers for another pull request in the close state, keeping the waiting comment unanswered', () => {
    const started = after(
      initialReviewState,
      ReviewMessage.TypedText({ field: comment, text: 'Ship it.' }),
      ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }),
    ).review
    expect(started.closeReopen).toEqual({ _tag: 'Commenting', action: 'close', pullRequest: target })

    const lateDone = after(started, ReviewMessage.SucceededWriteReview({ pullRequest: otherTarget, write, output: { _tag: 'Done' } }))
    expect(lateDone.review.closeReopen).toEqual(started.closeReopen)
    expect(lateDone.asks).toEqual([{ _tag: 'ReadAgain' }])
    expect(lateDone.review.drafts.unanswered).toEqual([])

    const lateFailed = after(started, ReviewMessage.FailedWriteReview({ pullRequest: otherTarget, write, message: 'Late failure' }))
    expect(lateFailed.review.closeReopen).toEqual(started.closeReopen)
    expect(lateFailed.review.tasks.find(task => task.key === 'comment')?.failure).toEqual({ _tag: 'Failed', message: 'Late failure' })

    const ownDone = after(started, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }))
    expect(ownDone.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', awaitingRead: false })
    expect(ownDone.asks).toEqual([{ _tag: 'RunCloseReopenAction', action: 'close', pullRequest: target }])
  })

  it('keeps the comment empty and does not close twice after Done until a detail read answers', () => {
    const started = after(
      initialReviewState,
      ReviewMessage.TypedText({ field: comment, text: 'Ship it.' }),
      ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }),
    ).review
    const accepted = after(started, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }))
    const acting = after(accepted.review, ReviewMessage.SettledCloseReopen({ action: 'close', failure: null })).review
    expect(acting.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', commentPosted: true, awaitingRead: true })
    expect(closeReopenIsRunning(acting.closeReopen)).toBe(true)

    const second = after(
      acting,
      ReviewMessage.TypedText({ field: comment, text: 'Again.' }),
      ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Again.' }),
    )
    expect(second.asks).toEqual([])
    expect(second.review.closeReopen).toBe(acting.closeReopen)

    expect(closeReopenAfterRead(acting.closeReopen, 'close')).toBeNull()
    expect(closeReopenAfterRead(acting.closeReopen, undefined)).toBeNull()
  })

  it('keeps a failed close only while the fresh page still offers the same action', () => {
    const failed = {
      _tag: 'Failed' as const,
      action: 'close' as const,
      pullRequest: target,
      commentPosted: true,
      message: 'The pull request is locked.',
    }
    expect(closeReopenAfterRead(failed, 'close')).toBe(failed)
    expect(closeReopenAfterRead(failed, 'reopen')).toBeNull()
    expect(closeReopenAfterRead(failed, null)).toBeNull()
    expect(closeReopenAfterRead(failed, undefined)).toBe(failed)
  })

  it('blocks the no-comment close while a comment may have been sent, and still allows the retry after a posted comment', () => {
    const write = writeComment('Ship it.')
    const unanswered: PullRequestReviewState = {
      ...initialReviewState,
      drafts: { ...noReviewDrafts, unanswered: [write] },
    }
    const empty = after(unanswered, ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }))
    expect(empty.asks).toEqual([])
    expect(empty.review.closeReopen).toBeNull()

    const withBox: PullRequestReviewState = {
      ...unanswered,
      drafts: { ...noReviewDrafts, texts: [{ field: comment, text: 'Ship it.' }], unanswered: [write] },
    }
    expect(after(withBox, ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' })).asks).toEqual([])
    expect(after(withBox, ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null })).asks).toEqual([])

    const retryAfterPosted: PullRequestReviewState = {
      ...initialReviewState,
      closeReopen: { _tag: 'Failed', action: 'close', pullRequest: target, commentPosted: true, message: 'The pull request is locked.' },
    }
    const retry = after(retryAfterPosted, ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }))
    expect(retry.asks).toEqual([{ _tag: 'RunCloseReopenAction', action: 'close', pullRequest: target }])
  })
})

describe('a close that could not start because another action was running', () => {
  it('settles as a posted-comment failure and retries only closing', () => {
    const write = writeComment('Ship it.')
    const accepted = after(
      initialReviewState,
      ReviewMessage.TypedText({ field: comment, text: 'Ship it.' }),
      ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }),
      ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }),
    ).review
    const failed = after(
      {
        ...accepted,
        closeReopen: { _tag: 'Acting', action: 'close', pullRequest: target, commentPosted: true, failure: null, awaitingRead: false },
      },
      ReviewMessage.SettledCloseReopen({ action: 'close', failure: 'another action was running.' }),
    ).review
    expect(failed.closeReopen).toEqual({
      _tag: 'Failed',
      action: 'close',
      pullRequest: target,
      commentPosted: true,
      message: 'another action was running.',
    })
    expect(closeReopenFailureText('close', true, 'another action was running.')).toBe(
      'Your comment was posted, but the pull request could not be closed: another action was running.',
    )
    const retry = after(failed, ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }))
    expect(retry.asks).toEqual([{ _tag: 'RunCloseReopenAction', action: 'close', pullRequest: target }])
    expect(retry.review.drafts.texts).toEqual([])
    expect(retry.review.drafts.unanswered).toEqual([])
  })
})
