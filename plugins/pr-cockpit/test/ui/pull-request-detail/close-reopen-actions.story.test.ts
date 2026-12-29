import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import type { PullRequestCheck } from '../../../src/domain/pull-request-checks.ts'
import { makePullRequestCheck, makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import type { LinkedThread } from '../../../src/domain/thread-pull-request-link.ts'
import { failingChecksOf, fixChecksPrompt, threadHandoffEvents } from '../../../src/ui/pull-request-actions/thread-handoff.ts'
import { PullRequestDetailUnreadable } from '../../../src/ui/queries/get-pull-request-detail.ts'
import { makeFoundChecksPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  RunPullRequestAction,
  WritePullRequestReview,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { reviewing } from '../../../src/ui/pull-request-review/review-context.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const head = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'
const green = makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: head })
const close = PullRequestAction.cases.close.make({})
const commentWrite = { _tag: 'Comment', body: 'Ship it.' } as const
const commentFor = (body: string) => ({ _tag: 'Comment', body }) as const

const reads = [
  ReadPullRequestDetail.make({ pullRequest: target }),
  ReadPullRequestChecks.make({ pullRequest: target }),
  ReadPullRequestLinkedThreads.make({ pullRequest: target }),
  ReadPullRequestActivity.make({ pullRequest: target }),
] as const

const storyWith = (
  detail: PullRequestDetail = green,
  checks: ReadonlyArray<PullRequestCheck> = [makePullRequestCheck()],
  linkedThreads: ReadonlyArray<LinkedThread> = [],
) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, {
      detail: makeFoundDetailPage(detail),
      checks: makeFoundChecksPage(checks, detail.headSha),
      linkedThreads,
    })
  })

type StoryScene = Effect.Success<ReturnType<typeof storyWith>>

const otherDetail = makePullRequestDetail({ number: 8, title: 'Another pull request', headSha: head })
const moveToOther = (s: StoryScene) => {
  s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
  return settleDetailReads(s, {
    detail: makeFoundDetailPage(otherDetail),
    checks: makeFoundChecksPage([makePullRequestCheck()], head),
    linkedThreads: [],
  })
}

const closeAction = PullRequestAction.cases.close.make({})
const readyAction = PullRequestAction.cases.ready.make({})

