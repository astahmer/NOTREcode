import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { describe, expect, it } from '@effect/vitest'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Effect } from 'effect'
import type { ForgeCapabilities } from '../../../src/domain/forge-capabilities.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import { pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import { makePullRequestActivity, makePullRequestCheck, makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import type { PullRequestDetailOverrides } from '../../support/pull-request-fixtures.ts'
import { DELETE_BRANCH_DIALOG_ID, deleteBranchDialogIdOf } from '../../../src/ui/pull-request-actions/delete-branch-dialog.ts'
import { PULL_REQUEST_ACTIONS_MENU_ID } from '../../../src/ui/pull-request-actions/pull-request-actions-menu.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import {
  makeDetailOutcomePage,
  makeFoundChecksPage,
  makeFoundDetailPage,
  settleActivityRead,
  settleDetailReads,
} from '../../support/ui/pull-request-detail-pages.ts'
import {
  PullRequestDetailPanel,
  ReadPullRequestActivity,
  ReadPullRequestChecks,
  ReadPullRequestDetail,
  ReadPullRequestLinkedThreads,
  ReadPullRequestPanelParams,
  RunPullRequestAction,
} from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { FocusTitleAreaIfFree } from '../../../src/ui/pull-request-detail/focus-title-input.ts'
import { PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'

const target = makePullRequestTarget(7)
const panelKey = pullRequestTargetKey(target)
const finalFocusId = deleteBranchDialogIdOf(panelKey)
const seenHead = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
const detailTimer = 'pull-request-detail-timer:"github.com/octo-org/octo-repo#7"'
const hint = 'The host refused it. Check that you have write access to the source repository and that the branch has not moved since this page loaded.'

const capabilities: ForgeCapabilities = {
  actions: ['merge', 'ready', 'close', 'reopen', 'delete-branch'],
  mergeMethods: ['merge', 'squash', 'rebase'],
}
const noDeleteCapabilities: ForgeCapabilities = {
  actions: ['merge', 'ready', 'close', 'reopen'],
  mergeMethods: ['merge', 'squash', 'rebase'],
}

const deleteDetail = (overrides: PullRequestDetailOverrides = {}) =>
  makePullRequestDetail({
    number: 7,
    title: 'Add the merge queue',
    headBranch: 'merge-queue',
    baseBranch: 'main',
    isCrossRepository: true,
    headRepositoryOwner: 'grace',
    headRepository: 'grace/octo-repo',
    state: 'merged',
    mergedAt: '2026-12-24T15:00:00Z',
    closedAt: '2026-12-24T15:00:00Z',
    headSha: seenHead,
    headBranchExists: true,
    ...overrides,
  })

const reads = [
  ReadPullRequestDetail.make({ pullRequest: target }),
  ReadPullRequestChecks.make({ pullRequest: target }),
  ReadPullRequestLinkedThreads.make({ pullRequest: target }),
  ReadPullRequestActivity.make({ pullRequest: target }),
] as const

const sceneWith = (options: { readonly detail?: PullRequestDetail; readonly capabilities?: ForgeCapabilities } = {}) =>
  Effect.gen(function* () {
    const detail = options.detail ?? deleteDetail()
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, {
      detail: makeFoundDetailPage(detail, undefined, options.capabilities ?? capabilities),
      checks: makeFoundChecksPage([makePullRequestCheck()], detail.headSha),
    })
  })

type PanelScene = Effect.Success<ReturnType<typeof sceneWith>>

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const menuButton = (name: string | RegExp) => HtmlLocator.role('button', { name, hidden: true })
const dialog = Locator.attr('data-pr-delete-branch-dialog')
const description = Locator.attr('data-pr-delete-branch-description')
const confirm = Locator.attr('data-pr-delete-branch-confirm')
const cancel = Locator.attr('data-pr-delete-branch-cancel')
const outcome = Locator.attr('data-pr-action-outcome')
const alert = HtmlLocator.role('alert')
const deleteAction = (expectedHeadSha = seenHead) => PullRequestAction.cases['delete-branch'].make({ expectedHeadSha })

const openMenu = (s: PanelScene) =>
  s.childEmit(Dialog, PULL_REQUEST_ACTIONS_MENU_ID, DialogEvents.RequestedOpen({ triggerId: null })).expectMount(MoveFocusWithArrows({}))

const openDeleteDialog = (s: PanelScene) =>
  openMenu(s)
    .click(menuButton(/Delete branch/u))
    .expect(dialog)
    .toExist()

