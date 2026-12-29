import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { quotedLinesAt } from '../../../src/domain/diff-placement.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import { makePullRequestFile } from '../../support/pull-request-fixtures.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import type { KeptComment, ReviewDrafts, ReviewField } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { initialReviewState, reviewAfter, reviewBeingSent, reviewSendNotConfirmed } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import { isUnfinishedEditOf } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { discardQuestionText } from '../../../src/ui/pull-request-review/submit-review-dialog.ts'
import type { PullRequestReviewState, ReviewFacts, ReviewStep } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'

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

const anchor = (line: number) => ({ path: 'src/queue.ts', start: null, end: { side: 'new' as const, line } })
const quote = quotedLinesAt(parseUnifiedPatch(makePullRequestFile().patch ?? ''), anchor(2)) ?? {
  before: 'const open = false',
  lines: ['const open = true'],
  after: null,
}
const kept = (line: number, body: string): KeptComment => ({ anchor: anchor(line), quote, body })
const lineField = (comment: KeptComment): ReviewField => ({ _tag: 'Line', anchor: comment.anchor, quote: comment.quote })
const summary: ReviewField = { _tag: 'Summary' }
const reply: ReviewField = { _tag: 'Reply', threadId: 'thread-1' }

const after = (review: PullRequestReviewState, ...messages: ReadonlyArray<ReviewMessage>) => {
  let step: ReviewStep = { review, asks: [] }
  for (const message of messages) {
    step = reviewAfter(step.review, message, facts)
  }
  return step
}

const withComments = (comments: ReadonlyArray<KeptComment>, drafts: Partial<ReviewDrafts> = {}): PullRequestReviewState => ({
  ...initialReviewState,
  dialog: 'submit',
  verdict: 'comment',
  drafts: { comments: [...comments], texts: [], closedTexts: [], unanswered: [], ...drafts },
})

