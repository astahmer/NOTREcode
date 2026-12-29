import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { COMMENT_MAX_LENGTH, reviewAnchorKey } from '../../../src/domain/pull-request-review.ts'
import type { ReviewAnchor } from '../../../src/domain/pull-request-review.ts'
import {
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestFile,
  makePullRequestTarget,
  makeReviewThread,
} from '../../support/pull-request-fixtures.ts'
import { useBrowserPage } from '../../support/ui/browser-page.ts'
import { matchesWrite, missingDraftsFromKept, noReviewDrafts, unansweredMissingFromKept } from '../../../src/ui/pull-request-review/review-drafts-change.ts'
import { keepReviewDrafts, readReviewDrafts } from '../../../src/ui/pull-request-review/review-drafts-storage.ts'
import { reviewFieldKey, ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import type { KeptComment, ReviewDrafts, ReviewField } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import {
  afterActivityRead,
  fieldTextOf,
  initialReviewState,
  isTaskRunning,
  reviewAfter,
  shownShasWithDiffOnScreen,
  submissionStandingOf,
  taskOf,
  threadCommentsOf,
  unansweredWriteOf,
  verdictInForce,
} from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import type { PullRequestReviewState, ReviewAsk, ReviewFacts, ReviewStep } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import { cancelQuickApprovalArmed, quickApprovalStandingOf, settleQuickApproval } from '../../../src/ui/pull-request-review/quick-approval.ts'
import { writingFieldOf, writingModeOf } from '../../../src/ui/pull-request-review/writing-state.ts'

const target = makePullRequestTarget(7)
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

const anchor: ReviewAnchor = { path: 'src/queue.ts', start: null, end: { side: 'new', line: 2 } }
const kept: KeptComment = { anchor, quote: { before: 'const open = false', lines: ['const open = true'], after: null }, body: 'Why open?' }
const line: ReviewField = { _tag: 'Line', anchor, quote: kept.quote }
const summary: ReviewField = { _tag: 'Summary' }
const comment: ReviewField = { _tag: 'Comment' }

const withDrafts = (drafts: Partial<PullRequestReviewState['drafts']>): PullRequestReviewState => ({
  ...initialReviewState,
  drafts: { ...initialReviewState.drafts, ...drafts },
})

const after = (review: PullRequestReviewState, ...messages: ReadonlyArray<ReviewMessage>) => {
  let step: ReviewStep = { review, asks: [] }
  for (const message of messages) {
    step = reviewAfter(step.review, message, facts)
  }
  return step
}

const subscriptionKeyOf = (review: PullRequestReviewState) =>
  JSON.stringify([
    JSON.stringify(review.drafts),
    ...unansweredMissingFromKept(review.drafts, review.kept),
    ...missingDraftsFromKept(review.drafts, review.kept),
  ])

const submittedOf = (review: PullRequestReviewState) => {
  const write = review.drafts.unanswered.find(write => write._tag === 'SubmitReview')
  return write === undefined ? { body: '', comments: [] } : { body: write.body, comments: write.comments }
}

describe('reviewAfter: comments on lines', () => {
  it('keeps a comment for the review instead of sending it, and edits it in place', () => {
    const added = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: line, text: '' }),
      ReviewMessage.TypedText({ field: line, text: 'Why open?' }),
      ReviewMessage.SubmittedField({ field: line }),
    )
    expect(added).toEqual({ review: withDrafts({ comments: [kept] }), asks: [] })

    const edited = after(added.review, ReviewMessage.OpenedField({ field: line, text: kept.body }))
    expect(fieldTextOf(edited.review, line)).toBe('Why open?')
    expect(after(edited.review, ReviewMessage.TypedText({ field: line, text: 'Why?' }), ReviewMessage.SubmittedField({ field: line })).review.drafts).toEqual({
      comments: [{ ...kept, body: 'Why?' }],
      texts: [],
      closedTexts: [],
      unanswered: [],
    })
  })

  it('keeps no blank comment', () => {
    const blank = withDrafts({ texts: [{ field: line, text: '  ' }] })
    expect(after(blank, ReviewMessage.SubmittedField({ field: line }))).toEqual({ review: blank, asks: [] })
  })

  it('moves what is being written to the lines it now covers, unless a comment is there already', () => {
    const to: ReviewAnchor = { ...anchor, start: { side: 'new', line: 1 } }
    const writing = withDrafts({ texts: [{ field: line, text: 'Both' }] })
    const stretched = ReviewMessage.StretchedLines({ from: anchor, to, quote: kept.quote })

    expect(after(writing, stretched).review.drafts.texts).toEqual([{ field: { ...line, anchor: to }, text: 'Both' }])
    const taken = { ...writing, drafts: { ...writing.drafts, comments: [{ ...kept, anchor: to }] } }
    expect(after(taken, stretched).review).toBe(taken)
  })
})

describe('one draft per place in the diff', () => {
  const said = ReviewMessage.SubmittedField({ field: line })
  const typed = (text: string) => ReviewMessage.TypedText({ field: line, text })
  const elsewhere: KeptComment = { ...kept, anchor: { ...anchor, end: { side: 'old', line: 2 } } }

  it('replaces the comment kept there when another is saved at the same place', () => {
    const saved = after(withDrafts({ comments: [elsewhere] }), typed('Why open?'), said, typed('Why now?'), said).review
    expect(saved.drafts).toEqual({ comments: [elsewhere, { ...kept, body: 'Why now?' }], texts: [], closedTexts: [], unanswered: [] })
    expect(submissionStandingOf(saved, facts)).toMatchObject({ submission: { comments: [{ anchor: elsewhere.anchor }, { anchor, body: 'Why now?' }] } })
  })

  it('stretches onto no place another comment is being written at', () => {
    const to: ReviewAnchor = { ...anchor, start: { side: 'new', line: 1 } }
    const writing = withDrafts({
      texts: [
        { field: line, text: 'One line' },
        { field: { ...line, anchor: to }, text: 'Both lines' },
      ],
    })
    expect(after(writing, ReviewMessage.StretchedLines({ from: anchor, to, quote: kept.quote })).review).toBe(writing)
  })

  it('restores no second comment where one was kept meanwhile', () => {
    const stored = { ...noReviewDrafts, comments: [{ ...kept, body: 'Stored' }, elsewhere] }
    const restored = after(withDrafts({ comments: [kept] }), ReviewMessage.RestoredDrafts({ drafts: stored, setAsideAs: null })).review
    expect(restored.drafts.comments).toEqual([elsewhere, kept])
  })
})

describe('reviewAfter: what is sent', () => {
  it('sends a comment once however often it is submitted, and keeps what was typed since', () => {
    const write = { _tag: 'Comment', body: 'Hello' } as const
    const sent = after(initialReviewState, ReviewMessage.TypedText({ field: comment, text: 'Hello' }), ReviewMessage.SubmittedField({ field: comment }))
    expect(sent.asks).toEqual([{ _tag: 'Write', write }])
    expect(after(sent.review, ReviewMessage.SubmittedField({ field: comment })).asks).toEqual([])

    const done = ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } })
    expect(after(sent.review, done)).toEqual({ review: initialReviewState, asks: [{ _tag: 'ReadAgain' }] })
    expect(fieldTextOf(after(sent.review, ReviewMessage.TypedText({ field: comment, text: 'Hello, and' }), done).review, comment)).toBe('Hello, and')
  })

  it('keeps every draft when the review is refused, and says why', () => {
    const review = withDrafts({ comments: [kept], texts: [{ field: summary, text: 'Nearly' }] })
    const sent = after(review, ReviewMessage.SubmittedField({ field: summary }))
    const write = sent.asks[0]?._tag === 'Write' ? sent.asks[0].write : null
    if (write === null) {
      throw new Error('the review was not sent')
    }

    const refused = after(sent.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'HeadMoved', headSha: 'bbbb' } }))
    expect(refused.review.drafts).toEqual(review.drafts)
    expect(refused.asks).toEqual([])
    expect(taskOf(refused.review, 'summary')?.failure).toEqual({ _tag: 'HeadMoved', headSha: 'bbbb' })

    const loaded = after(refused.review, ReviewMessage.ClickedLoadNewCommits())
    expect(loaded.asks).toEqual([{ _tag: 'LoadNewCommits' }])
    expect(taskOf(loaded.review, 'summary')?.failure).toEqual({ _tag: 'HeadMoved', headSha: 'bbbb' })
  })

  it('clears only what the submitted review held', () => {
    const later: KeptComment = { ...kept, anchor: { ...anchor, end: { side: 'old', line: 2 } }, quote: kept.quote }
    const review = withDrafts({ comments: [kept], texts: [{ field: summary, text: 'Nearly' }] })
    const sent = after({ ...review, dialog: 'submit', verdict: 'approve' }, ReviewMessage.SubmittedField({ field: summary }))
    const write = {
      _tag: 'SubmitReview',
      verdict: 'approve',
      body: 'Nearly',
      comments: [{ anchor, body: kept.body }],
      expectedHeadSha: 'aaaa',
    } as const
    expect(sent.asks).toEqual([{ _tag: 'Write', write }])

    const grown = { ...sent.review, drafts: { ...sent.review.drafts, comments: [kept, later] } }
    const done = after(grown, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } })).review
    expect(done).toMatchObject({ dialog: null, verdict: null, tasks: [], drafts: { comments: [later], texts: [] } })
  })
})

