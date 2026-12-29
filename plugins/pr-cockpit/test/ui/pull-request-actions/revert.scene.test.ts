import '../../support/no-network.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ForgeCapabilities } from '../../../src/domain/forge-capabilities.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import { pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import { makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import type { PullRequestDetailOverrides } from '../../support/pull-request-fixtures.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestDetail,
  ReadPullRequestPanelParams,
  RunPullRequestAction,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { GITHUB_CAPABILITIES, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { inlineConfirmArmedKey, inlineConfirmGuardKey } from '../../../src/ui/pull-request-actions/inline-confirm.ts'
import { PULL_REQUEST_ACTIONS_MENU_ID, PullRequestActionsMenuMessage } from '../../../src/ui/pull-request-actions/pull-request-actions-menu.ts'

const target = makePullRequestTarget(7)
const head = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const revert = PullRequestAction.cases.revert.make({})
const host = ForgeHost.make('github.com')
const hint = 'The host refused it. Check that you have write access and that this pull request was merged on the host.'

const detailOf = (overrides: PullRequestDetailOverrides = {}): PullRequestDetail =>
  makePullRequestDetail({
    number: 7,
    title: 'Add the merge queue',
    headBranch: 'merge-queue',
    baseBranch: 'main',
    headSha: head,
    ...overrides,
  })

const mergedOf = (overrides: PullRequestDetailOverrides = {}) =>
  detailOf({
    state: 'merged',
    mergedAt: '2026-12-13T10:00:00Z',
    closedAt: '2026-12-13T10:00:00Z',
    merge: {
      status: 'clean',
      allowedMergeMethods: ['squash', 'rebase'],
      defaultMergeMethod: 'squash',
      viewerPermissions: ['merge', 'ready', 'close', 'reopen', 'revert'],
      autoMergeAllowed: true,
    },
    ...overrides,
  })

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const menuButton = (name: string | RegExp) => HtmlLocator.role('button', { name, hidden: true })
const menu = Locator.attr('data-pr-actions-menu')
const outcome = Locator.attr('data-pr-action-outcome')

const sceneOf = (detail: PullRequestDetail, capabilities: ForgeCapabilities = GITHUB_CAPABILITIES) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(detail, undefined, capabilities), linkedThreads: [] })
  })

type Scene = Effect.Success<ReturnType<typeof sceneOf>>

const openMenu = (s: Scene) =>
  s.childEmit(Dialog, PULL_REQUEST_ACTIONS_MENU_ID, DialogEvents.RequestedOpen({ triggerId: null })).expectMount(MoveFocusWithArrows({}))

const settleAfterAction = (s: Scene, detail: PullRequestDetail, capabilities: ForgeCapabilities = GITHUB_CAPABILITIES) =>
  settleDetailReads(s, { detail: makeFoundDetailPage(detail, undefined, capabilities), linkedThreads: [] })

const scopeKey = pullRequestTargetKey(target)
const detailTimer = `pull-request-detail-timer:${JSON.stringify(scopeKey)}`
const armedRevert = { scopeKey, actionId: 'revert', confirmable: false }
const armedRevertKey = inlineConfirmArmedKey(armedRevert)
const lostMessage = 'GitHub did not confirm whether the revert pull request for octo-org/octo-repo#7 was opened.'

const guardRevert = (s: Scene) =>
  s.subscription(
    inlineConfirmGuardKey(armedRevert),
    PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({
      message: PullRequestActionsMenuMessage.Confirmable({ scopeKey, actionId: 'revert' }),
    }),
  )

