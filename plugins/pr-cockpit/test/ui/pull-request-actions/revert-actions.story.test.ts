import '../../support/no-network.ts'
import type { Steps } from '@effect/ui/testing'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import { pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import { makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { PullRequestDetailPanel, ReadPullRequestPanelParams, RunPullRequestAction } from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PullRequestActionsMenuChoice, PullRequestActionsMenuMessage } from '../../../src/ui/pull-request-actions/pull-request-actions-menu.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const head = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const revert = PullRequestAction.cases.revert.make({})
const merged = makePullRequestDetail({
  number: 7,
  title: 'Add the merge queue',
  state: 'merged',
  mergedAt: '2026-12-13T10:00:00Z',
  closedAt: '2026-12-13T10:00:00Z',
  headSha: head,
  merge: {
    status: 'clean',
    allowedMergeMethods: ['squash', 'rebase'],
    defaultMergeMethod: 'squash',
    viewerPermissions: ['merge', 'ready', 'close', 'reopen', 'revert'],
    autoMergeAllowed: true,
  },
})
const other = makePullRequestDetail({ number: 8, title: 'Another pull request', headSha: head })
const scopeKey = pullRequestTargetKey(target)

const chosenRevert = () =>
  PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({
    message: PullRequestActionsMenuMessage.Chosen({
      scopeKey,
      actionId: 'revert',
      choice: PullRequestActionsMenuChoice.cases.Run.make({ action: revert }),
    }),
  })

const settle = <S extends Steps.Steps<typeof PullRequestDetailPanel>>(s: S, detail: PullRequestDetail) =>
  settleDetailReads(s, { detail: makeFoundDetailPage(detail), linkedThreads: [] })

const storyWith = () =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settle(s, merged)
  })

describe('revert in the pull request detail panel story', () => {
  it.effect('keeps a running revert across a switch and does not send a second one when the pull request is opened again', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(chosenRevert()).expectExact(RunPullRequestAction.make({ pullRequest: target, action: revert }))
      expect(s.model.action).toEqual({ running: 'revert', outcome: null, lastAction: revert })
      expect(s.model.runningActions).toHaveLength(1)

      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      settle(s, other)
      expect(s.model.action).toEqual({ running: null, outcome: null, lastAction: null })
      expect(s.model.runningActions).toHaveLength(1)

      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      expect(s.model.action).toEqual({ running: 'revert', outcome: null, lastAction: revert })
      const runsBefore = s.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction').length
      s.send(chosenRevert())
      expect(s.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toHaveLength(runsBefore)
      settle(s, merged)

      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: revert, output: { _tag: 'Done' } }),
      )
      expect(s.model.action).toEqual({ running: null, outcome: { _tag: 'RevertOpened' }, lastAction: revert })
      expect(s.model.runningActions).toEqual([])
      settle(s, merged)
    }),
  )
})
