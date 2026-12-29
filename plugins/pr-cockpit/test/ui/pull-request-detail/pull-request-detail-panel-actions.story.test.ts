import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect } from 'effect'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import { pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import type { PullRequestCheck } from '../../../src/domain/pull-request-checks.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import {
  makePullRequestActivity,
  makePullRequestCheck,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
} from '../../support/pull-request-fixtures.ts'
import { makeFoundActivityPage, makeFoundChecksPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestFiles,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  RefreshPullRequest,
  RunPullRequestAction,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'
import { PullRequestActionsMenuChoice, PullRequestActionsMenuMessage } from '../../../src/ui/pull-request-actions/pull-request-actions-menu.ts'
import { ReadPullRequestViewedFiles } from '../../../src/ui/pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const head = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'
const green = makePullRequestDetail({ number: 7, title: 'Add the merge queue', headSha: head })
const otherGreen = makePullRequestDetail({ number: 8, title: 'Another pull request', headSha: head })
const squash = PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: head })
const closeAction = PullRequestAction.cases.close.make({})

const reads = [
  ReadPullRequestDetail.make({ pullRequest: target }),
  ReadPullRequestChecks.make({ pullRequest: target }),
  ReadPullRequestLinkedThreads.make({ pullRequest: target }),
  ReadPullRequestActivity.make({ pullRequest: target }),
] as const

const storyWith = (detail: PullRequestDetail = green, checks: ReadonlyArray<PullRequestCheck> = [makePullRequestCheck()]) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), checks: makeFoundChecksPage(checks, detail.headSha) })
  })

const filesPage = (headSha: string, receivedAt = PAGE_RECEIVED_AT) =>
  PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({
    output: {
      _tag: 'Found',
      files: { headSha, files: [makePullRequestFile({ patch: null })], truncated: false },
      fetchedAt: DateTime.makeUnsafe(receivedAt),
    },
  })

