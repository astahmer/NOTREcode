import '../../support/no-network.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { describe, expect, it, afterEach, vi } from '@effect/vitest'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Effect, Schema } from 'effect'
import type { LabelCandidatesOutput } from '../../../src/contracts/pull-request-label-contracts.ts'
import type { PullRequestLabelCandidate } from '../../../src/domain/pull-request-labels.ts'
import type { PullRequestDetailOverrides } from '../../support/pull-request-fixtures.ts'
import { makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeFoundChecksPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { ChangePullRequestLabels, ReadPullRequestLabelCandidates } from '../../../src/ui/pull-request-labels/labels-commands.ts'
import { PullRequestDetailPanel, ReadPullRequestDetail, ReadPullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { gotLabelsMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { LabelMessage } from '../../../src/ui/pull-request-labels/labels-state.ts'
import { LABEL_CHANGE_DISABLED_REASON, labelPickerIdsOf } from '../../../src/ui/pull-request-labels/labels-view.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

const ChangeLabelsArgs = Schema.Struct({
  pullRequest: PullRequestTarget,
  writeId: Schema.Int,
  add: Schema.Array(Schema.String),
  remove: Schema.Array(Schema.String),
})

const target = makePullRequestTarget(7)
const pickerIds = labelPickerIdsOf(target)
const detail = (overrides: PullRequestDetailOverrides = {}) =>
  makePullRequestDetail({ number: 7, title: 'Add the merge queue', labels: [{ name: 'bug', color: 'd73a4a' }], ...overrides })

const candidates = [
  { name: 'area/web', color: '0000ff', description: 'The web area' },
  { name: 'bug', color: 'd73a4a', description: null },
  { name: 'good first issue', color: '00ff00', description: 'A small start' },
  { name: '🎉 party', color: 'ff00ff', description: null },
] as const

const sceneOf = (pullRequest = detail()) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(pullRequest), checks: makeFoundChecksPage([]) })
  })

type Scene = Effect.Success<ReturnType<typeof sceneOf>>

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const popover = Locator.attr('data-pr-labels-popover')
const searchbox = () => Locator.inside(popover, HtmlLocator.role('searchbox', { name: 'Search labels', hidden: true }))
const option = (name: string) => Locator.inside(popover, Locator.attr('data-pr-label-option', name))
const section = HtmlLocator.role('region', { name: 'Labels' })

const found = (labels: ReadonlyArray<PullRequestLabelCandidate> = candidates, hasMore = false): LabelCandidatesOutput => ({
  _tag: 'Found',
  labels: [...labels],
  hasMore,
})

const openPicker = (s: Scene, output: LabelCandidatesOutput = found()) => {
  const opened = s
    .childEmit(Dialog, pickerIds.dialog, DialogEvents.RequestedOpen({ triggerId: pickerIds.dialog }))
    .expectExact(ReadPullRequestLabelCandidates.make({ pullRequest: target }))
  return opened.resolve(ReadPullRequestLabelCandidates, gotLabelsMessage(LabelMessage.LoadedLabelCandidates({ pullRequest: target, output })))
}

