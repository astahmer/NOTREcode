import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ForgeCapabilities } from '../../../src/domain/forge-capabilities.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import { makePullRequestCheck, makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { DeleteBranchMessage } from '../../../src/ui/pull-request-actions/delete-branch-dialog.ts'
import { PullRequestActionsMenuChoice, PullRequestActionsMenuMessage } from '../../../src/ui/pull-request-actions/pull-request-actions-menu.ts'
import { makeFoundChecksPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PullRequestDetailPanel, ReadPullRequestPanelParams, RunPullRequestAction } from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'

const target = makePullRequestTarget(7)
const deleteAction = PullRequestAction.cases['delete-branch'].make({ expectedHeadSha: 'df52a2691ec8df8e545c0762920b09795c74d3d2' })
const otherTarget = makePullRequestTarget(8)
const seenHead = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const capabilities: ForgeCapabilities = {
  actions: ['merge', 'ready', 'close', 'reopen', 'delete-branch', 'revert'],
  mergeMethods: ['merge', 'squash', 'rebase'],
}
const detail = makePullRequestDetail({
  number: 7,
  headBranch: 'feat/cleanup',
  headRepository: 'grace/octo-repo',
  state: 'merged',
  mergedAt: '2026-12-24T15:00:00Z',
  headSha: seenHead,
  headBranchExists: true,
})
const otherDetail = makePullRequestDetail({
  number: 8,
  title: 'Another pull request',
  state: 'merged',
  mergedAt: '2026-12-24T15:00:00Z',
  headSha: seenHead,
  headBranchExists: true,
})

describe('Delete branch dialog story', () => {
  it.effect('closes the window when another pull request is shown, sending nothing', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestDetailPanel, {})
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      const read = settleDetailReads(s, {
        detail: makeFoundDetailPage(detail, undefined, capabilities),
        checks: makeFoundChecksPage([makePullRequestCheck()], detail.headSha),
      })
      read.send(
        PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({
          message: PullRequestActionsMenuMessage.Chosen({
            scopeKey: 'github.com/octo-org/octo-repo#7',
            actionId: 'delete-branch',
            choice: PullRequestActionsMenuChoice.cases.AskDeleteBranch.make({}),
          }),
        }),
      )
      expect(read.model.deleteBranchDialog).toMatchObject({ branch: 'feat/cleanup', headSha: seenHead })
      read.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(read.model.deleteBranchDialog).toBeNull()
      expect(read.model.target?.number).toBe(8)
      settleDetailReads(read, {
        detail: makeFoundDetailPage(otherDetail, undefined, capabilities),
        checks: makeFoundChecksPage([makePullRequestCheck()], otherDetail.headSha),
      })
    }),
  )

  it.effect('records the running deletion by pull request, refuses a second action while it runs, and forgets it on the answer', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestDetailPanel, {})
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      const read = settleDetailReads(s, {
        detail: makeFoundDetailPage(detail, undefined, capabilities),
        checks: makeFoundChecksPage([makePullRequestCheck()], detail.headSha),
      })
      const ask = () =>
        read.send(
          PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({
            message: PullRequestActionsMenuMessage.Chosen({
              scopeKey: 'github.com/octo-org/octo-repo#7',
              actionId: 'delete-branch',
              choice: PullRequestActionsMenuChoice.cases.AskDeleteBranch.make({}),
            }),
          }),
        )
      ask()
      read.send(PullRequestDetailPanelMessage.GotDeleteBranchMessage({ message: DeleteBranchMessage.Confirmed() }))
      const runs = read.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')
      expect(runs).toHaveLength(1)
      expect(read.model.deleteBranchDialog).toBeNull()
      expect(read.model.action).toEqual({ running: 'delete-branch', outcome: null, lastAction: deleteAction })
      expect(read.model.runningActions).toEqual([{ pullRequest: target, action: deleteAction }])

      ask()
      expect(read.model.deleteBranchDialog).toBeNull()
      expect(read.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toHaveLength(1)

      read.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: deleteAction, output: { _tag: 'Done' } }),
      )
      expect(read.model.runningActions).toEqual([])
      expect(read.model.action).toEqual({ running: null, outcome: { _tag: 'BranchDeleted' }, lastAction: deleteAction })
      settleDetailReads(read, {
        detail: makeFoundDetailPage({ ...detail, headBranchExists: false }, undefined, capabilities),
        checks: makeFoundChecksPage([makePullRequestCheck()], detail.headSha),
      })
    }),
  )

  it.effect('refuses Confirm while another action runs for this pull request and keeps the confirmation open', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestDetailPanel, {})
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      const read = settleDetailReads(s, {
        detail: makeFoundDetailPage(detail, undefined, capabilities),
        checks: makeFoundChecksPage([makePullRequestCheck()], detail.headSha),
      })
      read.send(
        PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({
          message: PullRequestActionsMenuMessage.Chosen({
            scopeKey: 'github.com/octo-org/octo-repo#7',
            actionId: 'delete-branch',
            choice: PullRequestActionsMenuChoice.cases.AskDeleteBranch.make({}),
          }),
        }),
      )
      expect(read.model.deleteBranchDialog).toMatchObject({ branch: 'feat/cleanup', headSha: seenHead })
      const revert = PullRequestAction.cases.revert.make({})
      read.send(
        PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({
          message: PullRequestActionsMenuMessage.Chosen({
            scopeKey: 'github.com/octo-org/octo-repo#7',
            actionId: 'revert',
            choice: PullRequestActionsMenuChoice.cases.Run.make({ action: revert }),
          }),
        }),
      )
      expect(read.model.runningActions).toEqual([{ pullRequest: target, action: revert }])
      read.send(PullRequestDetailPanelMessage.GotDeleteBranchMessage({ message: DeleteBranchMessage.Confirmed() }))
      expect(read.model.deleteBranchDialog).not.toBeNull()
      expect(read.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toHaveLength(1)
      read.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: revert, output: { _tag: 'Done' } }),
      )
      settleDetailReads(read, {
        detail: makeFoundDetailPage(detail, undefined, capabilities),
        checks: makeFoundChecksPage([makePullRequestCheck()], detail.headSha),
      })
    }),
  )
})