describe('a write without an answer', () => {
  const write = { _tag: 'Comment', body: 'Hello' } as const
  const sent = after(initialReviewState, ReviewMessage.TypedText({ field: comment, text: 'Hello' }), ReviewMessage.SubmittedField({ field: comment })).review
  const reopened = after(initialReviewState, ReviewMessage.RestoredDrafts({ drafts: sent.drafts, setAsideAs: null })).review

  it('is marked before it leaves, and is not sent again by itself', () => {
    expect(sent.drafts).toEqual({ comments: [], texts: [{ field: comment, text: 'Hello' }], closedTexts: [], unanswered: [write] })
    expect(unansweredWriteOf(sent, 'comment')).toBeNull()
    expect(unansweredWriteOf(reopened, 'comment')).toEqual(write)
    expect(after(reopened, ReviewMessage.SubmittedField({ field: comment })).asks).toEqual([])
  })

  it('leaves once the person says it arrived, and can be sent again once they say it did not', () => {
    const there = after(reopened, ReviewMessage.ToldWhetherSent({ taskKey: 'comment', sent: true }))
    expect(there.asks).toEqual([{ _tag: 'ReadAgain' }])
    expect(there.review.drafts).toEqual(noReviewDrafts)

    const notThere = after(reopened, ReviewMessage.ToldWhetherSent({ taskKey: 'comment', sent: false }))
    expect(notThere.review.drafts).toEqual({ ...noReviewDrafts, texts: [{ field: comment, text: 'Hello' }] })
    expect(after(notThere.review, ReviewMessage.SubmittedField({ field: comment })).asks).toEqual([{ _tag: 'Write', write }])
  })

  it('stays marked when the answer is lost or unsure, and not when the forge refuses', () => {
    const lost = after(sent, ReviewMessage.FailedWriteReview({ pullRequest: target, write, message: 'The connection closed' })).review
    const unsure = after(
      sent,
      ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
    ).review
    expect([lost, unsure].map(review => unansweredWriteOf(review, 'comment'))).toEqual([write, write])

    const refused = after(sent, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Blocked', message: 'No' } })).review
    expect(refused.drafts).toEqual({ ...noReviewDrafts, texts: [{ field: comment, text: 'Hello' }] })
  })

  it('still waits for its answer when its field is put away meanwhile, and comes back if refused', () => {
    const reply: ReviewField = { _tag: 'Reply', threadId: 'thread-1' }
    const away = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: reply, text: 'Because' }),
      ReviewMessage.SubmittedField({ field: reply }),
      ReviewMessage.ClosedField({ field: reply }),
    ).review
    const reply1 = { _tag: 'Reply', threadId: 'thread-1', body: 'Because' } as const
    expect(away.drafts).toEqual({ ...noReviewDrafts, unanswered: [reply1] })
    const refused = after(away, ReviewMessage.SucceededWriteReview({ pullRequest: target, write: reply1, output: { _tag: 'Blocked', message: 'No' } })).review
    expect(refused.drafts).toEqual({ ...noReviewDrafts, texts: [{ field: reply, text: 'Because' }] })
  })

  it('drops the failure of a write another panel settled, but keeps running tasks and writes still unanswered', () => {
    const reviewWrite = { _tag: 'SubmitReview', verdict: 'approve', body: 'Ship it.', comments: [], expectedHeadSha: 'aaaa' } as const
    const commentWrite = { _tag: 'Comment', body: 'Hello' } as const
    const resolveWrite = { _tag: 'SetThreadResolved', threadId: 'thread-1', resolved: true } as const
    const failed = { _tag: 'Failed', message: 'No answer' } as const
    const review = {
      ...initialReviewState,
      drafts: { comments: [], texts: [], closedTexts: [], unanswered: [reviewWrite, commentWrite, resolveWrite] },
      tasks: [
        { key: 'summary', failure: failed },
        { key: 'comment', failure: null },
        { key: 'resolve:thread-1', failure: failed },
      ],
    }
    const change = { before: review.drafts, after: { ...review.drafts, unanswered: [reviewWrite] } }
    const settled = after(review, ReviewMessage.ChangedKeptDrafts({ change })).review
    expect(settled.drafts.unanswered).toEqual([reviewWrite, commentWrite])
    expect(settled.tasks).toEqual([
      { key: 'summary', failure: failed },
      { key: 'comment', failure: null },
    ])

    const alreadyGone = {
      ...review,
      drafts: { ...review.drafts, unanswered: [] },
      tasks: [{ key: 'resolve:thread-1', failure: failed }],
    }
    expect(after(alreadyGone, ReviewMessage.ChangedKeptDrafts({ change })).review.tasks).toEqual([{ key: 'resolve:thread-1', failure: failed }])
  })

  it('asks for a verdict when another panel settles a picked review, keeps an unpicked default, and leaves replies alone', () => {
    const reviewWrite = { _tag: 'SubmitReview', verdict: 'approve', body: 'Ship it.', comments: [], expectedHeadSha: 'aaaa' } as const
    const drafts: ReviewDrafts = {
      ...noReviewDrafts,
      texts: [{ field: summary, text: 'Ship it.' }],
      closedTexts: [],
      unanswered: [reviewWrite],
    }
    const change = { before: drafts, after: { ...drafts, unanswered: [] } }
    const review = { ...initialReviewState, drafts, kept: drafts, verdict: 'approve' as const, dialog: 'submit' as const }
    const settled = after(review, ReviewMessage.ChangedKeptDrafts({ change })).review
    expect(settled).toMatchObject({
      verdict: null,
      verdictToPick: true,
      dialog: 'submit',
      drafts: { comments: [], texts: [{ field: summary, text: 'Ship it.' }], closedTexts: [], unanswered: [] },
    })
    expect(verdictInForce(settled, facts.verdicts)).toBeNull()
    expect(submissionStandingOf(settled, facts)).toMatchObject({ _tag: 'Blocked', block: { _tag: 'VerdictToPick' } })
    expect(after(settled, ReviewMessage.SubmittedField({ field: summary })).asks).toEqual([])
    const picked = after(settled, ReviewMessage.PickedVerdict({ verdict: 'approve' })).review
    expect(picked).toMatchObject({ verdict: 'approve', verdictToPick: false })
    expect(submissionStandingOf(picked, facts)).toMatchObject({
      _tag: 'Ready',
      submission: { _tag: 'SubmitReview', verdict: 'approve', body: 'Ship it.', expectedHeadSha: 'aaaa' },
    })
    expect(after(settled, ReviewMessage.ClosedDialog(), ReviewMessage.OpenedDialog({ dialog: 'submit' })).review.verdictToPick).toBe(true)

    const unpicked = { ...review, verdict: null, verdictToPick: false }
    const unpickedSettled = after(unpicked, ReviewMessage.ChangedKeptDrafts({ change })).review
    expect(unpickedSettled).toMatchObject({ verdict: null, verdictToPick: false })
    expect(verdictInForce(unpickedSettled, facts.verdicts)).toBe('comment')
    expect(submissionStandingOf(unpickedSettled, facts)).toMatchObject({
      _tag: 'Ready',
      submission: { verdict: 'comment', body: 'Ship it.' },
    })

    const replyWrite = { _tag: 'Reply', threadId: 'thread-1', body: 'Because' } as const
    const replyDrafts: ReviewDrafts = { ...noReviewDrafts, unanswered: [replyWrite] }
    const replyReview = { ...initialReviewState, drafts: replyDrafts, kept: replyDrafts, verdict: 'approve' as const, dialog: 'submit' as const }
    const replySettled = after(replyReview, ReviewMessage.ChangedKeptDrafts({ change: { before: replyDrafts, after: noReviewDrafts } })).review
    expect(replySettled.verdict).toBe('approve')
    expect(replySettled.verdictToPick).toBe(false)
    expect(replySettled.drafts.unanswered).toEqual([])
  })

  it('keeps a running write unanswered through another panel change, then settles it only by its own answer', () => {
    const writes = [
      { write: { _tag: 'SubmitReview', verdict: 'approve', body: 'Ship it.', comments: [], expectedHeadSha: 'aaaa' } as const, key: 'summary' },
      { write: { _tag: 'Comment', body: 'Hello' } as const, key: 'comment' },
      { write: { _tag: 'Reply', threadId: 'thread-1', body: 'Because' } as const, key: 'reply:thread-1' },
    ]
    for (const { write, key } of writes) {
      const drafts: ReviewDrafts = { ...noReviewDrafts, unanswered: [write] }
      const running: PullRequestReviewState = {
        ...initialReviewState,
        drafts,
        kept: drafts,
        tasks: [{ key, failure: null }],
      }
      const change = { before: drafts, after: noReviewDrafts }
      const unchanged = after(running, ReviewMessage.ChangedKeptDrafts({ change })).review
      expect(unchanged.drafts.unanswered).toEqual([write])
      expect(unchanged.tasks).toEqual([{ key, failure: null }])

      const unconfirmed = after(
        unchanged,
        ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
      ).review
      expect(unconfirmed.drafts.unanswered).toEqual([write])
      expect(unconfirmed.tasks).toEqual([{ key, failure: { _tag: 'Failed', message: 'GitHub timed out' } }])
      expect(unansweredWriteOf(unconfirmed, key)).toEqual(write)

      const lost = after(unchanged, ReviewMessage.FailedWriteReview({ pullRequest: target, write, message: 'The connection closed' })).review
      expect(lost.drafts.unanswered).toEqual([write])
      expect(lost.tasks).toEqual([{ key, failure: { _tag: 'Failed', message: 'The connection closed' } }])
      expect(unansweredWriteOf(lost, key)).toEqual(write)

      const done = after(unchanged, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } })).review
      expect(done.drafts.unanswered).toEqual([])
      expect(done.tasks).toEqual([])
    }
  })

  it('still shows failures of writes never recorded as unanswered and clear refusals', () => {
    const reviewWrite = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: 'aaaa' } as const
    const settled: PullRequestReviewState = { ...initialReviewState, tasks: [{ key: 'summary', failure: null }] }
    expect(
      after(
        settled,
        ReviewMessage.SucceededWriteReview({ pullRequest: target, write: reviewWrite, output: { _tag: 'Blocked', message: 'The review is locked.' } }),
      ).review.tasks,
    ).toEqual([{ key: 'summary', failure: { _tag: 'Refused', message: 'The review is locked.' } }])

    const reaction = { _tag: 'SetReaction', subjectId: null, content: 'thumbs-up', reacted: true } as const
    const reactionReview: PullRequestReviewState = { ...initialReviewState, tasks: [{ key: 'reaction:description', failure: null }] }
    expect(
      after(reactionReview, ReviewMessage.FailedWriteReview({ pullRequest: target, write: reaction, message: 'The connection closed' })).review.tasks,
    ).toEqual([{ key: 'reaction:description', failure: { _tag: 'Failed', message: 'The connection closed' } }])

    const edit = { _tag: 'EditComment', commentId: 'comment-1', place: 'conversation', body: 'Edited' } as const
    const editReview: PullRequestReviewState = { ...initialReviewState, tasks: [{ key: 'edit:comment-1', failure: null }] }
    expect(
      after(editReview, ReviewMessage.SucceededWriteReview({ pullRequest: target, write: edit, output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }))
        .review.tasks,
    ).toEqual([{ key: 'edit:comment-1', failure: { _tag: 'Failed', message: 'GitHub timed out' } }])
  })

  it('settles drafts between two panels while one is sending, then cleans them when accepted', () => {
    const write = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: 'aaaa' } as const
    const drafts: ReviewDrafts = { ...noReviewDrafts, unanswered: [write] }
    const sending: PullRequestReviewState = {
      ...initialReviewState,
      drafts,
      kept: drafts,
      verdict: 'approve',
      tasks: [{ key: 'summary', failure: null }],
    }
    const other = after({ ...initialReviewState, drafts, kept: drafts }, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true })).review
    expect(other.drafts).toEqual(noReviewDrafts)
    const otherChange = { before: other.kept, after: other.drafts }
    const otherStored = after(other, ReviewMessage.SucceededKeepDrafts({ change: otherChange, setAsideAs: null })).review
    expect(otherStored.kept).toEqual(noReviewDrafts)

    const afterOther = after(sending, ReviewMessage.ChangedKeptDrafts({ change: otherChange })).review
    expect(afterOther.drafts.unanswered).toEqual([write])
    expect(afterOther.kept).toEqual(noReviewDrafts)
    const restoreChange = { before: afterOther.kept, after: afterOther.drafts }
    const otherBack = after(otherStored, ReviewMessage.ChangedKeptDrafts({ change: restoreChange })).review
    expect(otherBack.drafts).toEqual(drafts)
    expect(otherBack.kept).toEqual(drafts)
    const sendingStored = after(afterOther, ReviewMessage.SucceededKeepDrafts({ change: restoreChange, setAsideAs: null })).review
    expect(sendingStored.drafts).toEqual(drafts)
    expect(sendingStored.kept).toEqual(drafts)
    expect(sendingStored.drafts).toEqual(otherBack.drafts)

    const accepted = after(sendingStored, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } })).review
    expect(accepted.drafts).toEqual(noReviewDrafts)
    expect(accepted.tasks).toEqual([])
    const acceptedChange = { before: sendingStored.kept, after: accepted.drafts }
    const otherClean = after(otherBack, ReviewMessage.ChangedKeptDrafts({ change: acceptedChange })).review
    const sendingClean = after(accepted, ReviewMessage.SucceededKeepDrafts({ change: acceptedChange, setAsideAs: null })).review
    expect(otherClean.drafts).toEqual(noReviewDrafts)
    expect(otherClean.kept).toEqual(noReviewDrafts)
    expect(sendingClean.drafts).toEqual(noReviewDrafts)
    expect(sendingClean.kept).toEqual(noReviewDrafts)
  })

  it.effect('settles two panels each sending a different review in a bounded number of steps', () =>
    Effect.gen(function* () {
      const target7 = makePullRequestTarget(7)
      useBrowserPage()
      const writeA = { _tag: 'SubmitReview', verdict: 'approve', body: 'A', comments: [], expectedHeadSha: 'aaaa' } as const
      const writeB = { _tag: 'SubmitReview', verdict: 'approve', body: 'B', comments: [], expectedHeadSha: 'aaaa' } as const
      const running = (write: typeof writeA | typeof writeB): PullRequestReviewState => ({
        ...initialReviewState,
        drafts: { ...noReviewDrafts, unanswered: [write] },
        tasks: [{ key: 'summary', failure: null }],
      })
      let panels: ReadonlyArray<PullRequestReviewState> = [running(writeA), running(writeB)]
      const last: Array<string | null> = [null, null]
      let steps = 0
      while (steps < 20) {
        const index = panels.findIndex((panel, at) => subscriptionKeyOf(panel) !== last[at])
        if (index === -1) {
          break
        }
        const panel = panels[index]!
        last[index] = subscriptionKeyOf(panel)
        steps++
        const result = yield* keepReviewDrafts(target7, { before: panel.kept, after: panel.drafts })
        const sender = after(panel, ReviewMessage.SucceededKeepDrafts(result)).review
        panels = panels.map((each, at) => after(at === index ? sender : each, ReviewMessage.ChangedKeptDrafts({ change: result.change })).review)
      }
      expect(steps).toBeLessThan(20)
      expect(steps).toBe(3)
      expect(panels.map(panel => panel.drafts.unanswered)).toEqual([[writeA], [writeB]])
      expect(panels.map(panel => unansweredMissingFromKept(panel.drafts, panel.kept))).toEqual([[], []])
      expect(panels.map(panel => subscriptionKeyOf(panel))).toEqual(last)
    }),
  )

  it.effect('keeps the summary and comments of a review another panel settles while it is sending, until its answer', () =>
    Effect.gen(function* () {
      const target7 = makePullRequestTarget(7)
      const comments: ReadonlyArray<KeptComment> = [
        kept,
        { ...kept, anchor: { path: 'src/other.ts', start: null, end: { side: 'new', line: 1 } }, body: 'What is this?' },
        { ...kept, anchor: { path: 'src/other.ts', start: null, end: { side: 'new', line: 2 } }, body: 'And this?' },
      ]
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: comments.map(({ anchor: at, body }) => ({ anchor: at, body })),
        expectedHeadSha: 'aaaa',
      } as const
      const full: ReviewDrafts = { comments, texts: [{ field: summary, text: 'Ship it.' }], closedTexts: [], unanswered: [write] }
      const withoutWrite: ReviewDrafts = { comments, texts: [{ field: summary, text: 'Ship it.' }], closedTexts: [], unanswered: [] }
      const cases: ReadonlyArray<{
        readonly name: string
        readonly answer: (review: PullRequestReviewState) => PullRequestReviewState
        readonly expected: ReviewDrafts
      }> = [
        {
          name: 'HeadMoved',
          answer: review =>
            after(review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'HeadMoved', headSha: 'bbbb' } })).review,
          expected: withoutWrite,
        },
        {
          name: 'Refused',
          answer: review =>
            after(review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Blocked', message: 'The review is locked.' } }))
              .review,
          expected: withoutWrite,
        },
        {
          name: 'Unconfirmed then It is not there',
          answer: review =>
            after(
              review,
              ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Unconfirmed', message: 'GitHub timed out' } }),
              ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: false }),
            ).review,
          expected: withoutWrite,
        },
        {
          name: 'Done',
          answer: review => after(review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } })).review,
          expected: noReviewDrafts,
        },
      ]
      for (const { name, answer, expected } of cases) {
        useBrowserPage()
        yield* keepReviewDrafts(target7, { before: noReviewDrafts, after: full })
        const sending: PullRequestReviewState = {
          ...initialReviewState,
          restored: true,
          drafts: full,
          kept: full,
          verdict: 'comment',
          tasks: [{ key: 'summary', failure: null }],
        }
        const other: PullRequestReviewState = { ...initialReviewState, restored: true, drafts: full, kept: full }
        const told = after(other, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true }))
        expect(told.review.drafts, name).toEqual(noReviewDrafts)
        const stored = yield* keepReviewDrafts(target7, { before: told.review.kept, after: told.review.drafts })
        const heard = after(sending, ReviewMessage.ChangedKeptDrafts({ change: stored.change })).review
        expect(heard.kept, name).toEqual(noReviewDrafts)
        expect(heard.drafts, name).toEqual(full)
        expect(subscriptionKeyOf(heard), name).not.toBe(subscriptionKeyOf(sending))
        const restored = yield* keepReviewDrafts(target7, { before: heard.kept, after: heard.drafts })
        expect((yield* readReviewDrafts(target7)).drafts, name).toEqual(full)
        const keptAgain = after(heard, ReviewMessage.SucceededKeepDrafts({ change: restored.change, setAsideAs: restored.setAsideAs })).review
        expect(keptAgain.kept, name).toEqual(full)
        const answered = answer(keptAgain)
        expect(answered.drafts, name).toEqual(expected)
        const settled = yield* keepReviewDrafts(target7, { before: answered.kept, after: answered.drafts })
        after(answered, ReviewMessage.SucceededKeepDrafts({ change: settled.change, setAsideAs: settled.setAsideAs }))
        expect((yield* readReviewDrafts(target7)).drafts, name).toEqual(expected)
      }
    }),
  )

  it.effect('applies what another panel removes from a comment while this one is sending', () =>
    Effect.gen(function* () {
      const target7 = makePullRequestTarget(7)
      const comments: ReadonlyArray<KeptComment> = [
        kept,
        { ...kept, anchor: { path: 'src/other.ts', start: null, end: { side: 'new', line: 1 } }, body: 'What is this?' },
        { ...kept, anchor: { path: 'src/other.ts', start: null, end: { side: 'new', line: 2 } }, body: 'And this?' },
      ]
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: comments.map(({ anchor: at, body }) => ({ anchor: at, body })),
        expectedHeadSha: 'aaaa',
      } as const
      const full: ReviewDrafts = { comments, texts: [{ field: summary, text: 'Ship it.' }], closedTexts: [], unanswered: [write] }
      useBrowserPage()
      yield* keepReviewDrafts(target7, { before: noReviewDrafts, after: full })
      const sending: PullRequestReviewState = {
        ...initialReviewState,
        restored: true,
        drafts: full,
        kept: full,
        tasks: [{ key: 'summary', failure: null }],
      }
      const other: PullRequestReviewState = { ...initialReviewState, restored: true, drafts: full, kept: full }
      const removed = after(other, ReviewMessage.RemovedKeptComment({ anchor: comments[1]!.anchor })).review
      const stored = yield* keepReviewDrafts(target7, { before: other.kept, after: removed.drafts })
      const heard = after(sending, ReviewMessage.ChangedKeptDrafts({ change: stored.change })).review
      expect(heard.drafts).toEqual(removed.drafts)
      expect(heard.kept).toEqual(removed.drafts)
      expect((yield* readReviewDrafts(target7)).drafts).toEqual(removed.drafts)
    }),
  )

  it.effect('keeps the texts of a review refused here when another panel says it is there and a third says it is not', () =>
    Effect.gen(function* () {
      const target7 = makePullRequestTarget(7)
      const comments: ReadonlyArray<KeptComment> = [
        kept,
        { ...kept, anchor: { path: 'src/other.ts', start: null, end: { side: 'new', line: 1 } }, body: 'What is this?' },
        { ...kept, anchor: { path: 'src/other.ts', start: null, end: { side: 'new', line: 2 } }, body: 'And this?' },
      ]
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: comments.map(({ anchor: at, body }) => ({ anchor: at, body })),
        expectedHeadSha: 'aaaa',
      } as const
      const full: ReviewDrafts = { comments, texts: [{ field: summary, text: 'Ship it.' }], closedTexts: [], unanswered: [write] }
      const withoutWrite: ReviewDrafts = { comments, texts: [{ field: summary, text: 'Ship it.' }], closedTexts: [], unanswered: [] }
      const refusals = [
        { name: 'Blocked', output: { _tag: 'Blocked', message: 'The review is locked.' } as const },
        { name: 'HeadMoved', output: { _tag: 'HeadMoved', headSha: 'bbbb' } as const },
      ] as const
      const orders = [
        ['there', 'notThere'],
        ['notThere', 'there'],
      ] as const
      for (const { name: refusal, output } of refusals) {
        for (const order of orders) {
          useBrowserPage()
          yield* keepReviewDrafts(target7, { before: noReviewDrafts, after: full })
          const other: PullRequestReviewState = { ...initialReviewState, restored: true, drafts: full, kept: full }
          const there = after(other, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true })).review
          const changeThere = (yield* keepReviewDrafts(target7, { before: other.kept, after: there.drafts })).change
          const notThere = after(other, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: false })).review
          const changeNotThere = (yield* keepReviewDrafts(target7, { before: other.kept, after: notThere.drafts })).change
          const sending: PullRequestReviewState = {
            ...initialReviewState,
            restored: true,
            drafts: full,
            kept: full,
            verdict: 'comment',
            tasks: [{ key: 'summary', failure: null }],
          }
          const beforeEvents = after(sending, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output })).review
          let heard = beforeEvents
          expect(heard.drafts, `${refusal} ${order.join(' then ')}`).toEqual(withoutWrite)
          for (const event of order) {
            heard = after(heard, ReviewMessage.ChangedKeptDrafts({ change: event === 'there' ? changeThere : changeNotThere })).review
          }
          const label = `${refusal} ${order.join(' then ')}`
          expect(heard.drafts, label).toEqual(withoutWrite)
          expect(heard.kept, label).toEqual(noReviewDrafts)
          expect(subscriptionKeyOf(heard), label).not.toBe(subscriptionKeyOf(beforeEvents))
          yield* keepReviewDrafts(target7, { before: heard.kept, after: heard.drafts })
          expect((yield* readReviewDrafts(target7)).drafts, label).toEqual(withoutWrite)
        }
      }
    }),
  )

  it.effect('keeps what was written on a reply refused here when another panel says it is there and a third says it is not', () =>
    Effect.gen(function* () {
      const target7 = makePullRequestTarget(7)
      const replyField: ReviewField = { _tag: 'Reply', threadId: 'thread-1' }
      const write = { _tag: 'Reply', threadId: 'thread-1', body: 'Because' } as const
      const full: ReviewDrafts = { comments: [], texts: [{ field: replyField, text: 'Because' }], closedTexts: [], unanswered: [write] }
      const withoutWrite: ReviewDrafts = { comments: [], texts: [{ field: replyField, text: 'Because' }], closedTexts: [], unanswered: [] }
      const refusals = [
        { name: 'Blocked', output: { _tag: 'Blocked', message: 'The conversation is locked.' } as const },
        { name: 'HeadMoved', output: { _tag: 'HeadMoved', headSha: 'bbbb' } as const },
      ] as const
      const orders = [
        ['there', 'notThere'],
        ['notThere', 'there'],
      ] as const
      for (const { name: refusal, output } of refusals) {
        for (const order of orders) {
          useBrowserPage()
          yield* keepReviewDrafts(target7, { before: noReviewDrafts, after: full })
          const other: PullRequestReviewState = { ...initialReviewState, restored: true, drafts: full, kept: full }
          const there = after(other, ReviewMessage.ToldWhetherSent({ taskKey: 'reply:thread-1', sent: true })).review
          const changeThere = (yield* keepReviewDrafts(target7, { before: other.kept, after: there.drafts })).change
          const notThere = after(other, ReviewMessage.ToldWhetherSent({ taskKey: 'reply:thread-1', sent: false })).review
          const changeNotThere = (yield* keepReviewDrafts(target7, { before: other.kept, after: notThere.drafts })).change
          const sending: PullRequestReviewState = {
            ...initialReviewState,
            restored: true,
            drafts: full,
            kept: full,
            tasks: [{ key: 'reply:thread-1', failure: null }],
          }
          let heard = after(sending, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output })).review
          const label = `reply ${refusal} ${order.join(' then ')}`
          expect(heard.drafts, label).toEqual(withoutWrite)
          for (const event of order) {
            heard = after(heard, ReviewMessage.ChangedKeptDrafts({ change: event === 'there' ? changeThere : changeNotThere })).review
          }
          expect(heard.drafts, label).toEqual(withoutWrite)
          expect(heard.kept, label).toEqual(noReviewDrafts)
          yield* keepReviewDrafts(target7, { before: heard.kept, after: heard.drafts })
          expect((yield* readReviewDrafts(target7)).drafts, label).toEqual(withoutWrite)
        }
      }
    }),
  )

  it.effect('lets the texts of a refused review go once another panel sends the same review again and it is accepted', () =>
    Effect.gen(function* () {
      const target7 = makePullRequestTarget(7)
      const comments: ReadonlyArray<KeptComment> = [kept]
      const write = {
        _tag: 'SubmitReview',
        verdict: 'comment',
        body: 'Ship it.',
        comments: [{ anchor: kept.anchor, body: kept.body }],
        expectedHeadSha: 'aaaa',
      } as const
      const full: ReviewDrafts = { comments, texts: [{ field: summary, text: 'Ship it.' }], closedTexts: [], unanswered: [write] }
      const withoutWrite: ReviewDrafts = { comments, texts: [{ field: summary, text: 'Ship it.' }], closedTexts: [], unanswered: [] }
      useBrowserPage()
      yield* keepReviewDrafts(target7, { before: noReviewDrafts, after: full })
      const other: PullRequestReviewState = { ...initialReviewState, restored: true, drafts: full, kept: full }
      const there = after(other, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true })).review
      const changeThere = (yield* keepReviewDrafts(target7, { before: other.kept, after: there.drafts })).change
      const notThere = after(other, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: false })).review
      const changeNotThere = (yield* keepReviewDrafts(target7, { before: other.kept, after: notThere.drafts })).change
      const sending: PullRequestReviewState = {
        ...initialReviewState,
        restored: true,
        drafts: full,
        kept: full,
        verdict: 'comment',
        tasks: [{ key: 'summary', failure: null }],
      }
      let heard = after(
        sending,
        ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Blocked', message: 'The review is locked.' } }),
      ).review
      for (const change of [changeThere, changeNotThere]) {
        heard = after(heard, ReviewMessage.ChangedKeptDrafts({ change })).review
      }
      const restored = yield* keepReviewDrafts(target7, { before: heard.kept, after: heard.drafts })
      heard = after(heard, ReviewMessage.SucceededKeepDrafts({ change: restored.change, setAsideAs: restored.setAsideAs })).review
      const again = { ...initialReviewState, restored: true, drafts: withoutWrite, kept: withoutWrite }
      const resent = after(again, ReviewMessage.SubmittedField({ field: summary })).review
      const added = yield* keepReviewDrafts(target7, { before: again.kept, after: resent.drafts })
      heard = after(heard, ReviewMessage.ChangedKeptDrafts({ change: added.change })).review
      expect(heard.drafts).toEqual(full)
      const resentStored = after(resent, ReviewMessage.SucceededKeepDrafts({ change: added.change, setAsideAs: added.setAsideAs })).review
      const accepted = after(resentStored, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } })).review
      const removed = yield* keepReviewDrafts(target7, { before: accepted.kept, after: accepted.drafts })
      heard = after(heard, ReviewMessage.ChangedKeptDrafts({ change: removed.change })).review
      expect(heard.drafts).toEqual(noReviewDrafts)
      expect(heard.kept).toEqual(noReviewDrafts)
      expect((yield* readReviewDrafts(target7)).drafts).toEqual(noReviewDrafts)
    }),
  )

  it('keeps the subscription key when another panel keeps another wording of the same field', () => {
    const shown: PullRequestReviewState = {
      ...initialReviewState,
      drafts: { ...noReviewDrafts, texts: [{ field: summary, text: 'A' }] },
      kept: { ...noReviewDrafts, texts: [{ field: summary, text: 'A' }] },
    }
    const other = { ...shown, kept: { ...noReviewDrafts, texts: [{ field: summary, text: 'B' }] } }
    expect(subscriptionKeyOf(other)).toBe(subscriptionKeyOf(shown))
  })

  it('remembers only a refused write that is kept as unanswered', () => {
    const write = { _tag: 'SetReaction', subjectId: null, content: 'thumbs-up', reacted: true } as const
    const review = withDrafts({ unanswered: [write] })
    expect(
      after(review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Blocked', message: 'No' } })).review.refusedWrites,
    ).toEqual([])
  })
})