describe('labels picker scene', () => {
  it.effect('keeps the same small button target with and without permission to change labels', () =>
    Effect.gen(function* () {
      for (const viewerMayLabel of [true, false]) {
        const scene = yield* sceneOf(detail({ labels: [], viewerMayLabel }))
        const triggers = scene.all(button('Change labels'))
        expect(triggers).toHaveLength(1)
        expect(triggers[0]?.attrs?.['class']).toContain(buttonClasses.ghostSm)
      }
    }),
  )

  it.effect('shows None when empty and a disabled Change labels trigger with its tooltip without triage access', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(detail({ labels: [], viewerMayLabel: false }))
      s.expect(Locator.inside(section, Locator.text('None', { exact: true }))).toExist()
      s.expect(button('Change labels'))
        .toHaveAttribute('aria-disabled', 'true')
        .expect(button('Change labels'))
        .toHaveAttribute('data-tip', LABEL_CHANGE_DISABLED_REASON)
        .expect(popover)
        .toBeAbsent()
    }),
  )

  it.effect('opens on Change labels, shows four ghost rows while loading, then lists labels with descriptions and Applied marks', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      const opened = s
        .childEmit(Dialog, pickerIds.dialog, DialogEvents.RequestedOpen({ triggerId: pickerIds.dialog }))
        .expectExact(ReadPullRequestLabelCandidates.make({ pullRequest: target }))
      opened.expect(Locator.attr('data-pr-labels-loading')).toExist()
      const bars = opened.all(Locator.inside(Locator.attr('data-pr-labels-loading'), Locator.tag('span')))
      expect(bars).toHaveLength(4)
      const loaded = opened.resolve(
        ReadPullRequestLabelCandidates,
        gotLabelsMessage(LabelMessage.LoadedLabelCandidates({ pullRequest: target, output: found() })),
      )
      loaded
        .expect(option('bug'))
        .toHaveAttribute('aria-selected', 'true')
        .expect(option('area/web'))
        .toHaveText(/The web area/)
        .expect(Locator.inside(option('bug'), HtmlLocator.role('img', { name: 'Applied', hidden: true })))
        .toExist()
        .expect(Locator.inside(option('area/web'), HtmlLocator.role('img', { name: 'Applied', hidden: true })))
        .toBeAbsent()
        .expect(Locator.attr('id', pickerIds.dialog))
        .toExist()
        .expect(button('Change labels'))
        .toHaveAttribute('id', pickerIds.button)
        .expect(Locator.attr('id', pickerIds.list))
        .toExist()
        .expect(option('bug'))
        .toHaveAttribute('id', pickerIds.option(1))
      expect(labelPickerIdsOf(makePullRequestTarget(8)).option(0)).not.toBe(pickerIds.option(0))
    }),
  )

  it.effect('shows the empty, no-match, unreadable and truncated states', () =>
    Effect.gen(function* () {
      const empty = yield* sceneOf(detail({ labels: [] }))
      openPicker(empty, found([]))
      empty.expect(Locator.inside(popover, Locator.text('This repository has no labels.'))).toExist()

      const noMatch = yield* sceneOf()
      openPicker(noMatch)
      noMatch
        .type(searchbox(), 'no such label')
        .expect(Locator.inside(popover, Locator.text('No label matches that.')))
        .toExist()

      const unreadable = yield* sceneOf()
      unreadable
        .childEmit(Dialog, pickerIds.dialog, DialogEvents.RequestedOpen({ triggerId: pickerIds.dialog }))
        .resolve(
          ReadPullRequestLabelCandidates,
          gotLabelsMessage(
            LabelMessage.LoadedLabelCandidates({
              pullRequest: target,
              output: { _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'offline' },
            }),
          ),
        )
        .expect(Locator.inside(popover, Locator.text('The labels could not be read.')))
        .toExist()

      const truncated = yield* sceneOf()
      openPicker(truncated, found(candidates, true))
        .expect(Locator.inside(popover, Locator.text('This repository has more labels than are listed here. Apply the rest on the forge.')))
        .toExist()
    }),
  )

  it.effect('searches names and descriptions ignoring accents and case, toggles rows while staying open, and toggles with Enter', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(detail({ labels: [] }))
      const opened = s.childEmit(Dialog, pickerIds.dialog, DialogEvents.RequestedOpen({ triggerId: pickerIds.dialog }))
      opened.resolve(
        ReadPullRequestLabelCandidates,
        gotLabelsMessage(
          LabelMessage.LoadedLabelCandidates({
            pullRequest: target,
            output: found([
              { name: 'area/web', color: '0000ff', description: 'Café and croissants' },
              { name: '🎉 party', color: 'ff00ff', description: 'Ship it' },
            ]),
          }),
        ),
      )
      opened.type(searchbox(), 'CAFE').expect(option('area/web')).toExist().expect(option('🎉 party')).toBeAbsent()
      opened.click(option('area/web')).expect(popover).toExist()
      opened
        .expect(Locator.inside(option('area/web'), HtmlLocator.role('img', { name: 'Applied', hidden: true })))
        .toExist()
        .expect(option('area/web'))
        .toHaveAttribute('aria-selected', 'true')
      opened.type(searchbox(), 'ship').expect(option('🎉 party')).toExist().keydown(searchbox(), 'Enter')
      opened
        .expect(Locator.inside(option('🎉 party'), HtmlLocator.role('img', { name: 'Applied', hidden: true })))
        .toExist()
        .expect(popover)
        .toExist()
    }),
  )

  it.effect('closes with Escape and with a press outside, sending additions and removals chosen in the draft', () =>
    Effect.gen(function* () {
      const escapeChange = { add: ['good first issue'], remove: ['bug'] }
      const escaped = yield* sceneOf()
      openPicker(escaped)
      escaped.click(option('good first issue')).click(option('bug'))
      const escapedChange = escaped
        .keydown(searchbox(), 'Escape')
        .expect(popover)
        .toBeAbsent()
        .expectExact(ChangePullRequestLabels.make({ pullRequest: target, writeId: 1, ...escapeChange }))
        .resolve(
          ChangePullRequestLabels,
          gotLabelsMessage(LabelMessage.SucceededChangeLabels({ pullRequest: target, writeId: 1, change: escapeChange, output: { _tag: 'Done' } })),
        )
      settleDetailReads(escapedChange, {
        detail: makeFoundDetailPage(detail({ labels: [{ name: 'good first issue', color: '00ff00' }] })),
        checks: makeFoundChecksPage([]),
      })

      const outsideChange = { add: ['area/web'], remove: [] }
      const pressedOutside = yield* sceneOf()
      openPicker(pressedOutside)
      const outsideClosed = pressedOutside
        .click(option('area/web'))
        .childEmit(Dialog, pickerIds.dialog, DialogEvents.RequestedClose({ reason: 'outside-press' }))
        .expect(popover)
        .toBeAbsent()
        .expectExact(ChangePullRequestLabels.make({ pullRequest: target, writeId: 1, ...outsideChange }))
        .resolve(
          ChangePullRequestLabels,
          gotLabelsMessage(LabelMessage.SucceededChangeLabels({ pullRequest: target, writeId: 1, change: outsideChange, output: { _tag: 'Done' } })),
        )
      settleDetailReads(outsideClosed, {
        detail: makeFoundDetailPage(
          detail({
            labels: [
              { name: 'area/web', color: '0000ff' },
              { name: 'bug', color: 'd73a4a' },
            ],
          }),
        ),
        checks: makeFoundChecksPage([]),
      })
    }),
  )

  it.effect('sends nothing when nothing changed, and does not undo a label somebody else changed meanwhile', () =>
    Effect.gen(function* () {
      const unchanged = yield* sceneOf()
      openPicker(unchanged)
      unchanged.childEmit(Dialog, pickerIds.dialog, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      expect(unchanged.pending.some(entry => entry.command.name === 'pr-cockpit/ChangePullRequestLabels')).toBe(false)

      const changedElsewhere = yield* sceneOf()
      openPicker(changedElsewhere)
      changedElsewhere
        .click(option('bug'))
        .subscription(`pull-request-detail-timer:"github.com/octo-org/octo-repo#7"`, PullRequestDetailPanelMessage.TickedDetailTimer())
        .resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
            page: makeFoundDetailPage(detail({ labels: [] })),
          }),
        )
        .childEmit(Dialog, pickerIds.dialog, DialogEvents.RequestedClose({ reason: 'escape-key' }))
      expect(changedElsewhere.pending.some(entry => entry.command.name === 'pr-cockpit/ChangePullRequestLabels')).toBe(false)
    }),
  )

  it.effect('shows a partial failure, keeps the other changes, and re-reads the panel after the write', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(detail({ labels: [] }))
      openPicker(s)
      s.click(option('bug')).click(option('good first issue')).keydown(searchbox(), 'Escape')
      const change = { add: ['bug', 'good first issue'], remove: [] }
      s.expectExact(ChangePullRequestLabels.make({ pullRequest: target, writeId: 1, ...change })).resolve(
        ChangePullRequestLabels,
        gotLabelsMessage(
          LabelMessage.SucceededChangeLabels({
            pullRequest: target,
            writeId: 1,
            change,
            output: { _tag: 'PartlyChanged', refused: [{ name: 'bug', change: 'add', message: 'Nope' }] },
          }),
        ),
      )
      s.expect(Locator.inside(section, HtmlLocator.role('alert'))).toHaveText(
        /Could not put bug on.*The host refused it\. Check that you have triage access on this repository\./,
      )
      s.expect(option('bug')).toBeAbsent()
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/ReadPullRequestDetail')).toBe(true)
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detail({ labels: [{ name: 'good first issue', color: '00ff00' }] })),
        checks: makeFoundChecksPage([]),
      })
      s.expect(Locator.inside(section, Locator.attr('data-pull-request-label', 'good first issue'))).toExist()
      s.expect(Locator.inside(section, Locator.attr('data-pull-request-label', 'bug'))).toBeAbsent()
    }),
  )

  it.effect('prevents a label row mousedown default so the search box keeps focus and the picker stays open', () =>
    Effect.gen(function* () {
      const pointer = { button: 0, x: 10, y: 10, ctrl: false, shift: false, alt: false, meta: false, pointerType: 'mouse' }
      const s = yield* sceneOf()
      const opened = openPicker(s)
      opened.type(searchbox(), 'bug').fire(option('bug'), 'mousedown', pointer).expectDefaultPrevented(true).expectNone()
      opened.expect(popover).toExist().expect(searchbox()).toHaveValue('bug')
    }),
  )

  it.effect('keeps the highlighted label row in view on arrow keys', () =>
    Effect.gen(function* () {
      const list = {
        scrollTop: 0,
        getBoundingClientRect: () => ({ top: 100, bottom: 200, left: 0, right: 0, width: 100, height: 100, x: 0, y: 100, toJSON: () => ({}) }),
      }
      const row = {
        getBoundingClientRect: () => ({ top: 210, bottom: 230, left: 0, right: 0, width: 100, height: 20, x: 0, y: 210, toJSON: () => ({}) }),
      }
      vi.stubGlobal('document', {
        getElementById: (id: string) => (id === pickerIds.list ? list : id === pickerIds.option(1) ? row : null),
      })
      const s = yield* sceneOf()
      openPicker(s)
      s.keydown(searchbox(), 'ArrowDown')
      expect(list.scrollTop).toBe(30)
    }),
  )

  it.effect('keeps the search text when the picker closes and reopens', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf()
      const opened = openPicker(s)
      opened.type(searchbox(), 'WEB').keydown(searchbox(), 'Escape').expect(popover).toBeAbsent()
      const reopened = opened
        .childEmit(Dialog, pickerIds.dialog, DialogEvents.RequestedOpen({ triggerId: pickerIds.dialog }))
        .expectExact(ReadPullRequestLabelCandidates.make({ pullRequest: target }))
        .expect(searchbox())
        .toHaveValue('WEB')
        .resolve(ReadPullRequestLabelCandidates, gotLabelsMessage(LabelMessage.LoadedLabelCandidates({ pullRequest: target, output: found() })))
      reopened.expect(option('area/web')).toExist().expect(option('bug')).toBeAbsent()
    }),
  )

  it.effect('reopens while a write is pending and shows the pending labels at once, without sending them again', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(detail({ labels: [] }))
      openPicker(s)
      const closing = s.click(option('good first issue')).keydown(searchbox(), 'Escape')
      const reopened = closing
        .childEmit(Dialog, pickerIds.dialog, DialogEvents.RequestedOpen({ triggerId: pickerIds.dialog }))
        .expectHas(ReadPullRequestLabelCandidates.make({ pullRequest: target }))
      reopened
        .expect(option('good first issue'))
        .toHaveAttribute('aria-selected', 'true')
        .expect(Locator.inside(option('good first issue'), HtmlLocator.role('img', { name: 'Applied', hidden: true })))
        .toExist()
      reopened.resolve(ReadPullRequestLabelCandidates, gotLabelsMessage(LabelMessage.LoadedLabelCandidates({ pullRequest: target, output: found() })))
      const closedAgain = reopened.keydown(searchbox(), 'Escape').expect(popover).toBeAbsent()
      expect(
        closedAgain.pending
          .filter(entry => entry.command.name === 'pr-cockpit/ChangePullRequestLabels')
          .map(entry => Schema.decodeUnknownSync(ChangeLabelsArgs)(entry.command.args)),
      ).toEqual([{ pullRequest: target, writeId: 1, add: ['good first issue'], remove: [] }])
      closedAgain.resolve(
        ChangePullRequestLabels,
        gotLabelsMessage(
          LabelMessage.SucceededChangeLabels({
            pullRequest: target,
            writeId: 1,
            change: { add: ['good first issue'], remove: [] },
            output: { _tag: 'Done' },
          }),
        ),
      )
      settleDetailReads(closedAgain, {
        detail: makeFoundDetailPage(detail({ labels: [{ name: 'good first issue', color: '00ff00' }] })),
        checks: makeFoundChecksPage([]),
      })
    }),
  )

  it.effect('toggles a pending label back during a write and the last choice queues one removal, not another addition', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(detail({ labels: [] }))
      openPicker(s)
      const closing = s.click(option('good first issue')).keydown(searchbox(), 'Escape')
      const reopened = closing
        .childEmit(Dialog, pickerIds.dialog, DialogEvents.RequestedOpen({ triggerId: pickerIds.dialog }))
        .resolve(ReadPullRequestLabelCandidates, gotLabelsMessage(LabelMessage.LoadedLabelCandidates({ pullRequest: target, output: found() })))
      reopened.expect(option('good first issue')).toHaveAttribute('aria-selected', 'true').click(option('good first issue')).keydown(searchbox(), 'Escape')
      expect(
        reopened.pending
          .filter(entry => entry.command.name === 'pr-cockpit/ChangePullRequestLabels')
          .map(entry => Schema.decodeUnknownSync(ChangeLabelsArgs)(entry.command.args)),
      ).toEqual([
        { pullRequest: target, writeId: 1, add: ['good first issue'], remove: [] },
        { pullRequest: target, writeId: 2, add: [], remove: ['good first issue'] },
      ])
      reopened.resolve(
        ChangePullRequestLabels,
        gotLabelsMessage(
          LabelMessage.SucceededChangeLabels({
            pullRequest: target,
            writeId: 1,
            change: { add: ['good first issue'], remove: [] },
            output: { _tag: 'Done' },
          }),
        ),
      )
      settleDetailReads(reopened, {
        detail: makeFoundDetailPage(detail({ labels: [{ name: 'good first issue', color: '00ff00' }] })),
        checks: makeFoundChecksPage([]),
      })
      reopened.resolve(
        ChangePullRequestLabels,
        gotLabelsMessage(
          LabelMessage.SucceededChangeLabels({
            pullRequest: target,
            writeId: 2,
            change: { add: [], remove: ['good first issue'] },
            output: { _tag: 'Done' },
          }),
        ),
      )
      settleDetailReads(reopened, {
        detail: makeFoundDetailPage(detail({ labels: [] })),
        checks: makeFoundChecksPage([]),
      })
    }),
  )

  it.effect('says an unknown answer for its label and lets the next read decide', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(detail({ labels: [] }))
      openPicker(s)
      const notified = s
        .click(option('bug'))
        .keydown(searchbox(), 'Escape')
        .resolve(
          ChangePullRequestLabels,
          gotLabelsMessage(
            LabelMessage.SucceededChangeLabels({
              pullRequest: target,
              writeId: 1,
              change: { add: ['bug'], remove: [] },
              output: {
                _tag: 'PartlyChanged',
                refused: [{ name: 'bug', change: 'add', message: 'GitHub did not confirm putting bug on; it may have happened.', unknown: true }],
              },
            }),
          ),
        )
      notified
        .expect(Locator.inside(section, Locator.attr('data-pull-request-label', 'bug')))
        .toExist()
        .expect(Locator.inside(section, HtmlLocator.role('alert')))
        .toHaveText(/Could not tell whether bug went on.*may have happened/)
      const decided = settleDetailReads(notified, {
        detail: makeFoundDetailPage(detail({ labels: [] })),
        checks: makeFoundChecksPage([]),
      })
      decided
        .expect(Locator.inside(section, Locator.attr('data-pull-request-label', 'bug')))
        .toBeAbsent()
        .expect(Locator.inside(section, HtmlLocator.role('alert')))
        .toHaveText(/Could not put bug on.*still not on the pull request after reading it again/)
    }),
  )

  it.effect('shows no Labels section or picker until the pull request detail arrives', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PullRequestDetailPanel, {})
      s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      s.expect(section).toBeAbsent().expect(button('Change labels')).toBeAbsent()
      settleDetailReads(s, { detail: makeFoundDetailPage(detail()), checks: makeFoundChecksPage([]) })
      s.expect(section).toExist()
    }),
  )

  it.effect('shows the failure and reverts only the failed row when a write fails after the picker reopened', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(detail({ labels: [] }))
      openPicker(s)
      const closing = s.click(option('bug')).keydown(searchbox(), 'Escape')
      const reopened = closing
        .childEmit(Dialog, pickerIds.dialog, DialogEvents.RequestedOpen({ triggerId: pickerIds.dialog }))
        .resolve(ReadPullRequestLabelCandidates, gotLabelsMessage(LabelMessage.LoadedLabelCandidates({ pullRequest: target, output: found() })))
      reopened.expect(option('bug')).toHaveAttribute('aria-selected', 'true')
      const failed = reopened.resolve(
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
      failed
        .expect(option('bug'))
        .toHaveAttribute('aria-selected', 'false')
        .expect(Locator.inside(section, HtmlLocator.role('alert')))
        .toHaveText(/Could not put bug on/)
      settleDetailReads(failed, {
        detail: makeFoundDetailPage(detail({ labels: [] })),
        checks: makeFoundChecksPage([]),
      })
    }),
  )
})