describe('discard all kept comments', () => {
  const first = kept(1, 'First?')
  const second = kept(2, 'Second?')
  const third = kept(3, 'Third?')
  const fourth = kept(4, 'Fourth?')

  it('asks only from two comments, remembers what was counted, and cancels without changes', () => {
    const one = withComments([first])
    expect(after(one, ReviewMessage.ClickedDiscardKeptComments()).review).toBe(one)

    const two = withComments([first, second])
    const asked = after(two, ReviewMessage.ClickedDiscardKeptComments()).review
    expect(asked.discardQuestion).toEqual({ asked: [first, second], open: true })
    expect(after(asked, ReviewMessage.ClickedDiscardKeptComments()).review).toBe(asked)
    const cancelled = after(asked, ReviewMessage.CancelledDiscardKeptComments()).review
    expect(cancelled.discardQuestion).toEqual({ asked: [first, second], open: false })
    expect(cancelled.drafts).toEqual(two.drafts)
    expect(after(cancelled, ReviewMessage.DiscardQuestionSettled()).review.discardQuestion).toBeNull()
  })

  it('removes exactly the comments counted, keeping the verdict, summary, unfinished texts and unanswered writes', () => {
    const unanswered = { _tag: 'Comment', body: 'Other window' } as const
    const review = {
      ...withComments([first, second, third, fourth], {
        texts: [
          { field: summary, text: 'Ship it.' },
          { field: lineField(first), text: first.body },
          { field: lineField(second), text: 'A different text' },
          { field: { _tag: 'Line' as const, anchor: anchor(9), quote }, text: 'New unfinished line' },
          { field: reply, text: 'A reply being written' },
        ],
        closedTexts: [],
        unanswered: [unanswered],
      }),
      verdict: 'approve' as const,
      dialog: 'submit' as const,
      fieldToFocusOnClose: 'summary',
    }
    const asked = after(review, ReviewMessage.ClickedDiscardKeptComments()).review
    const done = after(asked, ReviewMessage.ConfirmedDiscardKeptComments()).review
    expect(done.drafts).toEqual({
      comments: [],
      texts: [
        { field: summary, text: 'Ship it.' },
        { field: lineField(second), text: 'A different text' },
        { field: { _tag: 'Line', anchor: anchor(9), quote }, text: 'New unfinished line' },
        { field: reply, text: 'A reply being written' },
      ],
      closedTexts: [],
      unanswered: [unanswered],
    })
    expect(done).toMatchObject({ verdict: 'approve', dialog: 'submit' })
    expect(done.discardQuestion?.open).toBe(false)
    expect(after(done, ReviewMessage.DiscardQuestionSettled()).review.discardQuestion).toBeNull()
  })

  it('keeps a comment another window adds or changes while the question is open', () => {
    const added = kept(5, 'Added meanwhile')
    const changed = { ...second, body: 'Changed meanwhile' }
    const review = withComments([first, second])
    const asked = after(review, ReviewMessage.ClickedDiscardKeptComments()).review

    const withNew = {
      ...asked,
      drafts: { ...asked.drafts, comments: [first, second, added] },
    }
    const changeAdd = { before: review.drafts, after: withNew.drafts }
    const heard = after(asked, ReviewMessage.ChangedKeptDrafts({ change: changeAdd })).review
    expect(heard.drafts.comments).toEqual([first, second, added])
    expect(heard.discardQuestion).toEqual({ asked: [first, second], open: true })
    const removedOnlyAsked = after(heard, ReviewMessage.ConfirmedDiscardKeptComments()).review
    expect(removedOnlyAsked.drafts.comments).toEqual([added])

    const withChanged = {
      ...asked,
      drafts: { ...asked.drafts, comments: [first, changed] },
    }
    const changeEdit = { before: review.drafts, after: withChanged.drafts }
    const headed = after(asked, ReviewMessage.ChangedKeptDrafts({ change: changeEdit })).review
    const keptChanged = after(headed, ReviewMessage.ConfirmedDiscardKeptComments()).review
    expect(keptChanged.drafts.comments).toEqual([changed])
  })

  it('closes the question when another window leaves nothing counted', () => {
    const review = withComments([first, second])
    const asked = after(review, ReviewMessage.ClickedDiscardKeptComments()).review
    const change = { before: review.drafts, after: { ...review.drafts, comments: [] } }
    const heard = after(asked, ReviewMessage.ChangedKeptDrafts({ change })).review
    expect(heard.drafts.comments).toEqual([])
    expect(heard.discardQuestion?.open).toBe(false)
    expect(after(heard, ReviewMessage.DiscardQuestionSettled()).review.discardQuestion).toBeNull()
  })

  it('does not open or confirm while the review is being sent or an earlier send is unanswered', () => {
    const review = withComments([first, second])
    const sending = { ...review, tasks: [{ key: 'summary', failure: null }] }
    expect(reviewBeingSent(sending)).toBe(true)
    expect(reviewSendNotConfirmed(sending)).toBe(false)
    expect(reviewBeingSent(review)).toBe(false)
    expect(after(sending, ReviewMessage.ClickedDiscardKeptComments()).review.discardQuestion).toBeNull()

    const asked = after(review, ReviewMessage.ClickedDiscardKeptComments()).review
    const blockedConfirm = after({ ...asked, tasks: [{ key: 'summary', failure: null }] }, ReviewMessage.ConfirmedDiscardKeptComments()).review
    expect(blockedConfirm.discardQuestion).toEqual({ asked: [first, second], open: true })
    expect(blockedConfirm.drafts.comments).toEqual([first, second])

    const unanswered = {
      ...review,
      tasks: [{ key: 'summary', failure: { _tag: 'Failed' as const, message: 'GitHub timed out' } }],
      drafts: {
        ...review.drafts,
        unanswered: [{ _tag: 'SubmitReview' as const, verdict: 'comment' as const, body: '', comments: [], expectedHeadSha: 'aaaa' }],
      },
    }
    expect(reviewSendNotConfirmed(unanswered)).toBe(true)
    expect(reviewBeingSent(unanswered)).toBe(false)
    expect(after(unanswered, ReviewMessage.ClickedDiscardKeptComments()).review.discardQuestion).toBeNull()
    expect(after(unanswered, ReviewMessage.ConfirmedDiscardKeptComments()).review.discardQuestion).toBeNull()
    const openUnanswered = { ...asked, drafts: unanswered.drafts }
    const guarded = after(openUnanswered, ReviewMessage.ConfirmedDiscardKeptComments()).review
    expect(guarded.drafts.comments).toEqual([first, second])
    expect(guarded.discardQuestion).toEqual({ asked: [first, second], open: true })
  })

  it('keeps the question when another window only adds text, and closes the dialog clearing it', () => {
    const review = withComments([first, second])
    const asked = after(review, ReviewMessage.ClickedDiscardKeptComments()).review
    const change = {
      before: review.drafts,
      after: { ...review.drafts, texts: [{ field: summary, text: 'Another summary' }] },
    }
    const heard = after(asked, ReviewMessage.ChangedKeptDrafts({ change })).review
    expect(heard.discardQuestion).toEqual({ asked: [first, second], open: true })
    expect(after(heard, ReviewMessage.ClosedDialog()).review.discardQuestion).toBeNull()
  })
})

describe('discard question text and unfinished edits', () => {
  it('names only what is there, with the right verb', () => {
    const base = 'They have not been sent and cannot be brought back.'
    expect([
      [false, 0, base],
      [true, 0, `${base} Your review summary stays.`],
      [false, 1, `${base} Your unfinished comment stays.`],
      [false, 2, `${base} Your unfinished comments stay.`],
      [true, 1, `${base} Your review summary and unfinished comment stay.`],
      [true, 2, `${base} Your review summary and unfinished comments stay.`],
    ]).toEqual([
      [false, 0, discardQuestionText(false, 0)],
      [true, 0, discardQuestionText(true, 0)],
      [false, 1, discardQuestionText(false, 1)],
      [false, 2, discardQuestionText(false, 2)],
      [true, 1, discardQuestionText(true, 1)],
      [true, 2, discardQuestionText(true, 2)],
    ])
  })

  it('names an unfinished edit as non-empty text different from the kept comment', () => {
    expect(isUnfinishedEditOf(kept(1, 'Asked'), '')).toBe(false)
    expect(isUnfinishedEditOf(kept(1, 'Asked'), '   ')).toBe(false)
    expect(isUnfinishedEditOf(kept(1, 'Asked'), 'Asked')).toBe(false)
    expect(isUnfinishedEditOf(kept(1, 'Asked'), 'Changed')).toBe(true)
  })
})