const submissionOf = (state: PullRequestReviewState, now: ReviewFacts) => {
  const standing = submissionStandingOf(state, now)
  return standing._tag === 'Ready' ? standing.submission : standing.block._tag
}

describe('submissionStandingOf', () => {
  const review = withDrafts({ comments: [kept] })

  it('sends a review with comments alone, but changes are requested in words', () => {
    expect(submissionOf(review, facts)).toMatchObject({ verdict: 'comment', body: '', expectedHeadSha: 'aaaa' })
    expect(submissionOf({ ...review, verdict: 'request-changes' }, facts)).toBe('SummaryMissing')
    expect(submissionOf(initialReviewState, facts)).toBe('SummaryMissing')
    expect(submissionOf({ ...initialReviewState, verdict: 'approve' }, facts)).toMatchObject({ verdict: 'approve', comments: [] })
  })

  it('sends nothing on a diff that is not read, or that no longer shows a commented line', () => {
    expect(submissionOf(review, { ...facts, diff: { _tag: 'Reading' } })).toBe('DiffReading')
    expect(submissionOf(review, { ...facts, diff: { _tag: 'Unreadable' } })).toBe('DiffUnreadable')
    expect(submissionOf(review, { ...facts, headSha: null })).toBe('CommitUnknown')
    expect(submissionOf(review, { ...facts, diff: { _tag: 'Read', files: [] } })).toBe('LinesMissing')
  })

  it('tells a comment on a file not loaded yet from one on a file no longer in this diff', () => {
    const later = { ...kept, anchor: { path: 'src/later.ts', start: null, end: { side: 'new' as const, line: 1 } } }
    const laterReview = withDrafts({ comments: [later] })
    expect(submissionOf(laterReview, { ...facts, filesTruncated: true })).toBe('LinesNotLoaded')
    expect(submissionOf(laterReview, { ...facts, filesTruncated: true, filesAtLimit: true })).toBe('FileNotListed')
    expect(submissionOf(laterReview, { ...facts, filesTruncated: false })).toBe('LinesMissing')
    expect(
      submissionOf(review, {
        ...facts,
        filesTruncated: true,
        diff: { _tag: 'Read', files: [makePullRequestFile({ path: 'src/queue.ts', patch: '@@ -1 +1 @@\n-other\n+other' })] },
      }),
    ).toBe('LinesMissing')
  })

  it('says a summary the forge would refuse is too long, and that nobody may review a locked pull request', () => {
    const long = withDrafts({ texts: [{ field: summary, text: 'x'.repeat(COMMENT_MAX_LENGTH + 1) }] })
    expect(submissionOf(long, facts)).toBe('SummaryTooLong')
    expect(submissionOf(review, { ...facts, verdicts: [] })).toBe('NoVerdict')
  })

  it('is kept back by a change to a kept comment, but not by one that reads the same nor by a new comment', () => {
    const editing = (text: string) => ({ ...review, drafts: { ...review.drafts, texts: [{ field: line, text }] } })
    expect(submissionOf(editing('Why open now?'), facts)).toBe('UnsavedEdit')
    expect(submissionOf(editing(''), facts)).toBe('UnsavedEdit')
    expect(submissionOf(editing(kept.body), facts)).toMatchObject({ comments: [{ body: kept.body }] })
    const elsewhere = { ...line, anchor: { ...anchor, end: { side: 'new', line: 1 } } } as const
    expect(submissionOf({ ...review, drafts: { ...review.drafts, texts: [{ field: elsewhere, text: 'New' }] } }, facts)).toMatchObject({ verdict: 'comment' })
  })

  it('falls back to a plain comment when the picked verdict is no longer offered', () => {
    expect(verdictInForce({ ...review, verdict: 'approve' }, ['comment'])).toBe('comment')
    expect(verdictInForce(review, [])).toBeNull()
  })

  it('remembers every shown commit when the window opens, and blocks another diff until reviewed or forgotten', () => {
    const approving = { ...initialReviewState, verdict: 'approve' as const, dialog: 'submit' as const }
    expect(submissionOf({ ...approving, shownShas: ['aaaa'] }, { ...facts, headSha: 'bbbb' })).toBe('OtherCommit')
    expect(submissionOf({ ...approving, shownShas: [] }, { ...facts, headSha: 'bbbb' })).toMatchObject({ verdict: 'approve' })

    const fromDetail = reviewAfter(initialReviewState, ReviewMessage.OpenedDialog({ dialog: 'submit' }), {
      ...facts,
      headSha: 'bbbb',
      shownHeadSha: 'aaaa',
      diffOnScreen: false,
      diff: { _tag: 'Read', files: [makePullRequestFile()] },
    })
    expect(fromDetail.review.shownShas).toEqual(['aaaa'])
    expect(fromDetail.asks).toEqual([])
    const reading = reviewAfter(initialReviewState, ReviewMessage.OpenedDialog({ dialog: 'submit' }), {
      ...facts,
      headSha: null,
      shownHeadSha: 'aaaa',
      diff: { _tag: 'Reading' },
    })
    expect(reading.review.shownShas).toEqual(['aaaa'])
    expect(reading.asks).toEqual([{ _tag: 'ReadDiff' }])
    const fromDiff = reviewAfter(initialReviewState, ReviewMessage.OpenedDialog({ dialog: 'submit' }), {
      ...facts,
      headSha: 'bbbb',
      shownHeadSha: 'bbbb',
      diffOnScreen: true,
    })
    expect(fromDiff.review.shownShas).toEqual(['bbbb'])
    expect(reviewAfter(fromDetail.review, ReviewMessage.ClickedReviewOtherCommit(), { ...facts, headSha: 'bbbb' }).review.shownShas).toEqual(['bbbb'])
    expect(reviewAfter(fromDetail.review, ReviewMessage.ClosedDialog(), facts).review.shownShas).toEqual([])
    expect(reviewAfter(fromDetail.review, ReviewMessage.ClosedDialog(), { ...facts, headSha: 'bbbb' }).review.shownShas).toEqual(['aaaa'])
    expect(
      reviewAfter(fromDetail.review, ReviewMessage.OpenedDialog({ dialog: 'submit' }), {
        ...facts,
        headSha: 'bbbb',
        shownHeadSha: 'bbbb',
        diffOnScreen: false,
      }).review.shownShas,
    ).toEqual(['aaaa', 'bbbb'])
    expect(
      reviewAfter(fromDetail.review, ReviewMessage.OpenedDialog({ dialog: 'submit' }), {
        ...facts,
        headSha: 'bbbb',
        shownHeadSha: 'bbbb',
        diffOnScreen: true,
      }).review.shownShas,
    ).toEqual(['bbbb'])
    expect(reviewAfter(fromDetail.review, ReviewMessage.OpenedDialog({ dialog: 'reviewers' }), facts).review.shownShas).toEqual(['aaaa'])
    expect(reviewAfter({ ...fromDetail.review, dialog: 'reviewers' }, ReviewMessage.ClosedDialog(), facts).review.shownShas).toEqual(['aaaa'])
    expect(reviewAfter(fromDetail.review, ReviewMessage.ClosedDialog(), { ...facts, headSha: 'aaaa' }).review.shownShas).toEqual([])
    expect(reviewAfter(fromDetail.review, ReviewMessage.ClosedDialog(), { ...facts, headSha: 'aaaa', diffOnScreen: true }).review.shownShas).toEqual([])
    expect(shownShasWithDiffOnScreen({ ...fromDetail.review, dialog: null }, true)).toEqual([])
    expect(shownShasWithDiffOnScreen(fromDetail.review, true)).toEqual(['aaaa'])
    const loaded = reviewAfter({ ...fromDetail.review, dialog: 'submit' as const, shownShas: ['aaaa'] }, ReviewMessage.ClickedLoadNewCommits(), {
      ...facts,
      headSha: 'bbbb',
      newestHeadSha: 'bbbb',
    })
    expect(loaded.review.shownShas).toEqual(['aaaa'])
    const closedLoad = reviewAfter({ ...fromDetail.review, dialog: null, shownShas: ['aaaa'] }, ReviewMessage.ClickedLoadNewCommits(), {
      ...facts,
      headSha: 'bbbb',
      newestHeadSha: 'bbbb',
    })
    expect(closedLoad.review.shownShas).toEqual(['aaaa'])
    expect(reviewAfter(fromDetail.review, ReviewMessage.ClickedSeeChanges(), facts).review.shownShas).toEqual([])
    expect(reviewAfter(fromDetail.review, ReviewMessage.ClickedGoToComment({ anchor }), facts).review.shownShas).toEqual([])
  })
})

