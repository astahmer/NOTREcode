import '../../support/no-network.ts'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { PullRequestLabelCandidate } from '../../../src/domain/pull-request-labels.ts'
import { makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeDetailOutcomePage, makeFoundChecksPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { gotLabelsMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { PullRequestDetailPanel, ReadPullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { ChangePullRequestLabels, ReadPullRequestLabelCandidates } from '../../../src/ui/pull-request-labels/labels-commands.ts'
import { initialLabelsState, LabelMessage } from '../../../src/ui/pull-request-labels/labels-state.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const detail = (number = 7) => makePullRequestDetail({ number, title: `Pull request ${number}`, labels: [] })
const candidates: ReadonlyArray<PullRequestLabelCandidate> = [
  { name: 'bug', color: 'd73a4a', description: null },
  { name: 'good first issue', color: '00ff00', description: null },
]
const found = { _tag: 'Found' as const, labels: [...candidates], hasMore: false }

const storyWith = (pullRequest = detail()) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(pullRequest), checks: makeFoundChecksPage([]) })
  })

type StoryScene = Effect.Success<ReturnType<typeof storyWith>>

const openPicker = (s: StoryScene) => {
  s.send(gotLabelsMessage(LabelMessage.OpenedLabelPicker())).expectHas(ReadPullRequestLabelCandidates.make({ pullRequest: target }))
  return s.resolve(ReadPullRequestLabelCandidates, gotLabelsMessage(LabelMessage.LoadedLabelCandidates({ pullRequest: target, output: found })))
}

describe('label choices on a moving or closing panel', () => {
  it.effect('drops unsent choices when the panel shows another pull request', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      openPicker(s)
      s.send(gotLabelsMessage(LabelMessage.ToggledLabel({ label: candidates[1]! })))
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/ChangePullRequestLabels')).toBe(false)

      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(s.model.target?.number).toBe(8)
      expect(s.model.labels).toEqual(initialLabelsState)
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/ChangePullRequestLabels')).toBe(false)

      settleDetailReads(s, { detail: makeFoundDetailPage(detail(8)), checks: makeFoundChecksPage([]) })
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/ChangePullRequestLabels')).toBe(false)
      expect(s.model.labels).toEqual(initialLabelsState)
    }),
  )

  it.effect('drops unsent choices when the panel closes with the picker open', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      openPicker(s)
      s.send(gotLabelsMessage(LabelMessage.ToggledLabel({ label: candidates[1]! })))
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: {} }))
      expect(s.model.target).toBeNull()
      expect(s.model.labels).toEqual(initialLabelsState)
      s.expectNone()
    }),
  )

  it.effect('settles a write answer even when the detail is signed out or not found', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      openPicker(s)
      s.send(gotLabelsMessage(LabelMessage.ToggledLabel({ label: candidates[0]! })))
      s.send(gotLabelsMessage(LabelMessage.ClosedLabelPicker())).expectHas(
        ChangePullRequestLabels.make({ pullRequest: target, writeId: 1, add: ['bug'], remove: [] }),
      )
      s.send(
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
          pullRequest: target,
          page: makeDetailOutcomePage({ _tag: 'NotFound', message: 'GitHub shows no pull request' }),
        }),
      )
      expect(s.model.labels.overlay).toHaveLength(1)
      s.resolve(
        ChangePullRequestLabels,
        gotLabelsMessage(
          LabelMessage.SucceededChangeLabels({
            pullRequest: target,
            writeId: 1,
            change: { add: ['bug'], remove: [] },
            output: { _tag: 'PartlyChanged', refused: [{ name: 'bug', change: 'add', message: 'Nope' }] },
          }),
        ),
      )
      expect(s.model.labels.overlay).toEqual([])
      expect(s.model.labels.failure).toEqual({
        entries: [{ name: 'bug', change: 'add', uncertain: false, message: 'Nope' }],
      })
      const reads = s.pending.filter(entry => entry.command.name === 'pr-cockpit/ReadPullRequestDetail')
      if (reads.length > 0) {
        settleDetailReads(s, { detail: makeDetailOutcomePage({ _tag: 'NotFound', message: 'GitHub shows no pull request' }) })
      }
    }),
  )
})

describe('label messages after a switch to another pull request', () => {
  it.effect('ignores late label actions and a former write answer until the new pull request is read', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      openPicker(s)
      s.send(gotLabelsMessage(LabelMessage.ToggledLabel({ label: candidates[1]! })))
      s.send(gotLabelsMessage(LabelMessage.ClosedLabelPicker())).expectHas(
        ChangePullRequestLabels.make({ pullRequest: target, writeId: 1, add: ['good first issue'], remove: [] }),
      )
      s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(s.model.target?.number).toBe(8)
      const pendingBefore = s.pending.length

      s.send(gotLabelsMessage(LabelMessage.OpenedLabelPicker()))
      s.send(gotLabelsMessage(LabelMessage.ToggledLabel({ label: candidates[0]! })))
      expect(s.model.labels).toEqual(initialLabelsState)
      expect(s.pending.length).toBe(pendingBefore)
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestLabelCandidates')).toBe(false)

      s.resolve(
        ChangePullRequestLabels,
        gotLabelsMessage(
          LabelMessage.SucceededChangeLabels({
            pullRequest: target,
            writeId: 1,
            change: { add: ['good first issue'], remove: [] },
            output: { _tag: 'PartlyChanged', refused: [{ name: 'good first issue', change: 'add', message: 'Nope' }] },
          }),
        ),
      )
      expect(s.model.labels).toEqual(initialLabelsState)

      settleDetailReads(s, { detail: makeFoundDetailPage(detail(8)), checks: makeFoundChecksPage([]) })
      expect(s.model.labels).toEqual(initialLabelsState)
      s.send(
        gotLabelsMessage(
          LabelMessage.SucceededChangeLabels({
            pullRequest: target,
            writeId: 1,
            change: { add: ['good first issue'], remove: [] },
            output: { _tag: 'PartlyChanged', refused: [{ name: 'good first issue', change: 'add', message: 'Nope' }] },
          }),
        ),
      )
      expect(s.model.labels).toEqual(initialLabelsState)
    }),
  )

  it.effect('starts a newly opened pull request with empty labels until its detail is read', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestDetailPanel, {})
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      expect(s.model.target).toEqual(target)
      expect(s.model.detail).toEqual({ _tag: 'Initial', waiting: true })
      expect(s.model.labels).toEqual(initialLabelsState)
      settleDetailReads(s, { detail: makeFoundDetailPage(detail()), checks: makeFoundChecksPage([]) })
    }),
  )
})
