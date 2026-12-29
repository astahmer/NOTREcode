import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ForgeCapabilities } from '../../../src/domain/forge-capabilities.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import type { PullRequestMergeFacts } from '../../../src/domain/pull-request-detail.ts'
import { makePullRequestCheck, makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { AutoMergeMessage } from '../../../src/ui/pull-request-actions/auto-merge-state.ts'
import { PullRequestActionsMenuChoice, PullRequestActionsMenuMessage } from '../../../src/ui/pull-request-actions/pull-request-actions-menu.ts'
import { GITHUB_CAPABILITIES, makeFoundChecksPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestChecks,
  ReadPullRequestPanelParams,
  RunPullRequestAction,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const seenHead = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const capabilities: ForgeCapabilities = {
  actions: [...GITHUB_CAPABILITIES.actions, 'enable-auto-merge', 'disable-auto-merge'],
  mergeMethods: ['merge', 'squash', 'rebase'],
}
const merge: PullRequestMergeFacts = {
  status: 'blocked',
  allowedMergeMethods: ['merge', 'squash', 'rebase'],
  defaultMergeMethod: 'squash',
  viewerPermissions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge'],
  autoMergeAllowed: true,
}
const detailOf = (number: number) => makePullRequestDetail({ number, title: `Pull request ${number}`, headSha: seenHead, merge })

const pendingChecks = () => [makePullRequestCheck({ status: 'pending' })]
const passingChecks = () => [makePullRequestCheck()]

const storyWith = (checks: () => ReadonlyArray<ReturnType<typeof makePullRequestCheck>> = pendingChecks) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, {
      detail: makeFoundDetailPage(detailOf(7), undefined, capabilities),
      checks: makeFoundChecksPage(checks(), seenHead),
    })
  })

const moveToOther = (s: Effect.Success<ReturnType<typeof storyWith>>) => {
  s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
  return settleDetailReads(s, {
    detail: makeFoundDetailPage(detailOf(8), undefined, capabilities),
    checks: makeFoundChecksPage(pendingChecks(), seenHead),
  })
}

