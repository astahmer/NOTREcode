import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { PullRequestActivity } from '../../../src/domain/pull-request-activity.ts'
import type { ReviewSubmission } from '../../../src/domain/pull-request-review.ts'
import { makePullRequestActivity, makePullRequestFile, makePullRequestTarget, makeSubmittedReview } from '../../support/pull-request-fixtures.ts'
import { useBrowserPage } from '../../support/ui/browser-page.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { noReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { keepReviewDrafts, readReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-storage.ts'
import {
  initialReviewState,
  loadedHeadShaOf,
  newCommitsOfReview,
  refusalNamesLoadedCommit,
  reviewAfter,
  taskOf,
  unansweredWriteOf,
} from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import type { PullRequestReviewState, ReviewFacts } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import type { ReviewDrafts } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import {
  finishReviewRequired,
  quickApprovalClickOf,
  quickApprovalStandingOf,
  quickApprovalWriteAccepted,
  settleQuickApproval,
  viewerApprovalOf,
} from '../../../src/ui/pull-request-review/quick-approval.ts'

const target = makePullRequestTarget(7)
const head = 'a'.repeat(40)
const pushed = 'b'.repeat(40)
const older = 'c'.repeat(40)
const write: ReviewSubmission = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: head }
const anchor = { path: 'src/queue.ts', start: null, end: { side: 'new' as const, line: 2 } }
const quote = { before: null, lines: ['const open = true'], after: null }
const kept = { anchor, quote, body: 'Why open?' }

const facts = (overrides: Partial<ReviewFacts> = {}): ReviewFacts => ({
  headSha: head,
  shownHeadSha: head,
  newestHeadSha: head,
  detailHeadSha: head,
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
  ...overrides,
})

const after = (review: PullRequestReviewState, message: ReviewMessage, reviewFacts: ReviewFacts = facts()) => reviewAfter(review, message, reviewFacts)

const armed = (): PullRequestReviewState => ({
  ...initialReviewState,
  approvalArmedOn: head,
  approvalConfirmable: true,
})

const sent = (): PullRequestReviewState => {
  const step = after(armed(), ReviewMessage.ClickedQuickApproval())
  return { ...step.review }
}

const writeOf = (step: ReturnType<typeof after>): ReviewSubmission => {
  const write = step.asks.find(ask => ask._tag === 'Write')
  if (write === undefined || write.write._tag !== 'SubmitReview') {
    throw new Error('no review was sent')
  }
  return write.write
}

const approvedFacts = (overrides: Partial<ReviewFacts> = {}): ReviewFacts => facts({ viewerApproved: true, ...overrides })

const question = (writeOverrides: Partial<ReviewSubmission> = {}, reviewOverrides: Partial<PullRequestReviewState> = {}): PullRequestReviewState => {
  const unanswered: ReviewSubmission = { ...write, ...writeOverrides }
  const drafts: ReviewDrafts = {
    comments: [kept],
    texts: [
      { field: { _tag: 'Comment' }, text: 'Keep this note.' },
      { field: { _tag: 'Summary' }, text: 'Keep this summary.' },
    ],
    closedTexts: [],
    unanswered: [unanswered],
  }
  return {
    ...initialReviewState,
    drafts,
    kept: drafts,
    tasks: [
      { key: 'summary', failure: { _tag: 'Failed', message: 'GitHub timed out' } },
      { key: 'comment', failure: { _tag: 'Failed', message: 'Keep this failure.' } },
    ],
    approvalSentOn: head,
    ...reviewOverrides,
  }
}

const asked = (writeOverrides: Partial<ReviewSubmission> = {}, overrides: Partial<PullRequestReviewState> = {}): PullRequestReviewState => {
  const unanswered: ReviewSubmission = { ...write, ...writeOverrides }
  const drafts: ReviewDrafts = {
    ...noReviewDrafts,
    texts: [{ field: { _tag: 'Summary' }, text: unanswered.body }],
    closedTexts: [],
    unanswered: [unanswered],
  }
  return {
    ...initialReviewState,
    drafts,
    kept: drafts,
    tasks: [{ key: 'summary', failure: { _tag: 'Failed', message: 'GitHub did not confirm your review.' } }],
    ...overrides,
  }
}