describe('restored drafts', () => {
  it('brings back what was kept without replacing what was typed meanwhile', () => {
    const typed = withDrafts({ texts: [{ field: comment, text: 'new' }] })
    const drafts = {
      comments: [kept],
      texts: [
        { field: comment, text: 'old' },
        { field: summary, text: 'Nearly' },
      ],
      closedTexts: [],
      unanswered: [],
    }
    expect(after(typed, ReviewMessage.RestoredDrafts({ drafts, setAsideAs: null })).review).toEqual({
      ...initialReviewState,
      restored: true,
      kept: drafts,
      drafts: {
        comments: [kept],
        texts: [
          { field: summary, text: 'Nearly' },
          { field: comment, text: 'new' },
        ],
        closedTexts: [],
        unanswered: [],
      },
    })
  })
})

describe('the rest of a long thread', () => {
  const thread = makeReviewThread({ nextCommentsCursor: 'c1' })
  const later = makePullRequestComment({ id: 'later', body: 'It drains hourly.' })
  const more = ReviewMessage.ClickedMoreThreadComments({ threadId: thread.id, cursor: 'c1' })
  const read = ReviewMessage.SucceededReadThreadComments({
    threadId: thread.id,
    cursor: 'c1',
    output: { _tag: 'Found', page: { comments: [later], nextCommentsCursor: null } },
  })

  it('follows the comments already read', () => {
    expect(threadCommentsOf(thread, after(initialReviewState, more, read).review)).toEqual({ comments: [...thread.comments, later], nextCommentsCursor: null })
  })

  it('drops a page that lands after the conversation was read again', () => {
    const moved = makePullRequestActivity({ threads: [{ ...thread, nextCommentsCursor: 'c2' }] })
    const reread = afterActivityRead(after(initialReviewState, more).review, moved)
    expect(reread.asks).toEqual([{ _tag: 'ReadThreadComments', threadId: thread.id, cursor: 'c2' }])
    expect(after(reread.review, read)).toEqual({ review: reread.review, asks: [] })
  })

  it('goes with its thread, and once the first page holds it all', () => {
    const opened = after(initialReviewState, more, read).review
    expect(afterActivityRead(opened, makePullRequestActivity({ threads: [] }))).toEqual({ review: initialReviewState, asks: [] })
    const whole = makePullRequestActivity({ threads: [{ ...thread, nextCommentsCursor: null }] })
    expect(afterActivityRead(opened, whole)).toEqual({ review: initialReviewState, asks: [] })
  })
})