describe('auto-merge state across pull requests', () => {
  it.effect('resets the selected merge method when another pull request is shown', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(PullRequestDetailPanelMessage.GotAutoMergeMessage({ message: AutoMergeMessage.SelectedMethod({ method: 'rebase' }) }))
      expect(s.model.autoMerge.selectedMethod).toBe('rebase')
      const moved = moveToOther(s)
      expect(moved.model.autoMerge).toEqual({ selectedMethod: null, armedHeadSha: null, confirmMethod: null })
    }),
  )

  it.effect('disarms the auto-merge confirmation when another pull request is shown', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(PullRequestDetailPanelMessage.GotAutoMergeMessage({ message: AutoMergeMessage.PressedEnableAutoMerge() }))
      expect(s.model.autoMerge).toEqual({ selectedMethod: null, armedHeadSha: seenHead, confirmMethod: 'squash' })
      expect(s.model.actionsMenu.confirm).toEqual({
        scopeKey: 'github.com/octo-org/octo-repo#7',
        actionId: 'enable-auto-merge',
        confirmable: false,
      })
      const moved = moveToOther(s)
      expect(moved.model.autoMerge).toEqual({ selectedMethod: null, armedHeadSha: null, confirmMethod: null })
      expect(moved.model.actionsMenu.confirm).toBeNull()
      expect(moved.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
    }),
  )

  it.effect('releases the confirmation when the chosen method changes, and pins the method and head together', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(PullRequestDetailPanelMessage.GotAutoMergeMessage({ message: AutoMergeMessage.PressedEnableAutoMerge() }))
      expect(s.model.autoMerge).toEqual({ selectedMethod: null, armedHeadSha: seenHead, confirmMethod: 'squash' })
      s.send(PullRequestDetailPanelMessage.GotAutoMergeMessage({ message: AutoMergeMessage.SelectedMethod({ method: 'rebase' }) }))
      expect(s.model.autoMerge).toEqual({ selectedMethod: 'rebase', armedHeadSha: null, confirmMethod: null })
      expect(s.model.actionsMenu.confirm).toBeNull()
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
    }),
  )

  it.effect('a checks read keeps the armed confirmation at the same head and releases it when it shows a new head', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(PullRequestDetailPanelMessage.GotAutoMergeMessage({ message: AutoMergeMessage.PressedEnableAutoMerge() }))
      expect(s.model.autoMerge.armedHeadSha).toBe(seenHead)
      s.send(PullRequestDetailPanelMessage.TickedChecksTimer()).expectExact(ReadPullRequestChecks.make({ pullRequest: target }))
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage(pendingChecks(), seenHead) }))
      expect(s.model.autoMerge).toEqual({ selectedMethod: null, armedHeadSha: seenHead, confirmMethod: 'squash' })
      expect(s.model.actionsMenu.confirm).toEqual({
        scopeKey: 'github.com/octo-org/octo-repo#7',
        actionId: 'enable-auto-merge',
        confirmable: false,
      })
      const newHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
      s.send(PullRequestDetailPanelMessage.TickedChecksTimer()).expectExact(ReadPullRequestChecks.make({ pullRequest: target }))
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage(pendingChecks(), newHead) }))
      expect(s.model.autoMerge).toEqual({ selectedMethod: null, armedHeadSha: null, confirmMethod: null })
      expect(s.model.actionsMenu.confirm).toBeNull()
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
    }),
  )

  it.effect('releases the menu confirmation when a checks read takes the Enable auto-merge entry away', () =>
    Effect.gen(function* () {
      const s = yield* storyWith(passingChecks)
      s.send(
        PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({
          message: PullRequestActionsMenuMessage.Armed({ scopeKey: 'github.com/octo-org/octo-repo#7', actionId: 'enable-auto-merge' }),
        }),
      )
      expect(s.model.autoMerge).toEqual({ selectedMethod: null, armedHeadSha: seenHead, confirmMethod: 'squash' })
      expect(s.model.actionsMenu.confirm).not.toBeNull()
      s.send(PullRequestDetailPanelMessage.TickedChecksTimer()).expectExact(ReadPullRequestChecks.make({ pullRequest: target }))
      s.resolve(ReadPullRequestChecks, PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ page: makeFoundChecksPage(pendingChecks(), seenHead) }))
      expect(s.model.autoMerge).toEqual({ selectedMethod: null, armedHeadSha: null, confirmMethod: null })
      expect(s.model.actionsMenu.confirm).toBeNull()
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
    }),
  )

  it.effect('sends nothing when the menu runs Enable auto-merge without a pinned confirmation', () =>
    Effect.gen(function* () {
      const s = yield* storyWith(passingChecks)
      const action = PullRequestAction.cases['enable-auto-merge'].make({ method: 'squash', expectedHeadSha: seenHead })
      s.send(
        PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({
          message: PullRequestActionsMenuMessage.Chosen({
            scopeKey: 'github.com/octo-org/octo-repo#7',
            actionId: 'enable-auto-merge',
            choice: PullRequestActionsMenuChoice.cases.Run.make({ action }),
          }),
        }),
      )
      expect(s.model.action).toEqual({ running: null, outcome: null, lastAction: null })
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
    }),
  )

  it.effect('pins the method and head from the menu confirmation instead of sending the chosen action’s method', () =>
    Effect.gen(function* () {
      const s = yield* storyWith(passingChecks)
      s.send(
        PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({
          message: PullRequestActionsMenuMessage.Armed({ scopeKey: 'github.com/octo-org/octo-repo#7', actionId: 'enable-auto-merge' }),
        }),
      )
      expect(s.model.autoMerge).toEqual({ selectedMethod: null, armedHeadSha: seenHead, confirmMethod: 'squash' })
      const chosen = PullRequestAction.cases['enable-auto-merge'].make({ method: 'rebase', expectedHeadSha: seenHead })
      s.send(
        PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({
          message: PullRequestActionsMenuMessage.Chosen({
            scopeKey: 'github.com/octo-org/octo-repo#7',
            actionId: 'enable-auto-merge',
            choice: PullRequestActionsMenuChoice.cases.Run.make({ action: chosen }),
          }),
        }),
      )
      const expected = PullRequestAction.cases['enable-auto-merge'].make({ method: 'squash', expectedHeadSha: seenHead })
      expect(s.model.action).toEqual({ running: 'enable-auto-merge', outcome: null, lastAction: expected })
      const entry = s.pending.find(candidate => candidate.command.name === 'pr-cockpit/RunPullRequestAction')
      expect(entry?.command.args).toEqual({ pullRequest: target, action: expected })
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: expected, output: { _tag: 'Done' } }),
      )
      settleDetailReads(s, {
        detail: makeFoundDetailPage({ ...detailOf(7), autoMerge: { method: 'squash' } }, undefined, capabilities),
        checks: makeFoundChecksPage(passingChecks(), seenHead),
      })
    }),
  )
})