describe('close or reopen with a comment', () => {
  it.effect('sends the comment first, starts close only after it is accepted, then reads everything again', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }),
        }),
      ).expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite }))
      expect(s.model.review.closeReopen).toEqual({ _tag: 'Commenting', action: 'close', pullRequest: target })
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)

      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: commentWrite, output: { _tag: 'Done' } })),
      ).expectExact(RunPullRequestAction.make({ pullRequest: target, action: close }))
      expect(s.model.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', commentPosted: true })
      expect(s.model.review.drafts.texts).toEqual([])

      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: close, output: { _tag: 'Done' } }),
      )
      expect(s.model.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', commentPosted: true, awaitingRead: true })
      expect(s.model.action).toEqual({ running: null, outcome: null, lastAction: null })
      for (const command of reads) {
        expect(
          s.pending.some(entry => entry.command.name === command.name),
          command.name,
        ).toBe(true)
      }
      settleDetailReads(s, { detail: makeFoundDetailPage({ ...green, state: 'closed' }), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
      expect(s.model.review.closeReopen).toBeNull()
    }),
  )

  it.effect('does not start ready or merge while a close is being written or runs, and a second press does nothing', () =>
    Effect.gen(function* () {
      const s = yield* storyWith(makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: head, isDraft: true }))
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }),
        }),
      ).expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite }))
      const pendingWhileCommenting = s.pending.length
      s.send(PullRequestDetailPanelMessage.ClickedReadyForReview())
      expect(s.pending.length).toBe(pendingWhileCommenting)
      s.send(PullRequestDetailPanelMessage.ClickedMerge())
      expect(s.pending.length).toBe(pendingWhileCommenting)
      expect(s.model.mergeDialog).toBeNull()
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }),
        }),
      )
      expect(s.pending.length).toBe(pendingWhileCommenting)

      s.resolve(WritePullRequestReview, reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: commentWrite, output: { _tag: 'Done' } })))
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(true)
      const pendingWhileActing = s.pending.length
      s.send(PullRequestDetailPanelMessage.ClickedReadyForReview())
      expect(s.pending.length).toBe(pendingWhileActing)
      s.send(PullRequestDetailPanelMessage.ClickedMerge())
      expect(s.pending.length).toBe(pendingWhileActing)
      expect(s.model.mergeDialog).toBeNull()
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
        }),
      )
      expect(s.pending.length).toBe(pendingWhileActing)

      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: close, output: { _tag: 'Done' } }),
      )
      settleDetailReads(s, { detail: makeFoundDetailPage({ ...green, state: 'closed' }), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
    }),
  )

  it.effect('drops the close when the panel moved to another pull request while the comment was being sent', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }),
        }),
      ).expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite }))

      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: {} }))
      expect(s.model.target).toBeNull()
      expect(s.model.review.closeReopen).toBeNull()
      s.send(
        PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({
          params: writePullRequestPanelParams(otherTarget),
        }),
      )
      expect(s.model.target?.number).toBe(8)
      expect(s.model.review.closeReopen).toBeNull()
      s.resolve(WritePullRequestReview, reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: commentWrite, output: { _tag: 'Done' } })))
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
      settleDetailReads(s, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
    }),
  )

  it.effect('reports a failed close after a comment and retries only the close', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }),
        }),
      )
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: commentWrite, output: { _tag: 'Done' } })),
      ).expectExact(RunPullRequestAction.make({ pullRequest: target, action: close }))

      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action: close,
          output: { _tag: 'Blocked', message: 'The pull request is locked.' },
        }),
      )
      expect(s.model.review.closeReopen).toEqual({
        _tag: 'Failed',
        action: 'close',
        pullRequest: target,
        commentPosted: true,
        message: 'The pull request is locked.',
      })

      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
        }),
      )
      expect(s.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toHaveLength(1)
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/WritePullRequestReview')).toBe(false)
      expect(s.model.review.closeReopen).toMatchObject({ _tag: 'Acting', commentPosted: true, failure: 'The pull request is locked.' })
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: close, output: { _tag: 'Done' } }),
      )
      settleDetailReads(s, { detail: makeFoundDetailPage({ ...green, state: 'closed' }), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
    }),
  )

  it.effect('drops a close action whose pull request is no longer the one the panel shows', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: otherTarget, comment: 'Ship it.' }),
        }),
      ).expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite }))
      s.resolve(WritePullRequestReview, reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: commentWrite, output: { _tag: 'Done' } })))
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
      expect(s.model.review.closeReopen).toEqual({ _tag: 'Commenting', action: 'close', pullRequest: otherTarget })
      settleDetailReads(s, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
    }),
  )

  it.effect('refuses a close click while another action is running, with or without a comment', () =>
    Effect.gen(function* () {
      const draft = makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: head, isDraft: true })
      const s = yield* storyWith(draft)
      s.send(PullRequestDetailPanelMessage.ClickedReadyForReview()).expectExact(RunPullRequestAction.make({ pullRequest: target, action: readyAction }))
      const before = s.pending.length
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }),
        }),
      )
      expect(s.pending.length, 'comment click refused').toBe(before)
      expect(s.model.review.closeReopen).toBeNull()
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
        }),
      )
      expect(s.pending.length, 'direct click refused').toBe(before)
      expect(s.model.review.closeReopen).toBeNull()
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: readyAction, output: { _tag: 'Done' } }),
      )
      settleDetailReads(s, { detail: makeFoundDetailPage({ ...draft, isDraft: false }), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
    }),
  )

  it.effect('settles the close after a handoff and after Review new commits replaced the action state', () =>
    Effect.gen(function* () {
      const failedCheck = makePullRequestCheck({ status: 'failure' })
      const thread: LinkedThread = { threadId: ThreadId.make('t1'), title: 'Queue merges', linkedAt: DateTime.makeUnsafe('2026-12-13T09:00:00Z') }
      const handoff = yield* storyWith(green, [failedCheck], [thread])
      handoff
        .send(
          PullRequestDetailPanelMessage.GotReviewMessage({
            message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
          }),
        )
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: closeAction }))
      const events = threadHandoffEvents({
        threadId: 't1',
        threadTitle: 'Queue merges',
        prompt: fixChecksPrompt(
          { number: green.number, title: green.title, url: green.url, headBranch: green.headBranch, baseBranch: green.baseBranch },
          failingChecksOf([failedCheck]),
        ),
      })
      handoff.send(PullRequestDetailPanelMessage.ClickedFixChecks()).emitted(events[0]!, events[1]!, events[2]!)
      expect(handoff.model.action.outcome).toEqual({ _tag: 'HandedOff', threadTitle: 'Queue merges' })
      handoff.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: closeAction, output: { _tag: 'Done' } }),
      )
      expect(handoff.model.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', awaitingRead: true })
      settleDetailReads(handoff, {
        detail: makeFoundDetailPage({ ...green, state: 'closed' }),
        checks: makeFoundChecksPage([failedCheck], head),
        linkedThreads: [thread],
      })
      expect(handoff.model.review.closeReopen).toBeNull()

      const reviewNew = yield* storyWith()
      reviewNew
        .send(
          PullRequestDetailPanelMessage.GotReviewMessage({
            message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
          }),
        )
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: closeAction }))
      reviewNew.send(PullRequestDetailPanelMessage.ClickedReviewNewCommits())
      expect(reviewNew.model.action).toEqual({ running: null, outcome: null, lastAction: null })
      reviewNew.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: closeAction, output: { _tag: 'Done' } }),
      )
      expect(reviewNew.model.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', awaitingRead: true })
      settleDetailReads(reviewNew, { detail: makeFoundDetailPage({ ...green, state: 'closed' }), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
      expect(reviewNew.model.review.closeReopen).toBeNull()
    }),
  )

  it.effect('keeps the close busy after Done until the detail read answers, for close and close with comment, and keeps Merge and Ready blocked', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Ship it.' }),
        }),
      ).expectExact(WritePullRequestReview.make({ pullRequest: target, write: commentWrite }))
      s.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: target, write: commentWrite, output: { _tag: 'Done' } })),
      ).expectExact(RunPullRequestAction.make({ pullRequest: target, action: closeAction }))
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: closeAction, output: { _tag: 'Done' } }),
      )
      expect(s.model.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', awaitingRead: true })
      const pending = s.pending.length
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: 'Again.' }),
        }),
      )
      s.send(PullRequestDetailPanelMessage.ClickedReadyForReview())
      s.send(PullRequestDetailPanelMessage.ClickedMerge())
      expect(s.pending.length).toBe(pending)
      expect(s.model.mergeDialog).toBeNull()
      settleDetailReads(s, { detail: new PullRequestDetailUnreadable({ message: 'away' }) })
      expect(s.model.review.closeReopen).toBeNull()

      const direct = yield* storyWith()
      direct
        .send(
          PullRequestDetailPanelMessage.GotReviewMessage({
            message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
          }),
        )
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: closeAction }))
      direct.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: closeAction, output: { _tag: 'Done' } }),
      )
      expect(direct.model.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', awaitingRead: true })
      const beforeDirect = direct.pending.length
      direct.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
        }),
      )
      expect(direct.pending.length).toBe(beforeDirect)
      settleDetailReads(direct, { detail: new PullRequestDetailUnreadable({ message: 'away' }) })
      expect(direct.model.review.closeReopen).toBeNull()
      direct
        .send(
          PullRequestDetailPanelMessage.GotReviewMessage({
            message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
          }),
        )
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: closeAction }))
      direct.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action: closeAction,
          output: { _tag: 'Blocked', message: 'The pull request is locked.' },
        }),
      )
      settleDetailReads(direct, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
    }),
  )

  it.effect('ignores an earlier pull request comment answer after moving, and closes the new pull request only after its own comment', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      const moved = moveToOther(s)
      moved
        .send(
          PullRequestDetailPanelMessage.GotReviewMessage({
            message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: otherTarget, comment: 'For eight.' }),
          }),
        )
        .expectExact(WritePullRequestReview.make({ pullRequest: otherTarget, write: commentFor('For eight.') }))
      moved.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.SucceededWriteReview({ pullRequest: target, write: commentFor('For seven.'), output: { _tag: 'Done' } }),
        }),
      )
      expect(moved.model.review.closeReopen).toEqual({ _tag: 'Commenting', action: 'close', pullRequest: otherTarget })
      expect(moved.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
      settleDetailReads(moved, { detail: makeFoundDetailPage(otherDetail), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
      expect(moved.model.review.closeReopen).toEqual({ _tag: 'Commenting', action: 'close', pullRequest: otherTarget })
      moved.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: otherTarget, write: commentFor('For eight.'), output: { _tag: 'Done' } })),
      )
      expect(moved.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toHaveLength(1)
      moved.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: otherTarget, action: closeAction, output: { _tag: 'Done' } }),
      )
      settleDetailReads(moved, {
        detail: makeFoundDetailPage({ ...otherDetail, state: 'closed' }),
        checks: makeFoundChecksPage([makePullRequestCheck()], head),
      })
      expect(moved.model.review.closeReopen).toBeNull()
    }),
  )

  it.effect('ignores an earlier pull request close answer while another pull request close is waiting', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      const moved = moveToOther(s)
      moved
        .send(
          PullRequestDetailPanelMessage.GotReviewMessage({
            message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: otherTarget, comment: 'For eight.' }),
          }),
        )
        .expectExact(WritePullRequestReview.make({ pullRequest: otherTarget, write: commentFor('For eight.') }))
      moved.resolve(
        WritePullRequestReview,
        reviewing(ReviewMessage.SucceededWriteReview({ pullRequest: otherTarget, write: commentFor('For eight.'), output: { _tag: 'Done' } })),
      )
      expect(moved.model.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', pullRequest: otherTarget, awaitingRead: false })
      moved.send(PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: closeAction, output: { _tag: 'Done' } }))
      expect(moved.model.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', pullRequest: otherTarget, awaitingRead: false })
      settleDetailReads(moved, { detail: makeFoundDetailPage(otherDetail), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
      expect(moved.model.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', pullRequest: otherTarget, awaitingRead: false })
      moved.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: otherTarget, action: closeAction, output: { _tag: 'Done' } }),
      )
      expect(moved.model.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', pullRequest: otherTarget, awaitingRead: true })
      settleDetailReads(moved, {
        detail: makeFoundDetailPage({ ...otherDetail, state: 'closed' }),
        checks: makeFoundChecksPage([makePullRequestCheck()], head),
      })
      expect(moved.model.review.closeReopen).toBeNull()
    }),
  )

  it.effect('forgets a close failure once a fresh read shows the action is no longer offered, and keeps it while still offered', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
        }),
      ).expectExact(RunPullRequestAction.make({ pullRequest: target, action: closeAction }))
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action: closeAction,
          output: { _tag: 'Blocked', message: 'The pull request is locked.' },
        }),
      )
      expect(s.model.review.closeReopen).toMatchObject({ _tag: 'Failed', action: 'close', message: 'The pull request is locked.' })
      settleDetailReads(s, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
      expect(s.model.review.closeReopen).toMatchObject({ _tag: 'Failed', action: 'close', message: 'The pull request is locked.' })

      const afterClosed = yield* storyWith()
      afterClosed
        .send(
          PullRequestDetailPanelMessage.GotReviewMessage({
            message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
          }),
        )
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: closeAction }))
      afterClosed.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action: closeAction,
          output: { _tag: 'Blocked', message: 'The pull request is locked.' },
        }),
      )
      settleDetailReads(afterClosed, {
        detail: makeFoundDetailPage({ ...green, state: 'closed' }),
        checks: makeFoundChecksPage([makePullRequestCheck()], head),
      })
      expect(afterClosed.model.review.closeReopen).toBeNull()

      const afterMerged = yield* storyWith()
      afterMerged
        .send(
          PullRequestDetailPanelMessage.GotReviewMessage({
            message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
          }),
        )
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: closeAction }))
      afterMerged.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action: closeAction,
          output: { _tag: 'Blocked', message: 'The pull request is locked.' },
        }),
      )
      settleDetailReads(afterMerged, {
        detail: makeFoundDetailPage({ ...green, state: 'merged' }),
        checks: makeFoundChecksPage([makePullRequestCheck()], head),
      })
      expect(afterMerged.model.review.closeReopen).toBeNull()
    }),
  )

  it.effect('keeps a retried close running when a read says the timed-out close went through, and settles its own failure', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
        }),
      ).expectExact(RunPullRequestAction.make({ pullRequest: target, action: close }))
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.FailedRunPullRequestAction({ pullRequest: target, action: close, message: 'The request timed out.' }),
      )
      expect(s.model.review.closeReopen).toEqual({
        _tag: 'Failed',
        action: 'close',
        pullRequest: target,
        commentPosted: false,
        message: 'The request timed out.',
      })
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.ClickedCloseReopen({ action: 'close', pullRequest: target, comment: null }),
        }),
      )
      expect(s.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toHaveLength(1)
      expect(s.model.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', failure: 'The request timed out.', awaitingRead: false })
      settleDetailReads(s, {
        detail: makeFoundDetailPage({ ...green, state: 'closed' }),
        checks: makeFoundChecksPage([makePullRequestCheck()], head),
      })
      expect(s.model.review.closeReopen).toMatchObject({ _tag: 'Acting', action: 'close', awaitingRead: false })
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.FailedRunPullRequestAction({ pullRequest: target, action: close, message: 'The pull request is locked.' }),
      )
      expect(s.model.review.closeReopen).toEqual({
        _tag: 'Failed',
        action: 'close',
        pullRequest: target,
        commentPosted: false,
        message: 'The pull request is locked.',
      })
      settleDetailReads(s, {
        detail: makeFoundDetailPage({ ...green, state: 'closed' }),
        checks: makeFoundChecksPage([makePullRequestCheck()], head),
      })
      expect(s.model.review.closeReopen).toBeNull()
    }),
  )
})