describe('the rule for the commits shown when the window opens, walked over every sequence of up to 6 steps', () => {
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  const C = 'c'.repeat(40)
  type Tab = 'summary' | 'files'

  interface Opening {
    readonly shown: string | null
    readonly diffOnScreen: boolean
    readonly fromSummary: boolean
    readonly reviewed: string | null
    readonly loaded: boolean
  }

  interface WalkState {
    readonly detail: string
    readonly diff: string | null
    readonly newest: string
    readonly tab: Tab
    readonly loadingNewCommits: boolean
    readonly pendingDiff: 'first' | 'load' | null
    readonly pushes: number
    readonly review: PullRequestReviewState
    readonly submitted: { readonly body: string; readonly comments: ReadonlyArray<{ readonly anchor: ReviewAnchor; readonly body: string }> }
    readonly opening: Opening | null
    readonly closedOnce: boolean
    readonly seenDiffInFilesSinceClose: boolean
    readonly needsVerdictPick: boolean
  }

  const lineAnchor: ReviewAnchor = { path: 'src/queue.ts', start: null, end: { side: 'new', line: 2 } }
  const lineField: ReviewField = { _tag: 'Line', anchor: lineAnchor, quote: '' }

  const factsOf = (state: WalkState): ReviewFacts => {
    const diffOnScreen = state.tab === 'files' && state.diff !== null
    const newCommits = state.diff === null ? 'none' : state.loadingNewCommits ? 'loading' : state.newest !== state.diff ? 'waiting' : 'none'
    return {
      headSha: state.diff,
      shownHeadSha: diffOnScreen ? state.diff : state.detail,
      newestHeadSha: state.newest,
      detailHeadSha: state.detail,
      detailReading: false,
      pullRequestOpen: true,
      dialogOpen: state.review.dialog !== null,
      loadingNewCommits: state.loadingNewCommits,
      viewerApproved: false,
      diffOnScreen,
      verdicts: ['comment', 'approve', 'request-changes'],
      diff: newCommits === 'loading' || state.diff === null ? { _tag: 'Reading' } : { _tag: 'Read', files: [makePullRequestFile()] },
      filesTruncated: false,
      filesAtLimit: false,
      newCommits,
    }
  }

  const settledNext = (next: WalkState): WalkState => {
    const settled = settleQuickApproval(next.review, factsOf(next))
    return settled === next.review ? next : { ...next, review: settled }
  }

  const stepsOf = (state: WalkState): ReadonlyArray<{ readonly name: string; readonly next: WalkState }> => {
    const facts = factsOf(state)
    const { review, opening } = state
    const open = review.dialog === 'submit'
    const steps: Array<{ readonly name: string; readonly next: WalkState }> = []

    if (!open) {
      const nextReview = reviewAfter(review, ReviewMessage.OpenedDialog({ dialog: 'submit' }), facts).review
      steps.push({
        name: 'open',
        next: {
          ...state,
          review: nextReview,
          pendingDiff: state.diff === null && state.pendingDiff === null ? 'first' : state.pendingDiff,
          opening: {
            shown: facts.shownHeadSha,
            diffOnScreen: facts.diffOnScreen,
            fromSummary: state.tab === 'summary',
            reviewed: null,
            loaded: false,
          },
        },
      })
    }
    if (open) {
      const nextReview = reviewAfter(review, ReviewMessage.ClosedDialog(), facts).review
      const diffShownAfterClose = state.tab === 'files' && state.diff !== null
      steps.push({
        name: 'close',
        next: {
          ...state,
          review: nextReview,
          opening: null,
          closedOnce: true,
          seenDiffInFilesSinceClose: diffShownAfterClose || state.seenDiffInFilesSinceClose,
        },
      })
    }
    if (state.pushes < 2) {
      steps.push({
        name: `push ${state.pushes === 0 ? 'B' : 'C'}`,
        next: settledNext({ ...state, newest: state.pushes === 0 ? B : C, pushes: state.pushes + 1 }),
      })
    }
    if (state.detail !== state.newest) {
      steps.push({ name: 'read detail', next: settledNext({ ...state, detail: state.newest }) })
    }
    if (state.pendingDiff !== null) {
      const diff = state.newest
      const diffOnScreen = state.tab === 'files'
      const nextReview = diffOnScreen && review.dialog !== 'submit' ? { ...review, shownShas: shownShasWithDiffOnScreen(review, true) } : review
      steps.push({
        name: 'diff arrives',
        next: settledNext({
          ...state,
          diff,
          loadingNewCommits: false,
          pendingDiff: null,
          review: nextReview,
          seenDiffInFilesSinceClose: state.seenDiffInFilesSinceClose || (state.closedOnce && diffOnScreen && nextReview.dialog !== 'submit'),
        }),
      })
    }
    if (state.tab !== 'summary' && !open) {
      steps.push({ name: 'go summary', next: { ...state, tab: 'summary', review: cancelQuickApprovalArmed(review) } })
    }
    if (state.tab !== 'files' && !open) {
      const shown = state.diff === null ? review : { ...review, shownShas: shownShasWithDiffOnScreen(review, true) }
      steps.push({
        name: 'go files',
        next: settledNext({
          ...state,
          tab: 'files',
          pendingDiff: state.diff === null && state.pendingDiff === null ? 'first' : state.pendingDiff,
          review: cancelQuickApprovalArmed(shown),
          seenDiffInFilesSinceClose: state.seenDiffInFilesSinceClose || (state.closedOnce && state.diff !== null),
        }),
      })
    }
    const approving = { ...review, verdict: 'approve' as const }
    const standing = submissionStandingOf(approving, facts)
    if (open && standing._tag === 'Blocked' && standing.block._tag === 'OtherCommit' && standing.block.newer === 'none') {
      steps.push({
        name: 'review the diff commit',
        next: {
          ...state,
          review: reviewAfter(review, ReviewMessage.ClickedReviewOtherCommit(), facts).review,
          opening: opening === null ? null : { ...opening, reviewed: facts.headSha },
        },
      })
    }
    if (facts.newCommits === 'waiting' && (open || state.tab === 'files')) {
      steps.push({
        name: 'load new commits',
        next: settledNext({
          ...state,
          loadingNewCommits: true,
          pendingDiff: 'load',
          review: reviewAfter(review, ReviewMessage.ClickedLoadNewCommits(), facts).review,
          opening: opening === null ? null : { ...opening, loaded: true },
        }),
      })
    }
    if (state.pendingDiff === 'load') {
      steps.push({ name: 'load fails', next: settledNext({ ...state, pendingDiff: null, loadingNewCommits: false }) })
    }
    const unansweredReview = unansweredWriteOf(review, 'summary')
    if (unansweredReview !== null && unansweredReview._tag === 'SubmitReview') {
      const nextReview = reviewAfter(review, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true }), facts).review
      const closes = open && nextReview.dialog !== 'submit'
      steps.push({
        name: 'it is there',
        next: {
          ...state,
          review: nextReview,
          ...(closes
            ? {
                opening: null,
                closedOnce: true,
                seenDiffInFilesSinceClose: state.seenDiffInFilesSinceClose || (state.tab === 'files' && state.diff !== null),
              }
            : null),
        },
      })
    }
    const settledReviewWrite = review.drafts.unanswered.find(write => write._tag === 'SubmitReview')
    if (settledReviewWrite !== undefined) {
      const match = matchesWrite(settledReviewWrite)
      const withoutWrite = review.drafts.unanswered.filter(write => write._tag !== 'SubmitReview')
      const changes: ReadonlyArray<{ readonly name: string; readonly change: { before: ReviewDrafts; after: ReviewDrafts } }> = [
        {
          name: 'the other panel says it is there',
          change: {
            before: review.drafts,
            after: {
              comments: review.drafts.comments.filter(comment => !match.comment(comment)),
              texts: review.drafts.texts.filter(text => !match.text(text)),
              closedTexts: [],
              unanswered: withoutWrite,
            },
          },
        },
        {
          name: 'the other panel says it is not there',
          change: { before: review.drafts, after: { ...review.drafts, unanswered: withoutWrite } },
        },
      ]
      for (const { name, change } of changes) {
        const nextReview = reviewAfter(review, ReviewMessage.ChangedKeptDrafts({ change }), facts).review
        const removed = !nextReview.drafts.unanswered.some(write => write._tag === 'SubmitReview')
        const pickedAway = removed && review.verdict !== null
        steps.push({
          name,
          next: {
            ...state,
            review: nextReview,
            needsVerdictPick: state.needsVerdictPick || pickedAway,
          },
        })
      }
    }
    const runningWrite = isTaskRunning(taskOf(review, 'summary')) ? review.drafts.unanswered.find(write => write._tag === 'SubmitReview') : undefined
    if (runningWrite !== undefined) {
      const acceptedReview = reviewAfter(
        review,
        ReviewMessage.SucceededWriteReview({ pullRequest: target, write: runningWrite, output: { _tag: 'Done' } }),
        facts,
      ).review
      const acceptedCloses = open && acceptedReview.dialog !== 'submit'
      steps.push(
        {
          name: 'send accepted',
          next: {
            ...state,
            review: acceptedReview,
            submitted: { body: runningWrite.body, comments: runningWrite.comments },
            needsVerdictPick: false,
            ...(acceptedCloses
              ? {
                  opening: null,
                  closedOnce: true,
                  seenDiffInFilesSinceClose: state.seenDiffInFilesSinceClose || (state.tab === 'files' && state.diff !== null),
                }
              : null),
          },
        },
        {
          name: 'send gets no answer',
          next: {
            ...state,
            review: reviewAfter(review, ReviewMessage.FailedWriteReview({ pullRequest: target, write: runningWrite, message: 'The connection closed' }), facts)
              .review,
            submitted: { body: runningWrite.body, comments: runningWrite.comments },
          },
        },
      )
    }
    if (
      !open &&
      review.dialog === null &&
      state.tab === 'summary' &&
      review.approvalArmedOn === null &&
      quickApprovalStandingOf(review, facts)._tag === 'Ready'
    ) {
      const pressed = reviewAfter(review, ReviewMessage.ClickedQuickApproval(), facts)
      if (pressed.review !== review) {
        steps.push({ name: 'press quick approve', next: { ...state, review: pressed.review } })
      }
    }
    if (!open && review.dialog === null && review.approvalArmedOn !== null) {
      if (!review.approvalConfirmable) {
        const guarded = reviewAfter(review, ReviewMessage.QuickApprovalCanConfirm({ commit: review.approvalArmedOn }), facts)
        if (guarded.review !== review) {
          steps.push({ name: 'quick approval guard passes', next: { ...state, review: guarded.review } })
        }
      }
      const pressed = reviewAfter(review, ReviewMessage.ClickedQuickApproval(), facts)
      const sentApproval = pressed.asks.find(ask => ask._tag === 'Write' && ask.write._tag === 'SubmitReview')
      if (sentApproval !== undefined && sentApproval._tag === 'Write' && sentApproval.write._tag === 'SubmitReview') {
        const sentWrite = sentApproval.write
        if (
          sentWrite.expectedHeadSha !== facts.detailHeadSha ||
          sentWrite.expectedHeadSha !== review.approvalArmedOn ||
          sentWrite.verdict !== 'approve' ||
          sentWrite.body !== '' ||
          sentWrite.comments.length !== 0
        ) {
          throw new Error('Quick approval sent to another commit than the one the first press showed')
        }
      }
      if (pressed.review !== review) {
        steps.push({
          name: 'press quick approve again',
          next: {
            ...state,
            review: pressed.review,
            submitted: sentApproval === undefined ? state.submitted : { body: '', comments: [] },
          },
        })
      }
    }
    if (state.needsVerdictPick) {
      if (open && review.verdict !== 'approve') {
        steps.push({
          name: 'pick approve',
          next: {
            ...state,
            review: reviewAfter(review, ReviewMessage.PickedVerdict({ verdict: 'approve' }), facts).review,
            needsVerdictPick: false,
          },
        })
      }
      if (
        !open &&
        state.tab === 'files' &&
        !review.drafts.comments.some(
          comment =>
            comment.anchor.path === lineAnchor.path && comment.anchor.end.side === lineAnchor.end.side && comment.anchor.end.line === lineAnchor.end.line,
        )
      ) {
        const typed = reviewAfter(review, ReviewMessage.TypedText({ field: lineField, text: 'Why open?' }), facts).review
        steps.push({
          name: 'write a comment',
          next: {
            ...state,
            review: reviewAfter(typed, ReviewMessage.SubmittedField({ field: lineField }), facts).review,
          },
        })
      }
    }
    return steps
  }

  const check = (state: WalkState, sequence: ReadonlyArray<string>) => {
    const facts = factsOf(state)
    if (
      state.review.approvalArmedOn !== null &&
      (state.review.approvalArmedOn !== facts.detailHeadSha || quickApprovalStandingOf(state.review, facts)._tag !== 'Ready')
    ) {
      throw new Error(`Confirmation stayed armed after the commit changed or a block appeared after ${sequence.join(' > ')}`)
    }
    if (state.review.approvalSentOn !== null) {
      const sent = state.review.drafts.unanswered.find(write => write._tag === 'SubmitReview')
      if (sent !== undefined && sent.expectedHeadSha !== state.review.approvalSentOn) {
        throw new Error(`Quick approval sent to another commit than it was armed on after ${sequence.join(' > ')}`)
      }
    }
    const failed = taskOf(state.review, 'summary')?.failure ?? null
    if (failed !== null) {
      if (state.submitted.body !== '' && !state.review.drafts.texts.some(({ field, text }) => field._tag === 'Summary' && text === state.submitted.body)) {
        throw new Error(`A refused review lost its summary after ${sequence.join(' > ')}`)
      }
      for (const comment of state.submitted.comments) {
        if (!state.review.drafts.comments.some(({ anchor, body }) => reviewAnchorKey(anchor) === reviewAnchorKey(comment.anchor) && body === comment.body)) {
          throw new Error(`A refused review lost a comment after ${sequence.join(' > ')}`)
        }
      }
    }
    const submitted = reviewAfter(state.review, ReviewMessage.SubmittedField({ field: summary }), facts)
    const sendsReview = submitted.asks.some(ask => ask._tag === 'Write' && ask.write._tag === 'SubmitReview')
    if (state.needsVerdictPick) {
      const standing = submissionStandingOf(state.review, facts)
      if (standing._tag === 'Ready' || sendsReview) {
        throw new Error(`Review sent without picking a verdict again after ${sequence.join(' > ')}`)
      }
    }
    if (state.review.drafts.unanswered.some(write => write._tag === 'SubmitReview') && sendsReview) {
      throw new Error(`Review sent again while unanswered after ${sequence.join(' > ')}`)
    }
    if (isTaskRunning(taskOf(state.review, 'summary')) && !state.review.drafts.unanswered.some(write => write._tag === 'SubmitReview')) {
      throw new Error(`Running send forgotten after ${sequence.join(' > ')}`)
    }
    if (state.review.dialog !== 'submit') {
      return
    }
    const opening = state.opening
    if (opening === null) {
      throw new Error(`open window without an opening: ${sequence.join(' > ')}`)
    }
    const approving = { ...state.review, verdict: 'approve' as const }
    const standing = submissionStandingOf(approving, facts)
    const answerPending = (review: PullRequestReviewState): PullRequestReviewState =>
      unansweredWriteOf(review, 'summary') === null
        ? review
        : reviewAfter(review, ReviewMessage.ToldWhetherSent({ taskKey: 'summary', sent: true }), facts).review
    if (standing._tag === 'Ready') {
      const allowed =
        standing.submission.expectedHeadSha === facts.headSha &&
        (facts.headSha === opening.shown || opening.reviewed === facts.headSha || opening.loaded || opening.diffOnScreen)
      if (!allowed) {
        throw new Error(`Ready did not follow the rule for ${sequence.join(' > ')}; diff=${String(facts.headSha)} shown=${opening.shown}`)
      }
    }
    if (standing._tag === 'Blocked' && standing.block._tag === 'OtherCommit') {
      const { block } = standing
      if (block.newer === 'none') {
        const reviewed = submissionStandingOf(
          { ...answerPending(reviewAfter(approving, ReviewMessage.ClickedReviewOtherCommit(), facts).review), verdict: 'approve' as const },
          facts,
        )
        if (reviewed._tag !== 'Ready' || reviewed.submission.expectedHeadSha !== facts.headSha) {
          throw new Error(`Review did not lead to Ready for ${sequence.join(' > ')}`)
        }
        const see = reviewAfter(approving, ReviewMessage.ClickedSeeChanges(), facts)
        const filesFacts = { ...facts, diffOnScreen: true, shownHeadSha: facts.headSha }
        const shown = { ...see.review, shownShas: shownShasWithDiffOnScreen(see.review, true) }
        const reopened = reviewAfter(shown, ReviewMessage.OpenedDialog({ dialog: 'submit' }), filesFacts).review
        const afterSee = submissionStandingOf({ ...answerPending(reopened), verdict: 'approve' as const }, filesFacts)
        if (afterSee._tag !== 'Ready') {
          throw new Error(`See the changes did not lead to the diff for ${sequence.join(' > ')}`)
        }
      } else if (facts.newCommits !== 'waiting') {
        throw new Error(`${block.newer} without waiting new commits for ${sequence.join(' > ')}`)
      }
    }
    if (
      opening.fromSummary &&
      facts.headSha !== null &&
      facts.shownHeadSha === facts.headSha &&
      state.seenDiffInFilesSinceClose &&
      standing._tag === 'Blocked' &&
      standing.block._tag === 'OtherCommit' &&
      standing.block.newer === 'none'
    ) {
      throw new Error(`OtherCommit after the diff was shown in Files: ${sequence.join(' > ')}`)
    }
  }

  it('keeps every promise of Ready, OtherCommit, the two buttons and Files changed after closing', () => {
    let walked = 0
    const walk = (state: WalkState, depth: number, sequence: ReadonlyArray<string>) => {
      if (depth === 6) {
        return
      }
      for (const { name, next } of stepsOf(state)) {
        walked++
        const nextSequence = [...sequence, name]
        check(next, nextSequence)
        walk(next, depth + 1, nextSequence)
      }
    }
    const unansweredReview = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: A } as const
    const unansweredDrafts: ReviewDrafts = { ...noReviewDrafts, unanswered: [unansweredReview] }
    const pickedWrite = { _tag: 'SubmitReview', verdict: 'approve', body: 'Ship it.', comments: [], expectedHeadSha: A } as const
    const pickedDrafts: ReviewDrafts = {
      ...noReviewDrafts,
      texts: [{ field: summary, text: 'Ship it.' }],
      closedTexts: [],
      unanswered: [pickedWrite],
    }
    const pickedReview = { ...initialReviewState, drafts: pickedDrafts, kept: pickedDrafts, verdict: 'approve' as const }
    const initialStates: ReadonlyArray<{ readonly diff: string | null; readonly review: PullRequestReviewState }> = [
      { diff: null, review: initialReviewState },
      { diff: null, review: { ...initialReviewState, drafts: unansweredDrafts } },
      { diff: A, review: pickedReview },
      { diff: A, review: { ...pickedReview, tasks: [{ key: 'summary', failure: null }] } },
    ]
    for (const { diff, review } of initialStates) {
      walk(
        {
          detail: A,
          diff,
          newest: A,
          tab: 'summary',
          loadingNewCommits: false,
          pendingDiff: null,
          pushes: 0,
          review,
          submitted: submittedOf(review),
          opening: null,
          closedOnce: false,
          seenDiffInFilesSinceClose: false,
          needsVerdictPick: false,
        },
        0,
        [],
      )
    }
    expect(walked).toBe(101_365)
  })
})