describe('PullRequestDetailPanel actions story', () => {
  it.effect('opens the merge dialog on the repository’s default method and the head shown, and refuses a method it does not allow', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(PullRequestDetailPanelMessage.ClickedMerge())
      expect(s.model.mergeDialog).toMatchObject({ pullRequest: target, headSha: head, methods: ['squash', 'rebase'], method: 'squash', submitting: false })

      s.send(PullRequestDetailPanelMessage.SelectedMergeMethod({ method: 'merge' }))
      expect(s.model.mergeDialog?.method).toBe('squash')
      s.send(PullRequestDetailPanelMessage.SelectedMergeMethod({ method: 'rebase' }))
      expect(s.model.mergeDialog?.method).toBe('rebase')
    }),
  )

  it.effect('sends one merge however often it is confirmed, opens no second dialog meanwhile, and keeps it running when the dialog closes', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(PullRequestDetailPanelMessage.ClickedMerge())
        .send(PullRequestDetailPanelMessage.SubmittedMergeForm())
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: squash }))
        .send(PullRequestDetailPanelMessage.SubmittedMergeForm())
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: squash }))
      expect(s.model.action).toEqual({ running: 'merge', outcome: null, lastAction: squash })

      s.send(PullRequestDetailPanelMessage.RequestedCloseMergeDialog())
      expect(s.model.mergeDialog).toBeNull()
      s.send(PullRequestDetailPanelMessage.ClickedMerge()).send(PullRequestDetailPanelMessage.ClickedReadyForReview())
      expect(s.model.mergeDialog).toBeNull()
      s.expectExact(RunPullRequestAction.make({ pullRequest: target, action: squash }))

      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: squash, output: { _tag: 'Done' } }),
      )
      expect(s.model.action).toEqual({ running: null, outcome: { _tag: 'Merged' }, lastAction: squash })
      s.expectExact(...reads)
      settleDetailReads(s, { detail: makeFoundDetailPage({ ...green, state: 'merged' }) })
    }),
  )

  it.effect('sends the last action again on Retry, and reads the pull request again on Review new commits', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(PullRequestDetailPanelMessage.ClickedMerge()).send(PullRequestDetailPanelMessage.SubmittedMergeForm())
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.FailedRunPullRequestAction({ pullRequest: target, action: squash, message: 'Lost the connection to NOTREcode' }),
      )
      expect(s.model.action.outcome).toEqual({ _tag: 'Failed', message: 'Lost the connection to NOTREcode', unknown: true })
      s.expectExact(...reads)
      settleDetailReads(s, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })

      s.send(PullRequestDetailPanelMessage.ClickedRetryPullRequestAction()).expectExact(RunPullRequestAction.make({ pullRequest: target, action: squash }))
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: squash, output: { _tag: 'HeadMoved', headSha: 'abc123' } }),
      )
      expect(s.model.action.outcome).toEqual({ _tag: 'HeadMoved', headSha: 'abc123' })
      settleDetailReads(s, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })

      s.send(PullRequestDetailPanelMessage.ClickedReviewNewCommits()).expectExact(...reads)
      expect(s.model.action.outcome).toBeNull()
      settleDetailReads(s, { detail: makeFoundDetailPage({ ...green, headSha: 'abc123' }) })
    }),
  )

  it.effect('lets a merge refusal replace the commit a review refusal held', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      const reviewWrite = { _tag: 'SubmitReview', verdict: 'approve', body: '', comments: [], expectedHeadSha: head } as const
      s.send(
        PullRequestDetailPanelMessage.GotReviewMessage({
          message: ReviewMessage.SucceededWriteReview({ pullRequest: target, write: reviewWrite, output: { _tag: 'HeadMoved', headSha: 'abc123' } }),
        }),
      )
      expect(s.model.heldHead).toBe('abc123')
      expect(s.model.newestHead?.sha).toBe('abc123')
      s.send(PullRequestDetailPanelMessage.ClickedMerge()).send(PullRequestDetailPanelMessage.SubmittedMergeForm())
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: squash, output: { _tag: 'HeadMoved', headSha: 'def456' } }),
      )
      expect(s.model.newestHead?.sha).toBe('def456')
      expect(s.model.heldHead).toBeNull()
      settleDetailReads(s, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
    }),
  )

  it.effect('hands nothing over when no thread links the pull request', () =>
    Effect.gen(function* () {
      const s = yield* storyWith(green, [makePullRequestCheck({ status: 'failure' })])
      s.send(PullRequestDetailPanelMessage.ClickedFixChecks()).expectNone()
      expect(s.model.action.outcome).toBeNull()
    }),
  )

  it.effect('drops a closed-window load’s commit before a Refresh brings another commit and the window opens', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      const pushed = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
      const third = `c0ffee${'0'.repeat(34)}`
      s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'files' }))
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ page: makeFoundActivityPage(makePullRequestActivity({ headSha: head })) }),
      )
      s.resolve(ReadPullRequestFiles, filesPage(head))
      s.resolve(
        ReadPullRequestViewedFiles,
        PullRequestDetailPanelMessage.GotViewedFilesMessage({
          message: ViewedFilesMessage.LoadedViewedFiles({
            pullRequest: target,
            readSeq: 1,
            afterWrite: 0,
            output: {
              _tag: 'Found',
              viewedFiles: { headSha: head, states: {}, truncated: false },
              fetchedAt: DateTime.makeUnsafe(PAGE_RECEIVED_AT),
            },
          }),
        }),
      )
      s.send(
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          page: makeFoundDetailPage({ ...green, headSha: pushed }, PAGE_RECEIVED_AT + 1000),
        }),
      )
      s.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: makeFoundActivityPage(makePullRequestActivity({ headSha: pushed }), PAGE_RECEIVED_AT + 1000),
        }),
      )
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.ClickedLoadNewCommits() })).expectExact(
        RefreshPullRequest.make({ pullRequest: target }),
      )
      s.send(PullRequestDetailPanelMessage.SelectedView({ view: 'summary' }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, {
        detail: makeFoundDetailPage({ ...green, headSha: pushed }, PAGE_RECEIVED_AT + 1000),
        activity: makePullRequestActivity({ headSha: pushed }),
      })
      s.resolve(ReadPullRequestFiles, filesPage(pushed))
      expect(s.model.review.shownShas).toEqual([])
      s.send(PullRequestDetailPanelMessage.ClickedRefresh()).expectExact(RefreshPullRequest.make({ pullRequest: target }))
      s.resolve(RefreshPullRequest, PullRequestDetailPanelMessage.SucceededRefreshPullRequest())
      settleDetailReads(s, {
        detail: makeFoundDetailPage({ ...green, headSha: third }, PAGE_RECEIVED_AT + 2000),
        activity: makePullRequestActivity({ headSha: third }),
      })
      s.send(PullRequestDetailPanelMessage.GotReviewMessage({ message: ReviewMessage.OpenedDialog({ dialog: 'submit' }) }))
      expect(s.model.review.dialog).toBe('submit')
      expect(s.model.review.shownShas).toEqual([third])
    }),
  )

  it.effect('settles an action answer only for the action still running on this pull request, leaving a reopened merge dialog alone', () =>
    Effect.gen(function* () {
      const idle = { running: null, outcome: null, lastAction: null }
      const s = yield* storyWith()
      s.send(PullRequestDetailPanelMessage.ClickedMerge()).send(PullRequestDetailPanelMessage.SubmittedMergeForm())
      expect(s.model.action).toEqual({ running: 'merge', outcome: null, lastAction: squash })
      s.send(PullRequestDetailPanelMessage.ClickedReviewNewCommits())
      expect(s.model.action).toEqual(idle)
      settleDetailReads(s, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
      s.send(PullRequestDetailPanelMessage.ClickedMerge())
      expect(s.model.mergeDialog).not.toBeNull()
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action: squash,
          output: { _tag: 'Blocked', message: 'At least 1 approving review is required.' },
        }),
      )
      expect(s.model.action).toEqual(idle)
      expect(s.model.mergeDialog).not.toBeNull()
      settleDetailReads(s, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
      s.send(PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: closeAction, output: { _tag: 'Done' } }))
      expect(s.model.action).toEqual(idle)
      expect(s.model.mergeDialog).not.toBeNull()
      settleDetailReads(s, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })

      const failed = yield* storyWith()
      failed.send(PullRequestDetailPanelMessage.ClickedMerge()).send(PullRequestDetailPanelMessage.SubmittedMergeForm())
      failed.send(PullRequestDetailPanelMessage.ClickedReviewNewCommits())
      settleDetailReads(failed, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
      failed.send(PullRequestDetailPanelMessage.ClickedMerge())
      expect(failed.model.mergeDialog).not.toBeNull()
      failed.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.FailedRunPullRequestAction({
          pullRequest: target,
          action: squash,
          message: 'Lost the connection to NOTREcode',
        }),
      )
      expect(failed.model.action).toEqual(idle)
      expect(failed.model.mergeDialog).not.toBeNull()
      settleDetailReads(failed, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
      failed.send(
        PullRequestDetailPanelMessage.FailedRunPullRequestAction({
          pullRequest: target,
          action: closeAction,
          message: 'Lost the connection to NOTREcode',
        }),
      )
      expect(failed.model.action).toEqual(idle)
      expect(failed.model.mergeDialog).not.toBeNull()
      settleDetailReads(failed, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
    }),
  )

  it.effect('keeps a running action across a switch and shows it as running when its pull request is opened again', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(PullRequestDetailPanelMessage.ClickedMerge()).send(PullRequestDetailPanelMessage.SubmittedMergeForm())
      expect(s.model.action).toEqual({ running: 'merge', outcome: null, lastAction: squash })
      expect(s.model.runningActions).toHaveLength(1)
      expect(s.model.mergeDialog).not.toBeNull()
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(s.model.target?.number).toBe(8)
      expect(s.model.action).toEqual({ running: null, outcome: null, lastAction: null })
      expect(s.model.runningActions).toHaveLength(1)
      expect(s.model.mergeDialog).toBeNull()
      settleDetailReads(s, { detail: makeFoundDetailPage(otherGreen), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
      const runsBeforeReturn = s.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction').length
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      expect(s.model.target?.number).toBe(7)
      expect(s.model.action).toEqual({ running: 'merge', outcome: null, lastAction: squash })
      expect(s.model.mergeDialog).toBeNull()
      s.send(PullRequestDetailPanelMessage.ClickedMerge())
      expect(s.model.mergeDialog).toBeNull()
      expect(s.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toHaveLength(runsBeforeReturn)
      settleDetailReads(s, { detail: makeFoundDetailPage(green), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: squash, output: { _tag: 'Done' } }),
      )
      expect(s.model.action).toEqual({ running: null, outcome: { _tag: 'Merged' }, lastAction: squash })
      expect(s.model.runningActions).toEqual([])
      settleDetailReads(s, { detail: makeFoundDetailPage({ ...green, state: 'merged' }), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
    }),
  )

  it.effect('only removes a hidden pull request’s running entry from its answer, without reloading or moving the shown head', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(PullRequestDetailPanelMessage.ClickedMerge()).send(PullRequestDetailPanelMessage.SubmittedMergeForm())
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      settleDetailReads(s, { detail: makeFoundDetailPage(otherGreen), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
      s.send(PullRequestDetailPanelMessage.ClickedMerge())
      expect(s.model.mergeDialog).toMatchObject({ pullRequest: otherTarget })
      const before = { newestHead: s.model.newestHead, heldHead: s.model.heldHead, action: s.model.action }

      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: squash, output: { _tag: 'HeadMoved', headSha: 'abc123' } }),
      )
      expect(s.model.runningActions).toEqual([])
      expect(s.model.newestHead).toEqual(before.newestHead)
      expect(s.model.heldHead).toEqual(before.heldHead)
      expect(s.model.action).toEqual(before.action)
      expect(s.model.mergeDialog).toMatchObject({ pullRequest: otherTarget })
      expect(s.pending).toEqual([])
    }),
  )

  it.effect('sends nothing from the menu when the current detail does not offer the entry', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      const scopeKey = pullRequestTargetKey(target)
      s.send(
        PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({
          message: PullRequestActionsMenuMessage.Chosen({
            scopeKey,
            actionId: 'ready',
            choice: PullRequestActionsMenuChoice.cases.Run.make({ action: PullRequestAction.cases.ready.make({}) }),
          }),
        }),
      )
      expect(s.pending).toEqual([])
      expect(s.model.actionsMenu).toEqual({ open: false, confirm: null })
    }),
  )

  it.effect('closes and disarms the actions menu when another pull request opens', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      const confirm = { scopeKey: pullRequestTargetKey(target), actionId: 'revert', confirmable: false }
      s.send(PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({ message: PullRequestActionsMenuMessage.Opened() })).send(
        PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({ message: PullRequestActionsMenuMessage.Armed(confirm) }),
      )
      expect(s.model.actionsMenu).toEqual({ open: true, confirm })
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(s.model.actionsMenu).toEqual({ open: false, confirm: null })
      settleDetailReads(s, { detail: makeFoundDetailPage(otherGreen), checks: makeFoundChecksPage([makePullRequestCheck()], head) })
    }),
  )

  it.effect('releases an armed entry and closes the menu when a new detail no longer offers it', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      const confirm = { scopeKey: pullRequestTargetKey(target), actionId: 'revert', confirmable: false }
      s.send(PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({ message: PullRequestActionsMenuMessage.Opened() })).send(
        PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({ message: PullRequestActionsMenuMessage.Armed(confirm) }),
      )
      expect(s.model.actionsMenu).toEqual({ open: true, confirm })
      s.send(PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(green) }))
      expect(s.model.actionsMenu).toEqual({ open: false, confirm: null })
    }),
  )
})