const titleAreaFocusPanelKey = (s: PanelScene): string | undefined => {
  const args = s.current.pending.find(entry => entry.command.name === 'pr-cockpit/FocusTitleAreaIfFree')?.command.args
  if (typeof args !== 'object' || args === null || !('panelKey' in args)) {
    return undefined
  }
  return typeof args.panelKey === 'string' ? args.panelKey : undefined
}

const settleFocus = (s: PanelScene): PanelScene =>
  s.current.pending.some(entry => entry.command.name === 'pr-cockpit/FocusTitleAreaIfFree')
    ? s.resolve(FocusTitleAreaIfFree, { found: true, focused: true })
    : s

const settleAfterAction = (s: PanelScene, detail: PullRequestDetail) =>
  settleFocus(
    settleDetailReads(s, {
      detail: makeFoundDetailPage(detail, undefined, capabilities),
      checks: makeFoundChecksPage([makePullRequestCheck()], detail.headSha),
    }),
  )

const refresh = (s: PanelScene, detail: PullRequestDetail) =>
  s
    .subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
    .resolve(
      ReadPullRequestDetail,
      PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail, undefined, capabilities) }),
    )

const expectNoDeleteAction = (s: PanelScene): void => {
  expect(s.pending.filter(entry => entry.command.name === 'pr-cockpit/RunPullRequestAction')).toEqual([])
}