const dragNewRef = (line: number) => ({ side: 'new' as const, line })
const dragOldRef = (line: number) => ({ side: 'old' as const, line })

describe('reviewAfter: choosing several lines and choosing lines from the box', () => {
  const manyPatch = [
    '@@ -1,4 +1,4 @@',
    ' line one',
    '-line two',
    '+line two b',
    ' line three',
    ' line four',
    '@@ -20,3 +20,3 @@',
    ' line twenty',
    '-line twenty-one',
    '+line twenty-one b',
    ' line twenty-two',
  ].join('\n')
  const manyPath = 'src/many.ts'
  const manyFacts: ReviewFacts = { ...facts, diff: { _tag: 'Read', files: [makePullRequestFile({ path: manyPath, patch: manyPatch })] } }
  const afterMany = (review: PullRequestReviewState, ...messages: ReadonlyArray<ReviewMessage>) => {
    let step: ReviewStep = { review, asks: [] }
    for (const message of messages) {
      step = reviewAfter(step.review, message, manyFacts)
    }
    return step
  }
  const start = (ref: ReturnType<typeof dragNewRef> | ReturnType<typeof dragOldRef>) => ReviewMessage.StartedLineDrag({ path: manyPath, ref })

  it('remembers the pressed line, moves it only when the line changes, and opens the range in document order on release', () => {
    const pressed = afterMany(initialReviewState, start(dragNewRef(2)))
    expect(pressed.review.choosing).toEqual({ path: manyPath, from: dragNewRef(2), to: dragNewRef(2) })
    expect(pressed.review.drafts).toEqual(noReviewDrafts)
    expect(subscriptionKeyOf(pressed.review)).toBe(subscriptionKeyOf(initialReviewState))

    const moved = afterMany(pressed.review, ReviewMessage.MovedLineDrag({ ref: dragNewRef(4) }))
    expect(moved.review.choosing?.to).toEqual(dragNewRef(4))
    expect(afterMany(moved.review, ReviewMessage.MovedLineDrag({ ref: dragNewRef(4) })).review).toBe(moved.review)

    const down = afterMany(moved.review, ReviewMessage.ReleasedLineDrag({ to: dragNewRef(4), overPressedButton: false }))
    expect(down.review.choosing).toBeNull()
    const field = down.review.drafts.texts[0]?.field
    expect(field).toMatchObject({ _tag: 'Line', anchor: { path: manyPath, start: dragNewRef(2), end: dragNewRef(4) } })
    expect(down.asks).toEqual([{ _tag: 'FocusField', field }])
    expect(JSON.stringify(down.review.drafts)).not.toContain('choosing')

    const up = afterMany(
      pressed.review,
      ReviewMessage.MovedLineDrag({ ref: dragOldRef(2) }),
      ReviewMessage.ReleasedLineDrag({ to: dragOldRef(2), overPressedButton: false }),
    )
    expect(up.review.drafts.texts[0]?.field).toMatchObject({ _tag: 'Line', anchor: { path: manyPath, start: dragOldRef(2), end: dragNewRef(2) } })
    expect(up.review.choosing).toBeNull()
  })

  it('clamps a drag to the pressed line’s hunk at both edges when the pointer reaches another hunk', () => {
    const down = afterMany(initialReviewState, start(dragNewRef(2)), ReviewMessage.MovedLineDrag({ ref: dragNewRef(21) }))
    expect(down.review.choosing?.to).toEqual(dragNewRef(4))
    const releasedDown = afterMany(down.review, ReviewMessage.ReleasedLineDrag({ to: dragNewRef(21), overPressedButton: false }))
    expect(releasedDown.review.drafts.texts[0]?.field).toMatchObject({ anchor: { path: manyPath, start: dragNewRef(2), end: dragNewRef(4) } })

    const up = afterMany(initialReviewState, start(dragNewRef(21)), ReviewMessage.MovedLineDrag({ ref: dragNewRef(2) }))
    expect(up.review.choosing?.to).toEqual(dragNewRef(20))
    const releasedUp = afterMany(up.review, ReviewMessage.ReleasedLineDrag({ to: dragNewRef(2), overPressedButton: false }))
    expect(releasedUp.review.drafts.texts[0]?.field).toMatchObject({ anchor: { path: manyPath, start: dragNewRef(20), end: dragNewRef(21) } })
  })

  it('cancels without opening anything, and opens nothing when released over the pressed button', () => {
    const pressed = afterMany(initialReviewState, start(dragNewRef(2)))
    const cancelled = afterMany(pressed.review, ReviewMessage.CancelledLineDrag())
    expect(cancelled.review.choosing).toBeNull()
    expect(cancelled.review.drafts).toEqual(noReviewDrafts)
    expect(cancelled.asks).toEqual([])
    expect(afterMany(cancelled.review, ReviewMessage.MovedLineDrag({ ref: dragNewRef(4) })).review).toBe(cancelled.review)

    const dropped = afterMany(pressed.review, ReviewMessage.ReleasedLineDrag({ to: dragNewRef(2), overPressedButton: true }))
    expect(dropped.review.choosing).toBeNull()
    expect(dropped.review.drafts).toEqual(noReviewDrafts)
    expect(dropped.asks).toEqual([])
  })

  it('opens the text already typed on the same range, or the kept comment on it, without losing either', () => {
    const range = { path: manyPath, start: dragNewRef(2), end: dragNewRef(4) }
    const openField: ReviewField = { _tag: 'Line', anchor: range, quote: '' }
    const open = afterMany(
      initialReviewState,
      ReviewMessage.OpenedField({ field: openField, text: '' }),
      ReviewMessage.TypedText({ field: openField, text: 'Typed here' }),
    )
    const reopened = afterMany(
      open.review,
      start(dragNewRef(4)),
      ReviewMessage.MovedLineDrag({ ref: dragNewRef(2) }),
      ReviewMessage.ReleasedLineDrag({ to: dragNewRef(2), overPressedButton: false }),
    )
    expect(fieldTextOf(reopened.review, openField)).toBe('Typed here')
    expect(reopened.review.drafts.texts.filter(entry => entry.field._tag === 'Line')).toHaveLength(1)
    expect(reopened.asks).toEqual([{ _tag: 'FocusField', field: expect.objectContaining({ _tag: 'Line', anchor: range }) }])

    const keptOnRange: KeptComment = { anchor: range, quote: '', body: 'Saved remark' }
    const withKept = withDrafts({ comments: [keptOnRange] })
    const openedFromKept = afterMany(withKept, start(dragNewRef(2)), ReviewMessage.ReleasedLineDrag({ to: dragNewRef(4), overPressedButton: false }))
    expect(fieldTextOf(openedFromKept.review, openField)).toBe('Saved remark')
    expect(openedFromKept.review.drafts.comments).toEqual([keptOnRange])
  })

  it('turns Choose lines on, off, cancels it, and clears it when the box stretches', () => {
    const single: ReviewField = { _tag: 'Line', anchor: { path: manyPath, start: null, end: dragNewRef(2) }, quote: '' }
    const range = { path: manyPath, start: dragNewRef(2), end: dragNewRef(4) }
    const opened = afterMany(
      initialReviewState,
      ReviewMessage.OpenedField({ field: single, text: '' }),
      ReviewMessage.TypedText({ field: single, text: 'Keep me' }),
    )
    const on = afterMany(opened.review, ReviewMessage.ToggledChooseLines({ field: single }))
    expect(on.review.choosingLines).toEqual({ fieldKey: reviewFieldKey(single), path: manyPath })
    expect(afterMany(on.review, ReviewMessage.ToggledChooseLines({ field: single })).review.choosingLines).toBeNull()
    expect(afterMany(on.review, ReviewMessage.CancelledChooseLines()).review.choosingLines).toBeNull()

    const stretched = afterMany(on.review, ReviewMessage.StretchedLines({ from: single.anchor, to: range, quote: '' }))
    expect(stretched.review.choosingLines).toBeNull()
    expect(fieldTextOf(stretched.review, { _tag: 'Line', anchor: range, quote: '' })).toBe('Keep me')
    expect(stretched.asks).toEqual([{ _tag: 'FocusField', field: { _tag: 'Line', anchor: range, quote: '' } }])
  })

  it('clears Choose lines once its open field leaves the drafts through another panel', () => {
    const single: ReviewField = { _tag: 'Line', anchor: { path: manyPath, start: null, end: dragNewRef(2) }, quote: '' }
    const opened = afterMany(
      initialReviewState,
      ReviewMessage.OpenedField({ field: single, text: '' }),
      ReviewMessage.TypedText({ field: single, text: 'Keep me' }),
    )
    const on = afterMany(opened.review, ReviewMessage.ToggledChooseLines({ field: single }))
    expect(on.review.choosingLines).toEqual({ fieldKey: reviewFieldKey(single), path: manyPath })
    const removed = afterMany(on.review, ReviewMessage.ChangedKeptDrafts({ change: { before: opened.review.drafts, after: noReviewDrafts } }))
    expect(removed.review.choosingLines).toBeNull()
    expect(removed.review.drafts.texts).toEqual([])
  })
})