describe('Revert changes menu entry', () => {
  it.effect('is offered only on a merged pull request when the forge and the viewer allow reverting', () =>
    Effect.gen(function* () {
      const open = yield* sceneOf(detailOf())
      open.expect(button('More pull request actions')).toBeAbsent()

      const closed = yield* sceneOf(detailOf({ state: 'closed', closedAt: '2026-12-13T10:00:00Z' }))
      closed.expect(button('More pull request actions')).toBeAbsent()

      const noRight = yield* sceneOf(
        mergedOf({
          merge: {
            status: 'clean',
            allowedMergeMethods: ['squash'],
            defaultMergeMethod: 'squash',
            viewerPermissions: ['merge', 'ready'],
            autoMergeAllowed: true,
          },
        }),
      )
      noRight.expect(button('More pull request actions')).toBeAbsent()

      const noCapability = yield* sceneOf(mergedOf(), { actions: ['merge', 'ready', 'close', 'reopen'], mergeMethods: ['squash', 'rebase'] })
      noCapability.expect(button('More pull request actions')).toBeAbsent()

      const merged = yield* sceneOf(mergedOf())
      const opened = openMenu(merged)
      opened.expect(menu).toExist().expect(menuButton('Revert changes')).toExist()
    }),
  )

  it.effect('arms on Revert changes, ignores a double click, then sends revert once after the guard delay and shows the success note', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(mergedOf())
      const opened = openMenu(s)
        .expect(menuButton('Revert changes'))
        .toExist()
        .click(menuButton('Revert changes'))
        .expect(menuButton('Confirm revert?'))
        .toExist()
        .expect(Locator.attr('data-pr-inline-confirm-armed', armedRevertKey))
        .toExist()
      opened.click(menuButton('Confirm revert?')).expectIgnored()
      opened.expect(menuButton('Confirm revert?')).toExist()
      guardRevert(opened)
        .click(menuButton('Confirm revert?'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: revert }))
        .expect(menu)
        .toBeAbsent()
      s.expect(button('Reverting…')).toHaveAttribute('disabled', '')
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: revert, output: { _tag: 'Done' } }),
      )
        .expect(outcome)
        .toHaveText('Revert pull request opened')
      settleAfterAction(s, mergedOf())
    }),
  )

  it.effect('disarms held Enter on Confirm revert and keeps the entry the same through four repeats without sending a revert', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(mergedOf())
      openMenu(s).click(menuButton('Revert changes')).expect(menuButton('Confirm revert?')).toExist()
      guardRevert(s)
      for (let repeat = 0; repeat < 4; repeat += 1) {
        s.keydown(menuButton(repeat === 0 ? 'Confirm revert?' : 'Revert changes'), 'Enter', { repeat: true }).expectDefaultPrevented(true)
        s.expect(menuButton('Confirm revert?')).toBeAbsent().expect(menuButton('Revert changes')).toExist()
        expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
      }
    }),
  )

  it.effect('keeps Revert changes disabled with its own words while the revert runs', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(mergedOf())
      const opened = openMenu(s).click(menuButton('Revert changes'))
      guardRevert(opened).click(menuButton('Confirm revert?'))
      s.expectExact(RunPullRequestAction.make({ pullRequest: target, action: revert }))
      openMenu(s)
        .expect(Locator.inside(menu, button('Revert changes')))
        .toBeDisabled()
        .expect(Locator.inside(menu, button('Reverting…')))
        .toBeAbsent()
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: revert, output: { _tag: 'Done' } }),
      )
      settleAfterAction(s, mergedOf())
    }),
  )

  it.effect('releases the armed entry and closes the menu when a fresh detail no longer offers Revert changes', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(mergedOf())
      openMenu(s).click(menuButton('Revert changes')).expect(menuButton('Confirm revert?')).toExist()

      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
        .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detailOf()) }))
      s.expect(menu).toBeAbsent().expect(button('More pull request actions')).toBeAbsent()

      s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
        .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(mergedOf()) }))
      s.expect(menu).toBeAbsent().expect(button('More pull request actions')).toExist()
      openMenu(s).expect(menuButton('Revert changes')).toExist().expect(menuButton('Confirm revert?')).toBeAbsent()
    }),
  )

  it.effect('shows a refused revert with T3’s failure title, reason and hint, and no Retry', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(mergedOf())
      const opened = openMenu(s).click(menuButton('Revert changes'))
      guardRevert(opened).click(menuButton('Confirm revert?'))
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action: revert,
          output: { _tag: 'Blocked', message: 'The base branch changed.' },
        }),
      )
        .expect(HtmlLocator.role('alert'))
        .toHaveText(`Could not open a revert pull request: The base branch changed. ${hint}`)
        .expect(button('Retry'))
        .toBeAbsent()
      settleAfterAction(s, mergedOf())
    }),
  )

  it.effect('offers Retry after a known revert failure, without the unknown wording or host hint', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(mergedOf())
      const opened = openMenu(s).click(menuButton('Revert changes'))
      guardRevert(opened).click(menuButton('Confirm revert?'))
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action: revert,
          output: { _tag: 'ForgeRequestFailed', host, forgeName: 'GitHub', message: 'GitHub request failed: graphql answered 502' },
        }),
      )
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Could not open a revert pull request: GitHub could not do it: GitHub request failed: graphql answered 502')
        .expect(button('Retry'))
        .toExist()
      settleAfterAction(s, mergedOf())
      s.click(button('Retry'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: revert }))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: revert, output: { _tag: 'Done' } }),
        )
        .expect(outcome)
        .toHaveText('Revert pull request opened')
      settleAfterAction(s, mergedOf())
    }),
  )

  it.effect('offers Retry when signed out, without the unknown wording or host hint', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(mergedOf())
      const opened = openMenu(s).click(menuButton('Revert changes'))
      guardRevert(opened).click(menuButton('Confirm revert?'))
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action: revert,
          output: {
            _tag: 'SignInRequired',
            host,
            forgeName: 'GitHub',
            reason: 'signed-out',
            message: 'Signed out',
            hint: 'Run `gh auth login`.',
          },
        }),
      )
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Could not open a revert pull request: Signed out. Run `gh auth login`.')
        .expect(button('Retry'))
        .toExist()
      settleAfterAction(s, mergedOf())
    }),
  )

  it.effect('offers no Retry after a lost revert answer and says the result is unknown, to look at the pull request list first', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(mergedOf())
      const opened = openMenu(s).click(menuButton('Revert changes'))
      guardRevert(opened).click(menuButton('Confirm revert?'))
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action: revert,
          output: { _tag: 'ForgeRequestFailed', host, forgeName: 'GitHub', message: lostMessage, unknown: true },
        }),
      )
        .expect(outcome)
        .toHaveAttribute('data-pr-action-outcome', 'failed')
        .expect(HtmlLocator.role('alert'))
        .toHaveText(`Could not open a revert pull request: GitHub could not do it: ${lostMessage} The result is unknown: look at the pull request list first.`)
        .expect(button('Retry'))
        .toBeAbsent()
      settleAfterAction(s, mergedOf())
    }),
  )

  it.effect('treats a revert whose call got no answer as unknown, with no Retry and the result-unknown wording', () =>
    Effect.gen(function* () {
      const s = yield* sceneOf(mergedOf())
      const opened = openMenu(s).click(menuButton('Revert changes'))
      guardRevert(opened).click(menuButton('Confirm revert?'))
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.FailedRunPullRequestAction({ pullRequest: target, action: revert, message: 'Lost the connection to NOTREcode' }),
      )
        .expect(outcome)
        .toHaveAttribute('data-pr-action-outcome', 'failed')
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Could not open a revert pull request: Lost the connection to NOTREcode. The result is unknown: look at the pull request list first.')
        .expect(button('Retry'))
        .toBeAbsent()
      settleAfterAction(s, mergedOf())
    }),
  )
})