const activity = (reviews: PullRequestActivity['reviews'], truncated = false, reviewsTruncated = false) =>
  makePullRequestActivity({ reviews, truncated, reviewsTruncated })

describe('quick approval rules', () => {
  it('shows You approved only for the viewer’s last verdict, on the newest commit, and from a review they have', () => {
    const mine = (id: string, overrides: Parameters<typeof makeSubmittedReview>[0] = {}) =>
      makeSubmittedReview({ id, viewerDidAuthor: true, commitSha: head, ...overrides })

    expect(viewerApprovalOf(activity([mine('one')]), head)?.id).toBe('one')
    expect(viewerApprovalOf(activity([mine('one', { commitSha: older })]), head)).toBeNull()
    expect(viewerApprovalOf(activity([mine('one', { commitSha: head })]), pushed)).toBeNull()
    expect(viewerApprovalOf(activity([mine('one'), mine('two', { state: 'changes-requested' })]), head)).toBeNull()
    expect(viewerApprovalOf(activity([mine('one'), mine('two', { state: 'dismissed', createdAt: '2026-12-13T12:00:00Z' })]), head)).toBeNull()
    expect(viewerApprovalOf(activity([mine('one'), mine('two', { state: 'commented', createdAt: '2026-12-13T12:00:00Z' })]), head)?.id).toBe('one')
    expect(viewerApprovalOf(activity([makeSubmittedReview({ id: 'theirs', viewerDidAuthor: false, commitSha: head })]), head)).toBeNull()
    expect(viewerApprovalOf(activity([mine('one')], true), head)?.id).toBe('one')
    expect(viewerApprovalOf(activity([mine('one')], true, true), head)).toBeNull()
  })

  it('offers Finish review for a kept comment, a summary, a line comment, or another shown commit', () => {
    expect(finishReviewRequired(initialReviewState, facts())).toBe(false)
    expect(finishReviewRequired({ ...initialReviewState, drafts: { ...noReviewDrafts, comments: [kept] } }, facts())).toBe(true)
    expect(
      finishReviewRequired({ ...initialReviewState, drafts: { ...noReviewDrafts, texts: [{ field: { _tag: 'Summary' }, text: 'Ship it.' }] } }, facts()),
    ).toBe(true)
    expect(finishReviewRequired({ ...initialReviewState, drafts: { ...noReviewDrafts, texts: [{ field: { _tag: 'Summary' }, text: '   ' }] } }, facts())).toBe(
      false,
    )
    expect(
      finishReviewRequired(
        { ...initialReviewState, drafts: { ...noReviewDrafts, texts: [{ field: { _tag: 'Line', anchor, quote }, text: 'Why?' }] } },
        facts(),
      ),
    ).toBe(true)
    expect(
      finishReviewRequired(
        { ...initialReviewState, drafts: { ...noReviewDrafts, closedTexts: [{ field: { _tag: 'Line', anchor, quote }, text: 'Why?', started: '' }] } },
        facts(),
      ),
    ).toBe(false)
    expect(finishReviewRequired({ ...initialReviewState, shownShas: [older] }, facts())).toBe(true)
    expect(finishReviewRequired({ ...initialReviewState, shownShas: [head] }, facts())).toBe(false)
  })

  it('offers no quick approval on a closed pull request or without the right to approve', () => {
    expect(quickApprovalStandingOf(initialReviewState, facts({ pullRequestOpen: false }))._tag).toBe('Unavailable')
    expect(quickApprovalStandingOf(initialReviewState, facts({ verdicts: ['comment'] }))._tag).toBe('Unavailable')
    expect(quickApprovalStandingOf(initialReviewState, facts({ dialogOpen: true }))._tag).toBe('Unavailable')
    expect(quickApprovalStandingOf(initialReviewState, facts({ viewerApproved: true }))._tag).toBe('Approved')
  })

  it('uses only facts.dialogOpen for an open dialog', () => {
    expect(quickApprovalStandingOf({ ...initialReviewState, dialog: 'submit' }, facts({ dialogOpen: true }))._tag).toBe('Unavailable')
    expect(quickApprovalStandingOf({ ...initialReviewState, dialog: 'submit' }, facts())).toEqual({ _tag: 'Ready', commit: head })
  })

  it('blocks quick approval with ReviewBusy when an unanswered non-comment review would otherwise show You approved', () => {
    const approved = facts({ viewerApproved: true })
    const withText = asked({ body: 'Ship it.' })
    expect(quickApprovalStandingOf(withText, approved)).toEqual({ _tag: 'Blocked', block: { _tag: 'ReviewBusy' } })
    expect(quickApprovalStandingOf({ ...withText, acceptedReview: { verdict: 'approve', commitSha: head } }, facts())).toEqual({
      _tag: 'Blocked',
      block: { _tag: 'ReviewBusy' },
    })
    expect(quickApprovalStandingOf(asked({ verdict: 'request-changes', body: 'Fix it.' }), approved)).toEqual({
      _tag: 'Blocked',
      block: { _tag: 'ReviewBusy' },
    })
    expect(quickApprovalStandingOf({ ...withText, tasks: [{ key: 'summary', failure: null }] }, approved)).toEqual({ _tag: 'Approved' })
    const commented = asked({ verdict: 'comment', body: 'A note.' })
    expect(quickApprovalStandingOf(commented, approved)).toEqual({ _tag: 'Approved' })
    expect(quickApprovalStandingOf({ ...commented, acceptedReview: { verdict: 'approve', commitSha: head } }, facts())).toEqual({
      _tag: 'Approved',
    })

    const there = after(withText, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true }), approved)
    expect(quickApprovalStandingOf(there.review, approved)).toEqual({ _tag: 'Approved' })
    expect(there.review.drafts.unanswered).toEqual([])

    const notThere = after(withText, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: false }), approved)
    expect(quickApprovalStandingOf(notThere.review, approved)).toEqual({ _tag: 'Approved' })
    expect(notThere.review.drafts.texts).toContainEqual({ field: { _tag: 'Summary' }, text: 'Ship it.' })
    expect(quickApprovalStandingOf(notThere.review, facts())).toEqual({ _tag: 'FinishReview' })
  })

  it('names each block of quick approval and ignores a diff that is loading, unreadable or never opened', () => {
    expect(quickApprovalStandingOf(initialReviewState, facts())).toEqual({ _tag: 'Ready', commit: head })
    expect(quickApprovalStandingOf(initialReviewState, facts({ diff: { _tag: 'Reading' }, headSha: older }))).toEqual({ _tag: 'Ready', commit: head })
    expect(quickApprovalStandingOf(initialReviewState, facts({ diff: { _tag: 'Unreadable' }, headSha: null }))).toEqual({ _tag: 'Ready', commit: head })

    expect(quickApprovalStandingOf(initialReviewState, facts({ detailHeadSha: '' }))).toEqual({ _tag: 'Blocked', block: { _tag: 'CommitUnknown' } })
    expect(quickApprovalStandingOf(initialReviewState, facts({ headSha: older }))).toEqual({
      _tag: 'Blocked',
      block: { _tag: 'DiffOnOtherCommit', diffHeadSha: older, pageHeadSha: head },
    })
    expect(quickApprovalStandingOf(initialReviewState, facts({ newestHeadSha: pushed }))).toEqual({
      _tag: 'Blocked',
      block: { _tag: 'NewCommits', loading: false },
    })
    expect(quickApprovalStandingOf(initialReviewState, facts({ diff: { _tag: 'Reading' }, newCommits: 'loading' }))).toEqual({
      _tag: 'Blocked',
      block: { _tag: 'NewCommits', loading: true },
    })
    expect(quickApprovalStandingOf(initialReviewState, facts({ loadingNewCommits: true }))).toEqual({
      _tag: 'Blocked',
      block: { _tag: 'NewCommits', loading: true },
    })
    expect(quickApprovalStandingOf(initialReviewState, facts({ detailReading: true }))).toEqual({
      _tag: 'Blocked',
      block: { _tag: 'ReadingAgain' },
    })
    expect(quickApprovalStandingOf({ ...initialReviewState, tasks: [{ key: 'summary', failure: null }] }, facts())).toEqual({
      _tag: 'Blocked',
      block: { _tag: 'ReviewBusy' },
    })
    expect(quickApprovalStandingOf({ ...initialReviewState, drafts: { ...noReviewDrafts, unanswered: [write] } }, facts())).toEqual({
      _tag: 'Blocked',
      block: { _tag: 'ReviewBusy' },
    })
    expect(quickApprovalStandingOf({ ...initialReviewState, verdict: 'request-changes', verdictToPick: true }, facts())).toEqual({
      _tag: 'Ready',
      commit: head,
    })
  })

  it('sends an approval on the second press, with no body or comments, to the detail commit', () => {
    const first = after(initialReviewState, ReviewMessage.ClickedQuickApproval())
    expect(first.asks).toEqual([])
    expect(first.review.approvalArmedOn).toBe(head)
    expect(first.review.approvalConfirmable).toBe(false)
    expect(after(first.review, ReviewMessage.ClickedQuickApproval()).asks).toEqual([])
    const ready = after(first.review, ReviewMessage.QuickApprovalCanConfirm({ commit: head }))
    expect(ready.review.approvalConfirmable).toBe(true)
    const second = after(ready.review, ReviewMessage.ClickedQuickApproval())
    expect(writeOf(second)).toEqual(write)
    expect(second.review.approvalArmedOn).toBeNull()
    expect(second.review.approvalSentOn).toBe(head)
    expect(second.review.drafts.unanswered).toEqual([write])
    expect(after(second.review, ReviewMessage.ClickedQuickApproval()).asks).toEqual([])
    expect(quickApprovalClickOf(second.review, facts())).toEqual({ _tag: 'Ignore' })

    const oldDiffFacts = facts({ diff: { _tag: 'Unreadable' }, headSha: older, shownHeadSha: older, diffOnScreen: true })
    const oldDiffArmed = after(initialReviewState, ReviewMessage.ClickedQuickApproval(), oldDiffFacts)
    const oldDiffReady = after(oldDiffArmed.review, ReviewMessage.QuickApprovalCanConfirm({ commit: head }), oldDiffFacts)
    expect(writeOf(after(oldDiffReady.review, ReviewMessage.ClickedQuickApproval(), oldDiffFacts)).expectedHeadSha).toBe(head)
  })

  it('sends nothing when a press arrives blocked, unarmed on an armed commit, or after the commit changed', () => {
    expect(after(initialReviewState, ReviewMessage.ClickedQuickApproval(), facts({ newestHeadSha: pushed })).asks).toEqual([])
    expect(after(initialReviewState, ReviewMessage.ClickedQuickApproval(), facts({ newestHeadSha: pushed })).review.approvalArmedOn).toBeNull()

    const ready = { ...armed(), approvalConfirmable: true }
    expect(after(ready, ReviewMessage.ClickedQuickApproval(), facts({ newestHeadSha: pushed })).asks).toEqual([])
    expect(after(ready, ReviewMessage.ClickedQuickApproval(), facts({ newestHeadSha: pushed })).review.approvalArmedOn).toBeNull()

    const movedFacts = facts({ detailHeadSha: pushed, shownHeadSha: pushed, newestHeadSha: pushed, headSha: pushed, diff: { _tag: 'Unreadable' } })
    const changed = after(ready, ReviewMessage.ClickedQuickApproval(), movedFacts)
    expect(changed.asks).toEqual([])
    expect(changed.review.approvalArmedOn).toBeNull()

    const changedAndBack = settleQuickApproval(ready, movedFacts)
    expect(changedAndBack.approvalArmedOn).toBeNull()
    expect(after(changedAndBack, ReviewMessage.ClickedQuickApproval()).asks).toEqual([])
  })

  it('cancels the confirmation on cancellation, timer expiry, another panel settling a review, a new target, and opening a dialog', () => {
    const ready = { ...armed(), approvalConfirmable: true }
    expect(after(ready, ReviewMessage.CancelledQuickApproval()).review.approvalArmedOn).toBeNull()
    expect(after(ready, ReviewMessage.QuickApprovalExpired({ commit: head })).review.approvalArmedOn).toBeNull()
    expect(after(ready, ReviewMessage.QuickApprovalExpired({ commit: pushed })).review.approvalArmedOn).toBe(head)
    expect(after(ready, ReviewMessage.OpenedDialog({ dialog: 'submit' })).review.approvalArmedOn).toBeNull()
    expect(after(ready, ReviewMessage.OpenedDialog({ dialog: 'reviewers' })).review.approvalArmedOn).toBeNull()
    expect(settleQuickApproval(ready, facts({ dialogOpen: true })).approvalArmedOn).toBeNull()
    expect(after(ready, ReviewMessage.ClickedQuickApproval(), facts({ dialogOpen: true })).asks).toEqual([])

    const before = { ...noReviewDrafts, unanswered: [write] }
    const change = { before, after: noReviewDrafts }
    expect(after(ready, ReviewMessage.ChangedKeptDrafts({ change })).review.approvalArmedOn).toBeNull()
  })

  it('does not let a refusal naming the commit on the page lock approval forever', () => {
    const refusal = { _tag: 'HeadMoved', headSha: head } as const
    const reviews = { ...initialReviewState, tasks: [{ key: 'summary', failure: refusal }] }
    const currentFacts = facts()
    expect(refusalNamesLoadedCommit(refusal, currentFacts.headSha)).toBe(true)
    expect(newCommitsOfReview(reviews, currentFacts).newCommits).toBe('none')
    expect(quickApprovalStandingOf(reviews, currentFacts)).toEqual({ _tag: 'Ready', commit: head })
    const noDiffFacts = facts({ headSha: null, diff: { _tag: 'Reading' } })
    expect(loadedHeadShaOf(noDiffFacts)).toBe(head)
    expect(refusalNamesLoadedCommit(refusal, loadedHeadShaOf(noDiffFacts))).toBe(true)
    expect(newCommitsOfReview(reviews, noDiffFacts).newCommits).toBe('none')
    expect(quickApprovalStandingOf(reviews, noDiffFacts)).toEqual({ _tag: 'Ready', commit: head })
    expect(
      newCommitsOfReview({ ...initialReviewState, tasks: [{ key: 'summary', failure: { _tag: 'HeadMoved', headSha: pushed } }] }, facts()).newCommits,
    ).toBe('waiting')
  })

  it('removes only itself from a quick approval that is accepted, keeping every draft and verdict written after the press', () => {
    const drafts: ReviewDrafts = {
      comments: [kept],
      texts: [
        { field: { _tag: 'Summary' }, text: 'Keep this.' },
        { field: { _tag: 'Line', anchor, quote }, text: 'And this.' },
      ],
      closedTexts: [],
      unanswered: [write],
    }
    const sending: PullRequestReviewState = {
      ...initialReviewState,
      tasks: [{ key: 'summary', failure: null }],
      drafts,
      kept: drafts,
      approvalSentOn: head,
      verdict: 'request-changes',
      verdictToPick: true,
      dialog: 'submit',
      shownShas: [older],
    }
    const accepted = quickApprovalWriteAccepted(sending, write)
    expect(accepted).toMatchObject({
      verdict: 'request-changes',
      verdictToPick: true,
      dialog: 'submit',
      shownShas: [older],
      acceptedReview: { verdict: 'approve', commitSha: head },
      approvalSentOn: null,
      tasks: [],
      drafts: { ...drafts, unanswered: [] },
    })
    expect(quickApprovalWriteAccepted(initialReviewState, write)).toBeNull()
    const bare = { ...accepted!, drafts: noReviewDrafts, shownShas: [], dialog: null }
    expect(quickApprovalStandingOf(bare, facts())).toEqual({ _tag: 'Approved' })
    expect(quickApprovalStandingOf(bare, facts({ newestHeadSha: pushed }))).toEqual({
      _tag: 'Blocked',
      block: { _tag: 'NewCommits', loading: false },
    })
  })

  it('clears shownShas when a quick approval is accepted with the window closed, and leaves them when open, also via It is there', () => {
    const sending = (overrides: Partial<PullRequestReviewState> = {}): PullRequestReviewState => ({
      ...initialReviewState,
      tasks: [{ key: 'summary', failure: null }],
      drafts: { ...noReviewDrafts, unanswered: [write] },
      kept: { ...noReviewDrafts, unanswered: [write] },
      approvalSentOn: head,
      shownShas: [older],
      ...overrides,
    })
    expect(quickApprovalWriteAccepted(sending(), write)?.shownShas).toEqual([])
    expect(quickApprovalWriteAccepted(sending({ dialog: 'submit' }), write)?.shownShas).toEqual([older])
    const asked = sending({ tasks: [{ key: 'summary', failure: { _tag: 'Failed', message: 'GitHub timed out' } }] })
    expect(after(asked, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true })).review.shownShas).toEqual([])
    expect(after({ ...asked, dialog: 'submit' }, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true })).review.shownShas).toEqual([older])
  })

  it('asks for an answer before sending again, and accepts when told it is there', () => {
    const sending = sent()
    const unconfirmed = after(
      sending,
      ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
    )
    expect(unconfirmed.review.approvalSentOn).toBe(head)
    expect(unansweredWriteOf(unconfirmed.review, 'summary')).toEqual(write)
    expect(after(unconfirmed.review, ReviewMessage.ClickedQuickApproval()).asks).toEqual([])
    expect(quickApprovalClickOf(unconfirmed.review, facts())).toEqual({ _tag: 'Ignore' })

    const notThere = after(unconfirmed.review, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: false }))
    expect(notThere.asks).toEqual([])
    expect(notThere.review.approvalSentOn).toBeNull()
    expect(notThere.review.drafts.unanswered).toEqual([])
    expect(quickApprovalStandingOf(notThere.review, facts())).toEqual({ _tag: 'Ready', commit: head })

    const there = after(unconfirmed.review, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true }))
    expect(there.asks).toEqual([{ _tag: 'ReadAgain' }, { _tag: 'FocusQuickApproval' }])
    expect(there.review.acceptedReview).toEqual({ verdict: 'approve', commitSha: head })
    expect(taskOf(there.review, 'summary')).toBeNull()
  })

  it('keeps verdict and verdictToPick when a quick approval is accepted', () => {
    const sending: PullRequestReviewState = {
      ...initialReviewState,
      tasks: [{ key: 'summary', failure: null }],
      drafts: { ...noReviewDrafts, unanswered: [write] },
      kept: { ...noReviewDrafts, unanswered: [write] },
      approvalSentOn: head,
      verdict: 'request-changes',
      verdictToPick: true,
    }
    const accepted = quickApprovalWriteAccepted(sending, write)
    expect(accepted).toMatchObject({
      verdict: 'request-changes',
      verdictToPick: true,
      acceptedReview: { verdict: 'approve', commitSha: head },
      approvalSentOn: null,
    })
  })

  it('asks for the focus after an approval answered here with no window open, not after a window review or a comment', () => {
    const commentWrite: ReviewSubmission = { _tag: 'SubmitReview', verdict: 'comment', body: 'A note.', comments: [], expectedHeadSha: head }
    const restoredApproval: PullRequestReviewState = {
      ...initialReviewState,
      drafts: { ...noReviewDrafts, unanswered: [write] },
    }
    expect(after(restoredApproval, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true })).asks).toEqual([
      { _tag: 'ReadAgain' },
      { _tag: 'FocusQuickApproval' },
    ])
    expect(after({ ...restoredApproval, dialog: 'submit' }, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true })).asks).toEqual([
      { _tag: 'ReadAgain' },
    ])
    expect(
      after(
        { ...restoredApproval, drafts: { ...noReviewDrafts, unanswered: [commentWrite] } },
        ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true }),
      ).asks,
    ).toEqual([{ _tag: 'ReadAgain' }])

    const windowSentApproval: PullRequestReviewState = {
      ...initialReviewState,
      drafts: { ...noReviewDrafts, unanswered: [write] },
      tasks: [{ key: 'summary', failure: null }],
    }
    expect(after(windowSentApproval, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } })).asks).toEqual([
      { _tag: 'ReadAgain' },
    ])

    const olderApproval: PullRequestReviewState = {
      ...initialReviewState,
      acceptedReview: { verdict: 'approve', commitSha: head },
      drafts: { ...noReviewDrafts, unanswered: [commentWrite] },
      tasks: [{ key: 'summary', failure: null }],
    }
    const commentAccepted = after(olderApproval, ReviewMessage.SucceededWriteReview({ pullRequest: target, write: commentWrite, output: { _tag: 'Done' } }))
    expect(commentAccepted.asks).toEqual([{ _tag: 'ReadAgain' }])
    expect(commentAccepted.review.acceptedReview).toEqual({ verdict: 'approve', commitSha: head })

    const quickSending: PullRequestReviewState = {
      ...initialReviewState,
      drafts: { ...noReviewDrafts, unanswered: [write] },
      tasks: [{ key: 'summary', failure: null }],
      approvalSentOn: head,
    }
    expect(after(quickSending, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } })).asks).toEqual([
      { _tag: 'ReadAgain' },
      { _tag: 'FocusQuickApproval' },
    ])
  })

  it('removes only its own write when another panel settles the question', () => {
    const sending = sent()
    const unconfirmed = after(
      sending,
      ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
    )
    const change = { before: { ...noReviewDrafts, unanswered: [write] }, after: noReviewDrafts }
    const settled = after(unconfirmed.review, ReviewMessage.ChangedKeptDrafts({ change }))
    expect(settled.review.approvalSentOn).toBeNull()
    expect(settled.review.drafts.unanswered).toEqual([])
    expect(settled.review.approvalSettledElsewhere).toBe(true)
    expect(settled.asks).toEqual([{ _tag: 'ReadAgain' }])
    expect(quickApprovalStandingOf(settled.review, facts())).toEqual({ _tag: 'Blocked', block: { _tag: 'ApprovalElsewhere' } })
    expect(after(settled.review, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: false })).asks).toEqual([])
    expect(after({ ...settled.review, approvalSettledElsewhere: false }, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: false })).asks).toEqual([])
  })

  it('settles only an unanswered empty approval on the newest commit when the approval is visible, leaving forbidden ones alone', () => {
    const settling = question()
    const settled = settleQuickApproval(settling, approvedFacts())
    expect(settled.drafts).toEqual({ ...settling.drafts, unanswered: [] })
    expect(settled.kept).toEqual(settling.kept)
    expect(settled.tasks).toEqual([{ key: 'comment', failure: { _tag: 'Failed', message: 'Keep this failure.' } }])
    expect(settled.approvalSentOn).toBeNull()
    expect(quickApprovalStandingOf(settled, approvedFacts())).toEqual({ _tag: 'Approved' })
    expect(after(settled, ReviewMessage.CompletedFocusField(), approvedFacts())).toEqual({ review: settled, asks: [] })

    expect(settleQuickApproval(question({ body: ' \n ' }), approvedFacts()).drafts.unanswered).toEqual([])

    const forbidden: ReadonlyArray<{ readonly name: string; readonly review: PullRequestReviewState; readonly reviewFacts?: ReviewFacts }> = [
      { name: 'body text', review: question({ body: 'Ship it.' }) },
      { name: 'a comment', review: question({ comments: [{ anchor, body: 'Why open?' }] }) },
      { name: 'request changes', review: question({ verdict: 'request-changes' }) },
      { name: 'another commit on the write', review: question({ expectedHeadSha: pushed }) },
      { name: 'another commit in the activity', review: question(), reviewFacts: approvedFacts({ newestHeadSha: pushed }) },
      {
        name: 'a running review',
        review: {
          ...question(),
          tasks: [
            { key: 'summary', failure: null },
            { key: 'comment', failure: { _tag: 'Failed', message: 'Keep this failure.' } },
          ],
        },
      },
      { name: 'an open Submit review window', review: { ...question(), dialog: 'submit' }, reviewFacts: approvedFacts({ dialogOpen: true }) },
      { name: 'no approval in the activity', review: question(), reviewFacts: facts() },
    ]
    for (const { name, review, reviewFacts = approvedFacts() } of forbidden) {
      expect(settleQuickApproval(review, reviewFacts), name).toEqual(review)
    }

    const windowOpen = { ...question(), dialog: 'submit' as const }
    const closed = after(windowOpen, ReviewMessage.ClosedDialog(), approvedFacts({ dialogOpen: true }))
    expect(closed.asks).toEqual([])
    expect(closed.review.drafts.unanswered).toEqual([])
    expect(closed.review.tasks).toEqual([{ key: 'comment', failure: { _tag: 'Failed', message: 'Keep this failure.' } }])
    expect(closed.review.approvalSentOn).toBeNull()
  })

  it.effect('removes the settled approval from kept drafts so a reload and another panel stop asking', () =>
    Effect.gen(function* () {
      useBrowserPage()
      const target7 = makePullRequestTarget(7)
      const before = question()
      yield* keepReviewDrafts(target7, { before: noReviewDrafts, after: before.drafts })
      expect((yield* readReviewDrafts(target7)).drafts).toEqual(before.drafts)
      const settled = settleQuickApproval(before, approvedFacts())
      const withoutApproval: ReviewDrafts = { ...before.drafts, unanswered: [] }
      expect(settled.drafts).toEqual(withoutApproval)
      const stored = yield* keepReviewDrafts(target7, { before: before.kept, after: settled.drafts })
      expect((yield* readReviewDrafts(target7)).drafts).toEqual(withoutApproval)
      const kept = after(settled, ReviewMessage.SucceededKeepDrafts({ change: stored.change, setAsideAs: stored.setAsideAs }), approvedFacts()).review
      expect(kept.kept).toEqual(withoutApproval)
      const saved = yield* readReviewDrafts(target7)
      const reloaded: PullRequestReviewState = { ...initialReviewState, restored: true, drafts: saved.drafts, kept: saved.drafts }
      expect(settleQuickApproval(reloaded, approvedFacts()).drafts.unanswered).toEqual([])
      expect(quickApprovalStandingOf(reloaded, approvedFacts())).toEqual({ _tag: 'Approved' })
      const otherPanel: PullRequestReviewState = { ...initialReviewState, restored: true, drafts: before.drafts, kept: before.drafts }
      const heard = after(otherPanel, ReviewMessage.ChangedKeptDrafts({ change: stored.change }), facts()).review
      expect(heard.drafts.unanswered).toEqual([])
      expect(unansweredWriteOf(heard, 'summary')).toBeNull()
    }),
  )

  it('decodes an activity without viewerDidAuthor and shows no You approved from that review', () => {
    const wire = {
      headSha: head,
      comments: [],
      reviews: [
        {
          id: 'mine',
          author: null,
          body: 'Looks good.',
          createdAt: '2026-12-13T11:00:00.000Z',
          editedAt: null,
          url: 'https://github.com/octo-org/octo-repo/pull/1#mine',
          isHidden: false,
          reactions: [],
          state: 'approved',
          commitSha: head,
        },
      ],
      threads: [],
      reactions: [],
      permissions: { comment: true, verdicts: ['comment', 'approve', 'request-changes'], requestReviewers: true, approvalCounts: true },
      truncated: false,
      commentsTruncated: false,
      threadsTruncated: false,
      reviewsTruncated: false,
      commentsTotalCount: 0,
      reviewsTotalCount: 1,
      threadsTotalCount: 0,
    }
    const decoded = Schema.decodeSync(Schema.toCodecJson(PullRequestActivity))(wire)
    expect(decoded.reviews).toHaveLength(1)
    expect(decoded.reviews[0]?.viewerDidAuthor).toBeUndefined()
    expect(viewerApprovalOf(decoded, head)).toBeNull()
  })
})
