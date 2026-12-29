import '../../support/no-network.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { describe, expect, it } from '@effect/vitest'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { DateTime, Effect } from 'effect'
import type { ForgeCapabilities, MergeMethod } from '../../../src/domain/forge-capabilities.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import type { PullRequestMergeFacts } from '../../../src/domain/pull-request-detail.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import type { LinkedThread } from '../../../src/domain/thread-pull-request-link.ts'
import { makePullRequestActivity, makePullRequestCheck, makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import type { PullRequestDetailOverrides } from '../../support/pull-request-fixtures.ts'
import {
  inlineConfirmArmedKey,
  inlineConfirmEscapeKey,
  inlineConfirmExpiredKey,
  inlineConfirmGuardKey,
} from '../../../src/ui/pull-request-actions/inline-confirm.ts'
import { PULL_REQUEST_ACTIONS_MENU_ID, PullRequestActionsMenuMessage } from '../../../src/ui/pull-request-actions/pull-request-actions-menu.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  RunPullRequestAction,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { PullRequestDetailUnreadable } from '../../../src/ui/queries/get-pull-request-detail.ts'
import { GITHUB_CAPABILITIES, makeFoundChecksPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'

const target = makePullRequestTarget(7)
const seenHead = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
const scopeKey = 'github.com/octo-org/octo-repo#7'
const detailTimer = `pull-request-detail-timer:${JSON.stringify(scopeKey)}`
const host = ForgeHost.make('github.com')

const capabilities: ForgeCapabilities = {
  actions: [...GITHUB_CAPABILITIES.actions, 'enable-auto-merge', 'disable-auto-merge'],
  mergeMethods: ['merge', 'squash', 'rebase'],
}
const permissions = ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge'] as const

const mergeFacts = (overrides: Partial<PullRequestMergeFacts> = {}): PullRequestMergeFacts => ({
  status: 'blocked',
  allowedMergeMethods: ['merge', 'squash', 'rebase'],
  defaultMergeMethod: 'squash',
  viewerPermissions: [...permissions],
  autoMergeAllowed: true,
  ...overrides,
})

const detailOf = (overrides: PullRequestDetailOverrides = {}) => {
  const { merge, ...rest } = overrides
  return makePullRequestDetail({
    number: 7,
    title: 'Add the merge queue',
    headBranch: 'merge-queue',
    baseBranch: 'main',
    headSha: seenHead,
    merge: merge ?? mergeFacts(),
    ...rest,
  })
}

const reads = [
  ReadPullRequestDetail.make({ pullRequest: target }),
  ReadPullRequestChecks.make({ pullRequest: target }),
  ReadPullRequestLinkedThreads.make({ pullRequest: target }),
  ReadPullRequestActivity.make({ pullRequest: target }),
] as const

const pendingChecks = () => [makePullRequestCheck({ status: 'pending' })]
const linkedThread = (id: string, title: string, at: string): LinkedThread => ({ threadId: ThreadId.make(id), title, linkedAt: DateTime.makeUnsafe(at) })

const sceneWith = (
  options: {
    readonly detail?: ReturnType<typeof detailOf>
    readonly checks?: ReadonlyArray<ReturnType<typeof makePullRequestCheck>>
    readonly linkedThreads?: ReadonlyArray<LinkedThread>
    readonly capabilities?: ForgeCapabilities
  } = {},
) =>
  Effect.gen(function* () {
    const detail = options.detail ?? detailOf()
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, {
      detail: makeFoundDetailPage(detail, undefined, options.capabilities ?? capabilities),
      checks: makeFoundChecksPage(options.checks ?? pendingChecks(), detail.headSha),
      ...(options.linkedThreads === undefined ? null : { linkedThreads: options.linkedThreads }),
    })
  })

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const menuButton = (name: string | RegExp) => HtmlLocator.role('button', { name, hidden: true })
const menuRadio = (name: string) => HtmlLocator.role('radio', { name, hidden: true })
const menu = Locator.attr('data-pr-actions-menu')

const enableAutoMerge = (method: MergeMethod, expectedHeadSha = seenHead) => PullRequestAction.cases['enable-auto-merge'].make({ method, expectedHeadSha })
const disableAutoMerge = PullRequestAction.cases['disable-auto-merge'].make({})

const openMenu = (s: Effect.Success<ReturnType<typeof sceneWith>>) =>
  s.childEmit(Dialog, PULL_REQUEST_ACTIONS_MENU_ID, DialogEvents.RequestedOpen({ triggerId: null })).expectMount(MoveFocusWithArrows({}))

const guardEnable = (s: Effect.Success<ReturnType<typeof sceneWith>>) =>
  s.subscription(
    inlineConfirmGuardKey({ scopeKey, actionId: 'enable-auto-merge', confirmable: false }),
    PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({
      message: PullRequestActionsMenuMessage.Confirmable({ scopeKey, actionId: 'enable-auto-merge' }),
    }),
  )

const refreshDetail = (
  s: Effect.Success<ReturnType<typeof sceneWith>>,
  overrides: PullRequestDetailOverrides = {},
  options: { readonly capabilities?: ForgeCapabilities } = {},
) => {
  const detail = detailOf(overrides)
  const read = s.subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer()).resolve(
    ReadPullRequestDetail,
    PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
      page: makeFoundDetailPage(detail, undefined, options.capabilities ?? capabilities),
    }),
  )
  const pendingActivity = read.pending.find(entry => entry.command.name === 'pr-cockpit/ReadPullRequestActivity')
  return pendingActivity === undefined
    ? read
    : read.resolve(
        ReadPullRequestActivity,
        PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({
          page: { answer: { _tag: 'Found', activity: makePullRequestActivity({ headSha: detail.headSha }), fetchedAt: detail.updatedAt }, receivedAtMillis: 1 },
        }),
      )
}