describe('Delete branch from the detail panel', () => {
  it.effect('offers Delete branch only when the pull request is not open, the branch exists and the viewer may delete it', () =>
    Effect.gen(function* () {
      const merged = yield* sceneWith()
      merged.expect(button('More pull request actions')).toExist()

      const closed = yield* sceneWith({ detail: deleteDetail({ state: 'closed' }) })
      closed.expect(button('More pull request actions')).toExist()

      const open = yield* sceneWith({ detail: deleteDetail({ state: 'open' }) })
      open.expect(button('More pull request actions')).toBeAbsent()

      const gone = yield* sceneWith({ detail: deleteDetail({ headBranchExists: false }) })
      gone.expect(button('More pull request actions')).toBeAbsent()

      const noRight = yield* sceneWith({
        detail: deleteDetail({
          merge: {
            status: 'clean',
            allowedMergeMethods: ['squash'],
            defaultMergeMethod: 'squash',
            viewerPermissions: ['merge', 'ready'],
            autoMergeAllowed: true,
          },
        }),
      })
      noRight.expect(button('More pull request actions')).toBeAbsent()

      const noCapability = yield* sceneWith({ capabilities: noDeleteCapabilities })
      noCapability.expect(button('More pull request actions')).toBeAbsent()
    }),
  )

  it.effect('hides the entry after a partial detail that says the branch is gone, and the next good read brings it back', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ detail: deleteDetail({ headBranchExists: false }) })
      s.expect(button('More pull request actions')).toBeAbsent()
      refresh(s, deleteDetail({ headBranchExists: true }))
        .expect(button('More pull request actions'))
        .toExist()
    }),
  )

  it.effect('opens the confirmation window with the pinned branch and head repository, and Cancel closes it without sending anything', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ detail: deleteDetail({ headBranch: 'feat/cleanup' }) })
      const opened = openDeleteDialog(s)
      const descriptionId = opened.all(description)[0]?.attrs?.id
      expect(descriptionId).toBeTruthy()
      opened
        .expect(Locator.tag('dialog'))
        .toHaveAttribute('id', finalFocusId)
        .expect(Locator.tag('dialog'))
        .toHaveAttribute('aria-describedby', descriptionId ?? '')
        .expect(Locator.text('Delete branch feat/cleanup?'))
        .toExist()
        .expect(description)
        .toHaveText('This deletes feat/cleanup from grace/octo-repo. Local branches and worktrees are not changed.')
        .expect(confirm)
        .toHaveText('Confirm')
        .expect(confirm)
        .toHaveAttribute('class', buttonClasses.danger)
      opened.click(cancel).expect(dialog).toBeAbsent()
      opened
        .expect(button('More pull request actions'))
        .toHaveAttribute('data-final-focus', finalFocusId)
        .expect(Locator.attr('data-panel-header'))
        .toHaveAttribute('data-final-focus', false)
      expectNoDeleteAction(opened)
    }),
  )

  it.effect(
    'keeps the confirmation window open on a press outside, and Escape closes it without sending anything and returns focus to the actions button',
    () =>
      Effect.gen(function* () {
        const s = yield* sceneWith()
        const pressed = openDeleteDialog(s)
        pressed.childEmit(Dialog, DELETE_BRANCH_DIALOG_ID, DialogEvents.RequestedClose({ reason: 'outside-press' }))
        pressed.expect(dialog).toExist().expect(Locator.text('Delete branch merge-queue?')).toExist()
        expectNoDeleteAction(pressed)

        pressed.childEmit(Dialog, DELETE_BRANCH_DIALOG_ID, DialogEvents.RequestedClose({ reason: 'escape-key' }))
        pressed.expect(dialog).toBeAbsent().expect(button('More pull request actions')).toHaveAttribute('data-final-focus', finalFocusId)
        expectNoDeleteAction(pressed)
      }),
  )

  it.effect('deletes pinned to the head commit shown, shows Deleting branch... while running, then Branch deleted and removes the entry', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = openDeleteDialog(s)
      const action = deleteAction()
      opened
        .click(confirm)
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
        .expect(dialog)
        .toBeAbsent()
      const running = openMenu(opened)
      running
        .expect(menuButton(/Deleting branch\.\.\./u))
        .toHaveAttribute('aria-busy', 'true')
        .expect(menuButton(/Deleting branch\.\.\./u))
        .toBeDisabled()
      running
        .resolve(RunPullRequestAction, PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action, output: { _tag: 'Done' } }))
        .expectExact(...reads)
        .expect(outcome)
        .toHaveText('Branch deleted')
      const settled = settleAfterAction(running, deleteDetail({ headBranchExists: false }))
      settled.expect(button('More pull request actions')).toBeAbsent()
    }),
  )

  it.effect('moves focus to the title area when the deletion removes the actions button', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = openDeleteDialog(s)
      const action = deleteAction()
      const answered = opened
        .click(confirm)
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
        .resolve(RunPullRequestAction, PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action, output: { _tag: 'Done' } }))
      answered.expect(outcome).toHaveText('Branch deleted')
      const settled = settleDetailReads(answered, {
        detail: makeFoundDetailPage(deleteDetail({ headBranchExists: false }), undefined, capabilities),
        checks: makeFoundChecksPage([makePullRequestCheck()], seenHead),
      })
      settled
        .expect(button('More pull request actions'))
        .toBeAbsent()
        .expect(Locator.attr('data-panel-header'))
        .toHaveAttribute('data-final-focus', finalFocusId)
        .expect(Locator.attr('data-panel-header'))
        .toHaveAttribute('tabindex', '-1')
      expect(titleAreaFocusPanelKey(settled)).toBe(panelKey)
      expectNoDeleteAction(settled)
      settleFocus(settled).expect(button('More pull request actions')).toBeAbsent()
    }),
  )

  it.effect('moves focus to the title area after Done when an earlier read already says the branch is gone', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = openDeleteDialog(s)
      const action = deleteAction()
      const confirmed = opened
        .click(confirm)
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
        .expect(dialog)
        .toBeAbsent()
      const during = refresh(confirmed, deleteDetail({ headBranchExists: false }))
      during.expect(dialog).toBeAbsent()
      expect(titleAreaFocusPanelKey(during)).toBeUndefined()
      const done = during.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action, output: { _tag: 'Done' } }),
      )
      const settled = settleDetailReads(done, {
        detail: makeFoundDetailPage(deleteDetail({ headBranchExists: false }), undefined, capabilities),
        checks: makeFoundChecksPage([makePullRequestCheck()], seenHead),
      })
      settled
        .expect(button('More pull request actions'))
        .toBeAbsent()
        .expect(Locator.attr('data-panel-header'))
        .toHaveAttribute('data-final-focus', finalFocusId)
        .expect(Locator.attr('data-panel-header'))
        .toHaveAttribute('tabindex', '-1')
      expect(titleAreaFocusPanelKey(settled)).toBe(panelKey)
      settleFocus(settled).expect(button('More pull request actions')).toBeAbsent()
    }),
  )

  it.effect('keeps the title field when the deletion ends while the title is being edited, without stealing its focus', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ detail: deleteDetail({ viewerMayEdit: true }) })
      const editing = s.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
      const opened = openDeleteDialog(editing)
      const action = deleteAction()
      const sent = opened
        .click(confirm)
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
        .resolve(RunPullRequestAction, PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action, output: { _tag: 'Done' } }))
      const settled = settleDetailReads(sent, {
        detail: makeFoundDetailPage(deleteDetail({ viewerMayEdit: true, headBranchExists: false }), undefined, capabilities),
        checks: makeFoundChecksPage([makePullRequestCheck()], seenHead),
      })
      settled
        .expect(button('More pull request actions'))
        .toBeAbsent()
        .expect(Locator.attr('data-panel-header'))
        .toHaveAttribute('data-final-focus', false)
        .expect(Locator.attr('data-pr-title-input'))
        .toHaveAttribute('data-final-focus', finalFocusId)
        .expect(Locator.attr('data-pr-title-input'))
        .toHaveValue('Add the merge queue')
      expect(titleAreaFocusPanelKey(settled)).toBe(panelKey)
      settled.resolve(FocusTitleAreaIfFree, { found: true, focused: false }).expect(Locator.attr('data-pr-title-input')).toHaveValue('Add the merge queue')
    }),
  )

  it.effect('keeps showing and sending the pinned values when a refresh arrives while the window is open', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ detail: deleteDetail({ headBranch: 'old-branch', headRepository: 'grace/old-repo', headSha: seenHead }) })
      const opened = openDeleteDialog(s)
      const updated = deleteDetail({ headBranch: 'new-branch', headRepository: 'grace/new-repo', headSha: pushedHead })
      const refreshed = refresh(opened, updated)
      refreshed
        .expect(Locator.text('Delete branch old-branch?'))
        .toExist()
        .expect(description)
        .toHaveText('This deletes old-branch from grace/old-repo. Local branches and worktrees are not changed.')
      const action = deleteAction(seenHead)
      const sent = settleActivityRead(refreshed, makePullRequestActivity({ headSha: pushedHead }))
        .click(confirm)
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
      const answered = sent.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
          pullRequest: target,
          action,
          output: { _tag: 'HeadMoved', headSha: pushedHead },
        }),
      )
      settleAfterAction(answered, updated)
    }),
  )

  it.effect.each([
    { what: 'the branch is gone', overrides: { headBranchExists: false } },
    { what: 'the pull request is open again', overrides: { state: 'open' as const } },
    {
      what: 'the viewer may no longer delete it',
      overrides: {
        merge: {
          status: 'clean' as const,
          allowedMergeMethods: ['squash'] as const,
          defaultMergeMethod: 'squash' as const,
          viewerPermissions: ['merge', 'ready'] as const,
          autoMergeAllowed: true,
        },
      },
    },
  ])('closes the window without sending when a refresh says $what', ({ overrides }) =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = openDeleteDialog(s)
      const refreshed = refresh(opened, deleteDetail(overrides))
      refreshed.expect(dialog).toBeAbsent()
      expectNoDeleteAction(refreshed)
    }),
  )

  it.effect('reaches the page in its own words for each refusal, with the hint and no Retry', () =>
    Effect.gen(function* () {
      const cases = [
        {
          output: { _tag: 'Blocked' as const, message: 'The source branch is a default or base branch and cannot be deleted here.' },
          expected: 'Could not delete this branch: The source branch is a default or base branch and cannot be deleted here.',
        },
        {
          output: { _tag: 'Blocked' as const, message: 'Branch protection on grace/octo-repo does not allow merge-queue to be deleted.' },
          expected: 'Could not delete this branch: Branch protection on grace/octo-repo does not allow merge-queue to be deleted.',
        },
        {
          output: { _tag: 'Blocked' as const, message: 'Pull request #12 is still open and uses this branch.' },
          expected: 'Could not delete this branch: Pull request #12 is still open and uses this branch.',
        },
        {
          output: {
            _tag: 'NotPermitted' as const,
            message: 'Your GitHub permissions on grace/octo-repo do not let you delete branch merge-queue.',
          },
          expected: 'Could not delete this branch: Your GitHub permissions on grace/octo-repo do not let you delete branch merge-queue.',
        },
      ]
      for (const example of cases) {
        const s = yield* sceneWith()
        const opened = openDeleteDialog(s)
        const action = deleteAction()
        const answered = opened
          .click(confirm)
          .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
          .resolve(RunPullRequestAction, PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action, output: example.output }))
          .expect(alert)
          .toHaveText(`${example.expected} ${hint}`)
        answered.expect(button('Retry')).toBeAbsent()
        settleAfterAction(answered, deleteDetail())
      }
    }),
  )

  it.effect('refuses a branch with commits not in the pull request with T3’s words and no Review new commits', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = openDeleteDialog(s)
      const action = deleteAction()
      const answered = opened
        .click(confirm)
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
            pullRequest: target,
            action,
            output: { _tag: 'Blocked', message: 'The source branch has new commits and was not deleted.' },
          }),
        )
      answered
        .expect(alert)
        .toHaveText(`Could not delete this branch: The source branch has new commits and was not deleted. ${hint}`)
        .expect(button('Review new commits'))
        .toBeAbsent()
        .expect(button('Retry'))
        .toBeAbsent()
      settleAfterAction(answered, deleteDetail())
    }),
  )

  it.effect.each([
    {
      what: 'not found',
      page: makeDetailOutcomePage({ _tag: 'NotFound', message: 'GitHub shows no pull request github.com/octo-org/octo-repo#7' }),
    },
    {
      what: 'sign in required',
      page: makeDetailOutcomePage({
        _tag: 'SignInRequired',
        host: ForgeHost.make('github.com'),
        forgeName: 'GitHub',
        reason: 'signed-out',
        message: 'Nobody is signed in to GitHub with the GitHub CLI.',
        hint: 'Run `gh auth login --hostname github.com`.',
      }),
    },
  ])('clears the confirmation when a read answers $what, so it does not reopen when the pull request returns', ({ page }) => {
    return Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = openDeleteDialog(s)
      const away = opened
        .subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
        .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page }))
      away.expect(dialog).toBeAbsent()
      const back = away
        .subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
        .resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
            page: makeFoundDetailPage(deleteDetail(), undefined, capabilities),
          }),
        )
      settleActivityRead(back, makePullRequestActivity({ headSha: seenHead }))
        .expect(dialog)
        .toBeAbsent()
        .expect(button('More pull request actions'))
        .toExist()
      expectNoDeleteAction(back)
    })
  })

  it.effect('says a lost answer is unknown without claiming the branch remains, with no hint and no Retry', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = openDeleteDialog(s)
      const action = deleteAction()
      const message = 'GitHub did not confirm whether branch merge-queue was deleted from grace/octo-repo on octo-org/octo-repo#7.'
      const lost = opened
        .click(confirm)
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
            pullRequest: target,
            action,
            output: {
              _tag: 'ForgeRequestFailed',
              host: ForgeHost.make('github.com'),
              forgeName: 'GitHub',
              message,
              unknown: true,
            },
          }),
        )
      lost
        .expect(alert)
        .toHaveText(`Could not delete this branch: GitHub could not do it: ${message} The result is unknown: look at the pull request list first.`)
        .expect(Locator.text(hint))
        .toBeAbsent()
        .expect(button('Retry'))
        .toBeAbsent()
      settleAfterAction(lost, deleteDetail())
    }),
  )

  it.effect('keeps the pinned action on Retry after a known failure, and a branch already gone reads as Branch deleted', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = openDeleteDialog(s)
      const action = deleteAction()
      const failed = opened
        .click(confirm)
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
        .resolve(
          RunPullRequestAction,
          PullRequestDetailPanelMessage.SucceededRunPullRequestAction({
            pullRequest: target,
            action,
            output: {
              _tag: 'ForgeRequestFailed',
              host: ForgeHost.make('github.com'),
              forgeName: 'GitHub',
              message: 'GitHub request failed: graphql answered 502',
            },
          }),
        )
      failed
        .expect(alert)
        .toHaveText('Could not delete this branch: GitHub could not do it: GitHub request failed: graphql answered 502')
        .expect(button('Retry'))
        .toExist()
      const afterRefresh = settleAfterAction(failed, deleteDetail({ headBranchExists: false }))
      afterRefresh
        .expect(button('More pull request actions'))
        .toBeAbsent()
        .click(button('Retry'))
        .expectExact(RunPullRequestAction.make({ pullRequest: target, action }))
      const retried = afterRefresh.resolve(
        RunPullRequestAction,
        PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest: target, action, output: { _tag: 'Done' } }),
      )
      retried.expect(outcome).toHaveText('Branch deleted').expect(alert).toBeAbsent()
      settleAfterAction(retried, deleteDetail({ headBranchExists: false }))
        .expect(button('More pull request actions'))
        .toBeAbsent()
    }),
  )
})