describe('writing modes follow the text and the dialog', () => {
  it('returns to Write when a send succeeds after Preview was pressed while it was sending', () => {
    const write = { _tag: 'Comment', body: 'Hello' } as const
    const starting = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: comment, text: '' }),
      ReviewMessage.TypedText({ field: comment, text: 'Hello' }),
      ReviewMessage.SubmittedField({ field: comment }),
    )
    expect(isTaskRunning(taskOf(starting.review, 'comment'))).toBe(true)
    const previewing = after(starting.review, ReviewMessage.SelectedWritingMode({ field: comment, mode: 'preview', focusTextarea: false }))
    expect(writingModeOf(previewing.review.writing, reviewFieldKey(comment))).toBe('preview')
    const sent = after(previewing.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }))
    expect(fieldTextOf(sent.review, comment)).toBeNull()
    expect(writingModeOf(sent.review.writing, reviewFieldKey(comment))).toBe('write')
  })

  it('returns to Write when another panel removes the field text', () => {
    const previewing = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: comment, text: '' }),
      ReviewMessage.TypedText({ field: comment, text: 'Hello' }),
      ReviewMessage.SelectedWritingMode({ field: comment, mode: 'preview', focusTextarea: false }),
    )
    const otherPanel = after(
      previewing.review,
      ReviewMessage.ChangedKeptDrafts({
        change: { before: previewing.review.drafts, after: noReviewDrafts },
      }),
    )
    expect(fieldTextOf(otherPanel.review, comment)).toBeNull()
    expect(writingModeOf(otherPanel.review.writing, reviewFieldKey(comment))).toBe('write')
  })

  it('keeps Preview and the text when a send fails while Preview is shown', () => {
    const write = { _tag: 'Comment', body: 'Hello' } as const
    const previewing = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: comment, text: '' }),
      ReviewMessage.TypedText({ field: comment, text: 'Hello' }),
      ReviewMessage.SelectedWritingMode({ field: comment, mode: 'preview', focusTextarea: false }),
    )
    const starting = after(previewing.review, ReviewMessage.SubmittedField({ field: comment }))
    expect(isTaskRunning(taskOf(starting.review, 'comment'))).toBe(true)
    expect(writingModeOf(starting.review.writing, reviewFieldKey(comment))).toBe('preview')
    const failed = after(starting.review, ReviewMessage.FailedWriteReview({ pullRequest: target, write, message: 'answer lost' }))
    expect(fieldTextOf(failed.review, comment)).toBe('Hello')
    expect(writingModeOf(failed.review.writing, reviewFieldKey(comment))).toBe('preview')

    const refused = after(starting.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Blocked', message: 'not now' } }))
    expect(fieldTextOf(refused.review, comment)).toBe('Hello')
    expect(writingModeOf(refused.review.writing, reviewFieldKey(comment))).toBe('preview')
  })

  it('submits from Preview and returns to Write, empty, on a successful answer', () => {
    const write = { _tag: 'Comment', body: 'Hello' } as const
    const previewing = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: comment, text: '' }),
      ReviewMessage.TypedText({ field: comment, text: 'Hello' }),
      ReviewMessage.SelectedWritingMode({ field: comment, mode: 'preview', focusTextarea: false }),
    )
    const starting = after(previewing.review, ReviewMessage.SubmittedField({ field: comment }))
    expect(writingModeOf(starting.review.writing, reviewFieldKey(comment))).toBe('preview')
    const sent = after(starting.review, ReviewMessage.SucceededWriteReview({ pullRequest: target, write, output: { _tag: 'Done' } }))
    expect(fieldTextOf(sent.review, comment)).toBeNull()
    expect(writingModeOf(sent.review.writing, reviewFieldKey(comment))).toBe('write')
  })

  it('keeps Preview when a submit from Preview is refused before sending', () => {
    const emptyPreview = after(
      initialReviewState,
      ReviewMessage.OpenedField({ field: comment, text: '' }),
      ReviewMessage.SelectedWritingMode({ field: comment, mode: 'preview', focusTextarea: false }),
    )
    const emptySubmitted = after(emptyPreview.review, ReviewMessage.SubmittedField({ field: comment }))
    expect(isTaskRunning(taskOf(emptySubmitted.review, 'comment'))).toBe(false)
    expect(writingModeOf(emptySubmitted.review.writing, reviewFieldKey(comment))).toBe('preview')

    const summaryPreview = after(
      initialReviewState,
      ReviewMessage.OpenedDialog({ dialog: 'submit' }),
      ReviewMessage.OpenedField({ field: summary, text: '' }),
      ReviewMessage.TypedText({ field: summary, text: 'Notes' }),
      ReviewMessage.SelectedWritingMode({ field: summary, mode: 'preview', focusTextarea: false }),
    )
    const blocked = reviewAfter(summaryPreview.review, ReviewMessage.SubmittedField({ field: summary }), { ...facts, verdicts: [] })
    expect(isTaskRunning(taskOf(blocked.review, 'summary'))).toBe(false)
    expect(fieldTextOf(blocked.review, summary)).toBe('Notes')
    expect(writingModeOf(blocked.review.writing, reviewFieldKey(summary))).toBe('preview')
  })

  it('forgets the Summary mode when the Submit review window closes and opens again', () => {
    const previewing = after(
      initialReviewState,
      ReviewMessage.OpenedDialog({ dialog: 'submit' }),
      ReviewMessage.OpenedField({ field: summary, text: '' }),
      ReviewMessage.TypedText({ field: summary, text: 'Notes' }),
      ReviewMessage.SelectedWritingMode({ field: summary, mode: 'preview', focusTextarea: false }),
    )
    expect(writingModeOf(previewing.review.writing, reviewFieldKey(summary))).toBe('preview')
    const closed = after(previewing.review, ReviewMessage.ClosedDialog())
    expect(fieldTextOf(closed.review, summary)).toBe('Notes')
    expect(writingModeOf(closed.review.writing, reviewFieldKey(summary))).toBe('write')
    const reopened = after(closed.review, ReviewMessage.OpenedDialog({ dialog: 'submit' }))
    expect(writingModeOf(reopened.review.writing, reviewFieldKey(summary))).toBe('write')
  })
})