const runEnable = (
  s: Effect.Success<ReturnType<typeof sceneWith>>,
  action: PullRequestAction,
  output: Parameters<typeof PullRequestDetailPanelMessage.SucceededRunPullRequestAction>[0]['output'],
) => s.resolve(RunPullRequestAction, PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action, output }))

const finishAction = (
  s: Effect.Success<ReturnType<typeof sceneWith>>,
  action: PullRequestAction,
  output: Parameters<typeof PullRequestDetailPanelMessage.SucceededRunPullRequestAction>[0]['output'] = { _tag: 'Done' },
  overrides: PullRequestDetailOverrides = {},
) => {
  const detail = detailOf(overrides)
  const after = s.resolve(RunPullRequestAction, PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action, output }))
  return settleDetailReads(after, {
    detail: makeFoundDetailPage(detail, undefined, capabilities),
    checks: makeFoundChecksPage([], detail.headSha),
  })
}

describe('auto-merge primary control and badge', () => {
  it.effect('offers Auto-merge on the primary control when checks are not passing and the pull request cannot merge at once', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      s.expect(Locator.attr('data-pr-action'))
        .toHaveAttribute('data-pr-action', 'enable-auto-merge')
        .expect(button('Auto-merge (squash and merge)'))
        .toExist()
        .expect(button('Auto-merge (squash and merge)'))
        .toHaveText('Auto-merge')
      expect(
        s.all(Locator.inside(button('Auto-merge (squash and merge)'), Locator.attr('class'))).some(node => node.attrs?.['class']?.includes(iconMasks.merge)),
      ).toBe(true)
    }),
  )

  it.effect('uses the repository default and selected method in the button name, and shows the armed badge with its tooltip', () =>
    Effect.gen(function* () {
      const rebaseDefault = yield* sceneWith({ detail: detailOf({ merge: mergeFacts({ defaultMergeMethod: 'rebase' }) }) })
      rebaseDefault.expect(button('Auto-merge (rebase and merge)')).toExist()

      const armed = yield* sceneWith({ detail: detailOf({ autoMerge: { method: 'squash' } }) })
      armed
        .expect(Locator.attr('data-pr-action'))
        .toHaveAttribute('data-pr-action', 'auto-merge-armed')
        .expect(HtmlLocator.role('img', { name: 'Auto-merge (squash and merge)' }))
        .toHaveText('Auto-merge (squash and merge)')
        .expect(HtmlLocator.role('img', { name: 'Auto-merge (squash and merge)' }))
        .toHaveAttribute('data-tip', 'Auto-merge (squash and merge): the host will merge this on its own once its requirements are met')
        .expect(button(/^Auto-merge \(/u))
        .toBeAbsent()
    }),
  )

  it.effect('keeps conflicting and draft controls before auto-merge, still showing the badge beside them, and hides the badge once merged', () =>
    Effect.gen(function* () {
      const draft = yield* sceneWith({ detail: detailOf({ isDraft: true, autoMerge: { method: 'merge' } }) })
      draft
        .expect(Locator.attr('data-pr-action'))
        .toHaveAttribute('data-pr-action', 'ready')
        .expect(button('Ready for review'))
        .toExist()
        .expect(HtmlLocator.role('img', { name: 'Auto-merge (merge)' }))
        .toExist()

      const merged = yield* sceneWith({
        detail: detailOf({ state: 'merged', mergedAt: '2026-12-13T10:00:00Z', closedAt: '2026-12-13T10:00:00Z', autoMerge: { method: 'merge' } }),
      })
      merged.expect(Locator.attr('data-pr-action')).toHaveAttribute('data-pr-action', 'status').expect(Locator.attr('data-pr-auto-merge-badge')).toBeAbsent()
    }),
  )

  it.effect('leaves today’s merge control when only optional checks fail and the pull request can merge at once', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ detail: detailOf({ merge: mergeFacts({ status: 'unstable' }) }), checks: [makePullRequestCheck()] })
      s.expect(Locator.attr('data-pr-action'))
        .toHaveAttribute('data-pr-action', 'merge')
        .expect(button('Merge'))
        .toExist()
        .expect(button(/^Auto-merge \(/u))
        .toBeAbsent()
    }),
  )

  it.effect('does not offer Auto-merge on the primary control when no check has reported, but leaves Enable auto-merge in the menu', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ checks: [] })
      s.expect(Locator.attr('data-pr-action'))
        .toHaveAttribute('data-pr-action', 'status')
        .expect(button(/^Auto-merge \(/u))
        .toBeAbsent()
      openMenu(s).expect(menuButton('Enable auto-merge')).toExist()
    }),
  )

  it.effect('keeps Fix checks as the main control with Enable auto-merge in the menu and the armed badge beside it', () =>
    Effect.gen(function* () {
      const checks = [makePullRequestCheck({ status: 'failure' })]
      const threads = [linkedThread('t1', 'Fix failing test', '2026-12-13T09:00:00Z')]
      const off = yield* sceneWith({ checks, linkedThreads: threads })
      off
        .expect(Locator.attr('data-pr-action'))
        .toHaveAttribute('data-pr-action', 'fix')
        .expect(button('Fix checks'))
        .toExist()
        .expect(button(/^Auto-merge \(/u))
        .toBeAbsent()
      openMenu(off).expect(menuButton('Merge now')).toExist().expect(menuButton('Enable auto-merge')).toExist().expect(menuRadio('Squash and merge')).toExist()

      const on = yield* sceneWith({ detail: detailOf({ autoMerge: { method: 'squash' } }), checks, linkedThreads: threads })
      on.expect(Locator.attr('data-pr-action'))
        .toHaveAttribute('data-pr-action', 'fix')
        .expect(button('Fix checks'))
        .toExist()
        .expect(HtmlLocator.role('img', { name: 'Auto-merge (squash and merge)' }))
        .toExist()
      openMenu(on).expect(menuButton('Merge now')).toExist().expect(menuButton('Disable auto-merge')).toExist().expect(menuRadio('Squash and merge')).toExist()
    }),
  )
})