const waitAskOf = (step: { readonly asks: ReadonlyArray<ReviewAsk> }) => {
  const ask = step.asks.find(each => each._tag === 'WaitWritingCompletion')
  if (ask === undefined || ask._tag !== 'WaitWritingCompletion') {
    throw new Error('expected WaitWritingCompletion')
  }
  return ask
}
const findAskOf = (step: { readonly asks: ReadonlyArray<ReviewAsk> }) => {
  const ask = step.asks.find(each => each._tag === 'FindWritingCompletion')
  if (ask === undefined || ask._tag !== 'FindWritingCompletion') {
    throw new Error('expected FindWritingCompletion')
  }
  return ask
}

describe('reviewAfter: writing completion requests and other windows', () => {
  it('keeps request ids unique when the field state is dropped and accepts only the matching request’s answer', () => {
    const first = reviewAfter(initialReviewState, ReviewMessage.TypedText({ field: comment, text: '@gr', localPeople: [] }), facts)
    const firstWait = waitAskOf(first)
    expect(firstWait.request).toEqual({ id: 1, kind: 'mention', query: 'gr' })
    const cleared = reviewAfter(first.review, ReviewMessage.TypedText({ field: comment, text: '', localPeople: [] }), facts)
    expect(fieldTextOf(cleared.review, comment)).toBe('')
    const second = reviewAfter(cleared.review, ReviewMessage.TypedText({ field: comment, text: '@gr', localPeople: [] }), facts)
    const secondWait = waitAskOf(second)
    expect(secondWait.request.id).toBe(2)

    const staleReady = reviewAfter(second.review, ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request: firstWait.request }), facts)
    expect(staleReady.review.writing).toBe(second.review.writing)
    expect(staleReady.asks).toEqual([])

    const ready = reviewAfter(second.review, ReviewMessage.WritingCompletionReady({ fieldKey: 'comment', request: secondWait.request }), facts)
    expect(findAskOf(ready).request).toEqual(secondWait.request)
    const completion = { _tag: 'Mention' as const, candidates: [{ login: 'grace', name: null }], truncated: false }
    const wrongQuery = reviewAfter(
      ready.review,
      ReviewMessage.WritingCompletionFound({
        fieldKey: 'comment',
        request: { ...secondWait.request, query: 'other' },
        completion,
      }),
      facts,
    )
    expect(wrongQuery.review.writing).toBe(ready.review.writing)
    const answered = reviewAfter(ready.review, ReviewMessage.WritingCompletionFound({ fieldKey: 'comment', request: secondWait.request, completion }), facts)
    expect(writingFieldOf(answered.review.writing, 'comment').answers).toEqual([
      { _tag: 'Mention', query: 'gr', candidates: [{ login: 'grace', name: null }], truncated: false },
    ])
  })

  it('closes the list and drops the wait when another window changes the text, while own typing keeps it', () => {
    const typed = reviewAfter(initialReviewState, ReviewMessage.TypedText({ field: comment, text: '@gr', localPeople: [] }), facts)
    const before = typed.review.drafts
    const afterDraft: ReviewDrafts = { ...noReviewDrafts, texts: [{ field: comment, text: 'hello @gr world' }] }
    const external = reviewAfter(typed.review, ReviewMessage.ChangedKeptDrafts({ change: { before, after: afterDraft } }), facts)
    expect(fieldTextOf(external.review, comment)).toBe('hello @gr world')
    expect(writingFieldOf(external.review.writing, 'comment')).toMatchObject({ completion: null, wait: null, queued: null })

    const own = reviewAfter(typed.review, ReviewMessage.TypedText({ field: comment, text: '@grx', localPeople: [] }), facts)
    expect(fieldTextOf(own.review, comment)).toBe('@grx')
    expect(writingFieldOf(own.review.writing, 'comment').completion).not.toBeNull()
  })
})