describe('auto-merge confirmation on the primary button', () => {
  it.effect('arms on the first press, pins the head seen then, runs on the second, shows Enabling… while it runs, then says Auto-merge enabled', () =>
    Effect.gen(function* () {
      const action = enableAutoMerge('squash')
      const s = yield* sceneWith()
      s.click(button('Auto-merge (squash and merge)'))
        .expect(button('Confirm auto-merge?'))
        .toExist()
        .expect(button('Confirm auto-merge?'))
        .toHaveAttribute('aria-label', 'Confirm auto-merge?')
        .expect(Locator.attr('data-pr-inline-confirm-armed', inlineConfirmArmedKey({ scopeKey, actionId: 'enable-auto-merge' })))
        .toExist()
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)

      guardEnable(s)
        .click(button('Confirm auto-merge?'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
        .expect(button('Enabling…'))
        .toHaveAttribute('aria-busy', 'true')
        .expect(button('Enabling…'))
        .toHaveAttribute('disabled', '')
      s.resolve(RunPullRequestAction, PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action, output: { _tag: 'Done' } }))
        .expectExact(...reads)
        .expect(Locator.attr('data-pr-action-outcome'))
        .toHaveText('Auto-merge enabled')
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detailOf({ autoMerge: { method: 'squash' } }), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
        .expect(Locator.attr('data-pr-action'))
        .toHaveAttribute('data-pr-action', 'auto-merge-armed')
    }),
  )

  it.effect('ignores a quick double click on the main Auto-merge button and disarms on four held Enter repeats, then confirms after the guard delay', () =>
    Effect.gen(function* () {
      const action = enableAutoMerge('squash')
      const s = yield* sceneWith()
      const armed = s.click(button('Auto-merge (squash and merge)')).expect(button('Confirm auto-merge?')).toExist()
      armed.click(button('Confirm auto-merge?')).expectIgnored()
      armed.expect(button('Confirm auto-merge?')).toExist()
      expect(armed.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)

      const confirmed = guardEnable(armed)
        .click(button('Confirm auto-merge?'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
      finishAction(confirmed, action)

      const held = yield* sceneWith()
      let step = guardEnable(held.click(button('Auto-merge (squash and merge)')).expect(button('Confirm auto-merge?')).toExist())
      for (let repeat = 0; repeat < 4; repeat += 1) {
        step = step
          .keydown(button(repeat === 0 ? 'Confirm auto-merge?' : 'Auto-merge (squash and merge)'), 'Enter', { repeat: true })
          .expectDefaultPrevented(true)
        step.expect(button('Auto-merge (squash and merge)')).toExist().expect(button('Confirm auto-merge?')).toBeAbsent()
        expect(step.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
      }
    }),
  )

  it.effect('disarms when a refresh brings a new head, sends nothing, and arms again at the new head', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      s.click(button('Auto-merge (squash and merge)')).expect(button('Confirm auto-merge?')).toExist()
      const moved = refreshDetail(s, { headSha: pushedHead })
      moved
        .expect(button('Confirm auto-merge?'))
        .toBeAbsent()
        .expect(button('Auto-merge (squash and merge)'))
        .toExist()
        .expect(Locator.attr('data-pr-inline-confirm-armed'))
        .toBeAbsent()
      expect(moved.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)

      const armedAgain = guardEnable(moved.click(button('Auto-merge (squash and merge)')).expect(button('Confirm auto-merge?')).toExist())
        .click(button('Confirm auto-merge?'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: enableAutoMerge('squash', pushedHead) }))
      finishAction(armedAgain, enableAutoMerge('squash', pushedHead), { _tag: 'Done' }, { headSha: pushedHead })
    }),
  )

  it.effect('disarms on Escape, window blur, element blur and three seconds', () =>
    Effect.gen(function* () {
      const escape = yield* sceneWith()
      escape.click(button('Auto-merge (squash and merge)')).expect(button('Confirm auto-merge?')).toExist()
      const escapeArmed = { scopeKey, actionId: 'enable-auto-merge', confirmable: false }
      escape
        .subscription(
          inlineConfirmEscapeKey(escapeArmed),
          PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({ message: PullRequestActionsMenuMessage.Disarmed() }),
        )
        .expect(button('Confirm auto-merge?'))
        .toBeAbsent()
        .expect(button('Auto-merge (squash and merge)'))
        .toExist()

      const blurredWindow = yield* sceneWith()
      blurredWindow.click(button('Auto-merge (squash and merge)')).expect(button('Confirm auto-merge?')).toExist()
      blurredWindow.fireWindow('blur').expect(button('Confirm auto-merge?')).toBeAbsent().expect(button('Auto-merge (squash and merge)')).toExist()

      const blurredElement = yield* sceneWith()
      blurredElement.click(button('Auto-merge (squash and merge)')).expect(button('Confirm auto-merge?')).toExist()
      blurredElement
        .blur(button('Confirm auto-merge?'))
        .expect(button('Confirm auto-merge?'))
        .toBeAbsent()
        .expect(button('Auto-merge (squash and merge)'))
        .toExist()

      const expired = yield* sceneWith()
      expired.click(button('Auto-merge (squash and merge)')).expect(button('Confirm auto-merge?')).toExist()
      const armed = { scopeKey, actionId: 'enable-auto-merge', confirmable: false }
      expired
        .subscription(
          inlineConfirmExpiredKey(armed),
          PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({ message: PullRequestActionsMenuMessage.Expired(armed) }),
        )
        .expect(button('Confirm auto-merge?'))
        .toBeAbsent()
    }),
  )

  it.effect('shows a refusal with the failure title and reads the pull request again, and keeps the maybe-happened retry on a lost answer', () =>
    Effect.gen(function* () {
      const action = enableAutoMerge('squash')
      const refused = yield* sceneWith()
      guardEnable(refused.click(button('Auto-merge (squash and merge)'))).click(button('Confirm auto-merge?'))
      runEnable(refused, action, {
        _tag: 'Blocked',
        message: 'Pull request is already mergeable',
      })
        .expectExact(...reads)
        .expect(HtmlLocator.role('alert'))
        .toHaveText(
          'Could not turn on auto-merge: Pull request is already mergeable. The host refused it. Check that this repository allows auto-merge, that you have write access, and that there is something left for it to wait on.',
        )
      settleDetailReads(refused, {
        detail: makeFoundDetailPage(detailOf(), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })

      const lost = yield* sceneWith()
      guardEnable(lost.click(button('Auto-merge (squash and merge)'))).click(button('Confirm auto-merge?'))
      runEnable(lost, action, {
        _tag: 'ForgeRequestFailed',
        host,
        forgeName: 'GitHub',
        unknown: true,
        message:
          'GitHub did not confirm turning on auto-merge for octo-org/octo-repo#7, which may have happened: GitHub request failed: graphql answered 502. Read the pull request again before you retry.',
      })
        .expect(HtmlLocator.role('alert'))
        .toHaveText(
          'Could not turn on auto-merge: GitHub could not do it: GitHub did not confirm turning on auto-merge for octo-org/octo-repo#7, which may have happened: GitHub request failed: graphql answered 502. Read the pull request again before you retry. The result is unknown: look at the pull request list first.',
        )
        .expect(button('Retry'))
        .toExist()
      settleDetailReads(lost, {
        detail: makeFoundDetailPage(detailOf(), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
      const retried = lost.click(button('Retry')).expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
      finishAction(retried, action)
    }),
  )

  it.effect('replaces a lost auto-merge failure with success when a later read shows the enabled or disabled state', () =>
    Effect.gen(function* () {
      const enable = enableAutoMerge('squash')
      const enabled = yield* sceneWith()
      guardEnable(enabled.click(button('Auto-merge (squash and merge)'))).click(button('Confirm auto-merge?'))
      const enableFailure = runEnable(enabled, enable, {
        _tag: 'ForgeRequestFailed',
        host,
        forgeName: 'GitHub',
        unknown: true,
        message: 'GitHub did not confirm turning on auto-merge for octo-org/octo-repo#7, which may have happened.',
      })
      enableFailure.expect(HtmlLocator.role('alert')).toExist().expect(button('Retry')).toExist()
      settleDetailReads(enableFailure, {
        detail: makeFoundDetailPage(detailOf({ autoMerge: { method: 'squash' } }), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
        .expect(Locator.attr('data-pr-action-outcome'))
        .toHaveText('Auto-merge enabled')
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(button('Retry'))
        .toBeAbsent()

      const disabled = yield* sceneWith({ detail: detailOf({ autoMerge: { method: 'squash' } }) })
      openMenu(disabled).click(menuButton('Disable auto-merge'))
      const disableFailure = disabled.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action: disableAutoMerge,
          output: {
            _tag: 'ForgeRequestFailed',
            host,
            forgeName: 'GitHub',
            unknown: true,
            message: 'GitHub did not confirm turning off auto-merge for octo-org/octo-repo#7, which may have happened.',
          },
        }),
      )
      disableFailure.expect(HtmlLocator.role('alert')).toExist().expect(button('Retry')).toExist()
      settleDetailReads(disableFailure, {
        detail: makeFoundDetailPage(detailOf({ autoMerge: null }), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
        .expect(Locator.attr('data-pr-action-outcome'))
        .toHaveText('Auto-merge disabled')
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(button('Retry'))
        .toBeAbsent()
    }),
  )

  it.effect('clears an auto-merge outcome and its Retry when a read shows the pull request merged with auto-merge still set', () =>
    Effect.gen(function* () {
      const enable = enableAutoMerge('squash')
      const enabled = yield* sceneWith()
      guardEnable(enabled.click(button('Auto-merge (squash and merge)'))).click(button('Confirm auto-merge?'))
      const done = enabled.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: enable, output: { _tag: 'Done' } }),
      )
      done.expect(Locator.attr('data-pr-action-outcome')).toHaveText('Auto-merge enabled')
      settleDetailReads(done, {
        detail: makeFoundDetailPage(
          detailOf({
            state: 'merged',
            mergedAt: '2026-12-13T10:00:00Z',
            closedAt: '2026-12-13T10:00:00Z',
            autoMerge: { method: 'squash' },
          }),
          undefined,
          capabilities,
        ),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
        .expect(Locator.attr('data-pr-action-outcome'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-status-line'))
        .toHaveText('Merged')

      const failed = yield* sceneWith()
      guardEnable(failed.click(button('Auto-merge (squash and merge)'))).click(button('Confirm auto-merge?'))
      const failure = runEnable(failed, enable, {
        _tag: 'ForgeRequestFailed',
        host,
        forgeName: 'GitHub',
        unknown: true,
        message: 'GitHub did not confirm turning on auto-merge for octo-org/octo-repo#7, which may have happened.',
      })
      failure.expect(button('Retry')).toExist()
      settleDetailReads(failure, {
        detail: makeFoundDetailPage(
          detailOf({
            state: 'merged',
            mergedAt: '2026-12-13T10:00:00Z',
            closedAt: '2026-12-13T10:00:00Z',
            autoMerge: { method: 'squash' },
          }),
          undefined,
          capabilities,
        ),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
        .expect(Locator.attr('data-pr-action-outcome'))
        .toBeAbsent()
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(button('Retry'))
        .toBeAbsent()
        .expect(Locator.attr('data-pr-status-line'))
        .toHaveText('Merged')
    }),
  )

  it.effect('keeps a lost enable failure when a later read shows auto-merge on with another method', () =>
    Effect.gen(function* () {
      const squash = enableAutoMerge('squash')
      const s = yield* sceneWith()
      guardEnable(s.click(button('Auto-merge (squash and merge)'))).click(button('Confirm auto-merge?'))
      const failed = runEnable(s, squash, {
        _tag: 'ForgeRequestFailed',
        host,
        forgeName: 'GitHub',
        unknown: true,
        message: 'GitHub did not confirm turning on auto-merge for octo-org/octo-repo#7, which may have happened.',
      })
      const settled = settleDetailReads(failed, {
        detail: makeFoundDetailPage(detailOf({ autoMerge: { method: 'rebase' } }), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
      settled
        .expect(HtmlLocator.role('alert'))
        .toHaveText(/^Could not turn on auto-merge:.*The result is unknown/u)
        .expect(button('Retry'))
        .toExist()
    }),
  )

  it.effect('shows the present HeadMoved words and the Review new commits path', () =>
    Effect.gen(function* () {
      const action = enableAutoMerge('squash')
      const s = yield* sceneWith()
      guardEnable(s.click(button('Auto-merge (squash and merge)'))).click(button('Confirm auto-merge?'))
      runEnable(s, action, { _tag: 'HeadMoved', headSha: pushedHead })
        .expect(HtmlLocator.role('alert'))
        .toHaveText('New commits were pushed since you opened this dialog.')
        .expect(button('Review new commits'))
        .toExist()
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detailOf(), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
    }),
  )

  it.effect('releases the confirmation when a refresh changes the method and pins the method and head at the first press', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      s.click(button('Auto-merge (squash and merge)')).expect(button('Confirm auto-merge?')).toExist()
      const moved = refreshDetail(s, {
        merge: mergeFacts({ status: 'blocked', allowedMergeMethods: ['rebase'], defaultMergeMethod: 'rebase' }),
      })
      moved.expect(button('Confirm auto-merge?')).toBeAbsent().expect(button('Auto-merge (rebase and merge)')).toExist()
      expect(moved.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
      moved.click(button('Auto-merge (rebase and merge)')).expect(button('Confirm auto-merge?')).toExist()
      expect(moved.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)
      const action = enableAutoMerge('rebase')
      guardEnable(moved)
        .click(button('Confirm auto-merge?'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
      finishAction(moved, action, { _tag: 'Done' }, { merge: mergeFacts({ status: 'blocked', allowedMergeMethods: ['rebase'], defaultMergeMethod: 'rebase' }) })
    }),
  )

  it.effect('hides the old control after enable or disable succeeds until the new detail arrives, and brings it back when the read fails', () =>
    Effect.gen(function* () {
      const action = enableAutoMerge('squash')
      const enabled = yield* sceneWith()
      guardEnable(enabled.click(button('Auto-merge (squash and merge)'))).click(button('Confirm auto-merge?'))
      enabled
        .resolve(RunPullRequestAction, PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action, output: { _tag: 'Done' } }))
        .expectExact(...reads)
        .expect(Locator.attr('data-pr-action-outcome'))
        .toHaveText('Auto-merge enabled')
        .expect(button('Auto-merge (squash and merge)'))
        .toBeAbsent()
        .expect(button('Confirm auto-merge?'))
        .toBeAbsent()
      settleDetailReads(enabled, {
        detail: new PullRequestDetailUnreadable({ message: 'the connection dropped' }),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
        .expect(button('Auto-merge (squash and merge)'))
        .toExist()
        .expect(Locator.attr('data-pr-action-outcome'))
        .toBeAbsent()

      const disabled = yield* sceneWith({ detail: detailOf({ autoMerge: { method: 'squash' } }) })
      openMenu(disabled).click(menuButton('Disable auto-merge'))
      disabled
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: disableAutoMerge, output: { _tag: 'Done' } }),
        )
        .expectExact(...reads)
        .expect(Locator.attr('data-pr-action-outcome'))
        .toHaveText('Auto-merge disabled')
        .expect(Locator.attr('data-pr-auto-merge-badge'))
        .toBeAbsent()
      settleDetailReads(disabled, {
        detail: new PullRequestDetailUnreadable({ message: 'the connection dropped' }),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
        .expect(Locator.attr('data-pr-auto-merge-badge'))
        .toExist()
        .expect(Locator.attr('data-pr-action-outcome'))
        .toBeAbsent()
    }),
  )

  it.effect('clears the settling success when the first read after the answer says auto-merge is not on, and makes the menu usable', () =>
    Effect.gen(function* () {
      const action = enableAutoMerge('squash')
      const s = yield* sceneWith()
      const running = guardEnable(s.click(button('Auto-merge (squash and merge)')).expect(button('Confirm auto-merge?')).toExist())
        .click(button('Confirm auto-merge?'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
      const settled = running.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action, output: { _tag: 'Done' } }),
      )
      settled.expect(Locator.attr('data-pr-action-outcome')).toHaveText('Auto-merge enabled')
      const cleared = settleDetailReads(settled, {
        detail: makeFoundDetailPage(detailOf(), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
      cleared.expect(Locator.attr('data-pr-action-outcome')).toBeAbsent().expect(button('Auto-merge (squash and merge)')).toExist()
      openMenu(cleared)
        .expect(Locator.inside(menu, menuButton('Merge now')))
        .toHaveAttribute('disabled', false)
        .click(menuButton('Merge now'))
        .expect(menu)
        .toBeAbsent()
        .expect(Locator.attr('data-pr-merge-dialog'))
        .toExist()
        .click(Locator.attr('data-pr-merge-cancel'))
    }),
  )
})

describe('auto-merge in the actions menu', () => {
  it.effect('offers Merge now and the method radio group when the primary control is Auto-merge, without Enable auto-merge again', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      openMenu(s)
        .expect(menuButton('Merge now'))
        .toExist()
        .expect(menuButton('Enable auto-merge'))
        .toBeAbsent()
        .expect(menuButton('Disable auto-merge'))
        .toBeAbsent()
        .expect(menuRadio('Squash and merge'))
        .toHaveAttribute('aria-checked', 'true')
        .expect(menuRadio('Merge'))
        .toHaveAttribute('aria-checked', 'false')
        .expect(menuRadio('Rebase and merge'))
        .toHaveAttribute('aria-checked', 'false')
    }),
  )

  it.effect('opens the present merge window from Merge now, pinned to the head seen and on the selected method', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      openMenu(s).click(menuRadio('Rebase and merge')).expect(menu).toBeAbsent().expect(button('Auto-merge (rebase and merge)')).toExist()
      openMenu(s).click(menuButton('Merge now')).expect(menu).toBeAbsent().expect(Locator.attr('data-pr-merge-dialog')).toExist()
      expect(s.all(Locator.attr('data-pr-merge-method')).map(node => [node.attrs?.['data-pr-merge-method'], node.props?.['checked']])).toEqual([
        ['merge', false],
        ['squash', false],
        ['rebase', true],
      ])
      const mergeAction = PullRequestAction.cases.merge.make({ method: 'rebase', expectedHeadSha: seenHead })
      const submitted = s.submit(Locator.tag('form')).expectExact(RunPullRequestAction.make({ pullRequest: target, action: mergeAction }))
      finishAction(submitted, mergeAction, { _tag: 'Done' }, { state: 'merged', mergedAt: '2026-12-13T10:00:00Z', closedAt: '2026-12-13T10:00:00Z' })
    }),
  )

  it.effect('shows Merged after Merge now under an enable-auto-merge primary and an armed auto-merge badge', () =>
    Effect.gen(function* () {
      const merging = PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: seenHead })
      const opening = yield* sceneWith()
      const submitted = openMenu(opening)
        .click(menuButton('Merge now'))
        .submit(Locator.tag('form'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: merging }))
      const merged = submitted.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: merging, output: { _tag: 'Done' } }),
      )
      merged.expect(Locator.attr('data-pr-action-outcome')).toHaveText('Merged').expect(button('Auto-merge (squash and merge)')).toBeAbsent()
      settleDetailReads(merged, {
        detail: makeFoundDetailPage(detailOf({ state: 'merged', mergedAt: '2026-12-13T10:00:00Z', closedAt: '2026-12-13T10:00:00Z' }), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })

      const armed = yield* sceneWith({ detail: detailOf({ autoMerge: { method: 'squash' } }) })
      const submittedArmed = openMenu(armed)
        .click(menuButton('Merge now'))
        .submit(Locator.tag('form'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: merging }))
      const mergedArmed = submittedArmed.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: merging, output: { _tag: 'Done' } }),
      )
      mergedArmed.expect(Locator.attr('data-pr-action-outcome')).toHaveText('Merged').expect(button('Auto-merge (squash and merge)')).toBeAbsent()
      settleDetailReads(mergedArmed, {
        detail: makeFoundDetailPage(
          detailOf({
            state: 'merged',
            mergedAt: '2026-12-13T10:00:00Z',
            closedAt: '2026-12-13T10:00:00Z',
            autoMerge: { method: 'squash' },
          }),
          undefined,
          capabilities,
        ),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
    }),
  )

  it.effect('starts the radio group and Merge now on the armed auto-merge method instead of the repository default', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ detail: detailOf({ autoMerge: { method: 'rebase' } }) })
      openMenu(s)
        .expect(menuRadio('Rebase and merge'))
        .toHaveAttribute('aria-checked', 'true')
        .expect(menuRadio('Squash and merge'))
        .toHaveAttribute('aria-checked', 'false')
      openMenu(s).click(menuButton('Merge now')).expect(menu).toBeAbsent().expect(Locator.attr('data-pr-merge-dialog')).toExist()
      expect(s.all(Locator.attr('data-pr-merge-method')).map(node => [node.attrs?.['data-pr-merge-method'], node.props?.['checked']])).toEqual([
        ['merge', false],
        ['squash', false],
        ['rebase', true],
      ])
      s.click(Locator.attr('data-pr-merge-cancel'))
    }),
  )

  it.effect('opens the primary merge window on the method selected in the menu', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ detail: detailOf({ merge: mergeFacts({ status: 'clean' }) }), checks: [makePullRequestCheck()] })
      s.expect(Locator.attr('data-pr-action')).toHaveAttribute('data-pr-action', 'merge')
      openMenu(s).click(menuRadio('Rebase and merge')).expect(menu).toBeAbsent()
      s.click(button('Merge')).expect(Locator.attr('data-pr-merge-dialog')).toExist()
      expect(s.all(Locator.attr('data-pr-merge-method')).map(node => [node.attrs?.['data-pr-merge-method'], node.props?.['checked']])).toEqual([
        ['merge', false],
        ['squash', false],
        ['rebase', true],
      ])
      s.click(Locator.attr('data-pr-merge-cancel'))
    }),
  )

  it.effect('keeps the selected method while the pull request is the same and falls back to the default when it is no longer allowed', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      openMenu(s).click(menuRadio('Rebase and merge')).expect(button('Auto-merge (rebase and merge)')).toExist()

      const fallback = refreshDetail(s, { merge: mergeFacts({ allowedMergeMethods: ['merge', 'squash'] }) })
      fallback.expect(button('Auto-merge (squash and merge)')).toExist().expect(button('Auto-merge (rebase and merge)')).toBeAbsent()
    }),
  )

  it.effect('offers Enable auto-merge with confirmation when the primary control is something else, and disarms it when the head moves', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ detail: detailOf({ merge: mergeFacts({ status: 'blocked' }) }), checks: [makePullRequestCheck()] })
      s.expect(button('Merge')).toBeAbsent().expect(Locator.attr('data-pr-action')).toHaveAttribute('data-pr-action', 'status')
      openMenu(s).expect(menuButton('Enable auto-merge')).toExist().click(menuButton('Enable auto-merge')).expect(menuButton('Confirm auto-merge?')).toExist()
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)

      const moved = refreshDetail(s, { headSha: pushedHead })
      moved.expect(menuButton('Confirm auto-merge?')).toBeAbsent().expect(menuButton('Enable auto-merge')).toExist()
      expect(moved.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)

      const armedAgain = guardEnable(moved.click(menuButton('Enable auto-merge')))
        .click(menuButton('Confirm auto-merge?'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: enableAutoMerge('squash', pushedHead) }))
      finishAction(armedAgain, enableAutoMerge('squash', pushedHead), { _tag: 'Done' }, { headSha: pushedHead })
    }),
  )

  it.effect('runs Enable auto-merge on the selected method', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ detail: detailOf({ merge: mergeFacts({ status: 'blocked' }) }), checks: [makePullRequestCheck()] })
      openMenu(s).click(menuRadio('Rebase and merge')).expect(menu).toBeAbsent()
      s.expect(Locator.attr('data-pr-action')).toHaveAttribute('data-pr-action', 'status')
      const armed = guardEnable(openMenu(s).click(menuButton('Enable auto-merge')))
        .click(menuButton('Confirm auto-merge?'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: enableAutoMerge('rebase') }))
      finishAction(armed, enableAutoMerge('rebase'), { _tag: 'Done' }, { merge: mergeFacts({ status: 'blocked' }) })
    }),
  )

  it.effect('clears a failed enable and its Retry when another merge method is chosen, and enables the new method', () =>
    Effect.gen(function* () {
      const squash = enableAutoMerge('squash')
      const s = yield* sceneWith()
      guardEnable(s.click(button('Auto-merge (squash and merge)'))).click(button('Confirm auto-merge?'))
      const failed = runEnable(s, squash, {
        _tag: 'ForgeRequestFailed',
        host,
        forgeName: 'GitHub',
        unknown: true,
        message: 'GitHub did not confirm turning on auto-merge for octo-org/octo-repo#7, which may have happened.',
      })
      const settled = settleDetailReads(failed, {
        detail: makeFoundDetailPage(detailOf(), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
      settled.expect(button('Retry')).toExist()

      const afterMethod = openMenu(settled).click(menuRadio('Rebase and merge'))
      afterMethod
        .expect(Locator.attr('data-pr-action-outcome'))
        .toBeAbsent()
        .expect(button('Retry'))
        .toBeAbsent()
        .expect(button('Auto-merge (rebase and merge)'))
        .toExist()
      const rebase = enableAutoMerge('rebase')
      const confirmed = guardEnable(afterMethod.click(button('Auto-merge (rebase and merge)'))).click(button('Confirm auto-merge?'))
      confirmed.expectExact(RunPullRequestAction.make({ pullRequest: target, action: rebase }))
      finishAction(confirmed, rebase)
    }),
  )

  it.effect('keeps the Enable auto-merge words while it runs and disarms a menu confirmation when a refresh changes the method', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ checks: [makePullRequestCheck()] })
      openMenu(s).click(menuButton('Enable auto-merge')).expect(menuButton('Confirm auto-merge?')).toExist()
      const moved = refreshDetail(s, {
        merge: mergeFacts({ status: 'blocked', allowedMergeMethods: ['merge', 'squash', 'rebase'], defaultMergeMethod: 'rebase' }),
      })
      moved.expect(menuButton('Confirm auto-merge?')).toBeAbsent().expect(menuButton('Enable auto-merge')).toExist()
      expect(moved.pending.some(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toBe(false)

      const running = yield* sceneWith({ checks: [makePullRequestCheck()] })
      guardEnable(openMenu(running).click(menuButton('Enable auto-merge')))
        .click(menuButton('Confirm auto-merge?'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: enableAutoMerge('squash') }))
      openMenu(running)
        .expect(Locator.inside(menu, menuButton('Enable auto-merge')))
        .toHaveAttribute('aria-busy', 'true')
        .expect(Locator.inside(menu, menuButton('Enable auto-merge')))
        .toBeDisabled()
        .expect(Locator.inside(menu, menuButton('Enabling…')))
        .toBeAbsent()
      finishAction(running, enableAutoMerge('squash'))
    }),
  )

  it.effect('keeps the person’s chosen method while the armed method stays, and takes a changed armed method over it', () =>
    Effect.gen(function* () {
      const kept = yield* sceneWith({ detail: detailOf({ autoMerge: { method: 'squash' } }) })
      openMenu(kept).click(menuRadio('Merge')).expect(menu).toBeAbsent()
      const sameArmed = refreshDetail(kept, { autoMerge: { method: 'squash' } })
      openMenu(sameArmed).expect(menuRadio('Merge')).toHaveAttribute('aria-checked', 'true')

      const changed = yield* sceneWith({ detail: detailOf({ autoMerge: { method: 'squash' } }) })
      openMenu(changed).click(menuRadio('Merge')).expect(menu).toBeAbsent()
      const newArmed = refreshDetail(changed, { autoMerge: { method: 'rebase' } })
      openMenu(newArmed).expect(menuRadio('Rebase and merge')).toHaveAttribute('aria-checked', 'true')
    }),
  )

  it.effect('runs Disable auto-merge without confirmation, reads again and says Auto-merge disabled', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ detail: detailOf({ autoMerge: { method: 'squash' } }) })
      openMenu(s)
        .click(menuButton('Disable auto-merge'))
        .expect(menu)
        .toBeAbsent()
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action: disableAutoMerge }))
        .expect(button('Disabling…'))
        .toHaveAttribute('disabled', '')
      s.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action: disableAutoMerge, output: { _tag: 'Done' } }),
      )
        .expectExact(...reads)
        .expect(Locator.attr('data-pr-action-outcome'))
        .toHaveText('Auto-merge disabled')
      settleDetailReads(s, {
        detail: makeFoundDetailPage(detailOf({ autoMerge: null }), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
        .expect(button('Auto-merge (squash and merge)'))
        .toExist()
    }),
  )

  it.effect('shows Could not turn off auto-merge with the reason and reads again on refusal, and retries a lost answer', () =>
    Effect.gen(function* () {
      const refused = yield* sceneWith({ detail: detailOf({ autoMerge: { method: 'squash' } }) })
      openMenu(refused).click(menuButton('Disable auto-merge'))
      refused
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
            pullRequest: target,
            action: disableAutoMerge,
            output: {
              _tag: 'Blocked',
              message: 'Pull request is already merged',
            },
          }),
        )
        .expectExact(...reads)
        .expect(HtmlLocator.role('alert'))
        .toHaveText(
          'Could not turn off auto-merge: Pull request is already merged. The host refused it. Check that you have write access, and that the merge has not already happened.',
        )
      settleDetailReads(refused, {
        detail: makeFoundDetailPage(detailOf({ autoMerge: { method: 'squash' } }), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })

      const lost = yield* sceneWith({ detail: detailOf({ autoMerge: { method: 'squash' } }) })
      openMenu(lost).click(menuButton('Disable auto-merge'))
      lost
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
            pullRequest: target,
            action: disableAutoMerge,
            output: {
              _tag: 'ForgeRequestFailed',
              host,
              forgeName: 'GitHub',
              unknown: true,
              message:
                'GitHub did not confirm turning off auto-merge for octo-org/octo-repo#7, which may have happened: GitHub request failed: graphql answered 502. Read the pull request again before you retry.',
            },
          }),
        )
        .expect(HtmlLocator.role('alert'))
        .toHaveText(
          'Could not turn off auto-merge: GitHub could not do it: GitHub did not confirm turning off auto-merge for octo-org/octo-repo#7, which may have happened: GitHub request failed: graphql answered 502. Read the pull request again before you retry. The result is unknown: look at the pull request list first.',
        )
        .expect(button('Retry'))
        .toExist()
      settleDetailReads(lost, {
        detail: makeFoundDetailPage(detailOf({ autoMerge: { method: 'squash' } }), undefined, capabilities),
        checks: makeFoundChecksPage(pendingChecks(), seenHead),
      })
      const retried = lost.click(button('Retry')).expectExact(RunPullRequestAction.make({ pullRequest: target, action: disableAutoMerge }))
      finishAction(retried, disableAutoMerge, { _tag: 'Done' }, { autoMerge: null })
    }),
  )
})
