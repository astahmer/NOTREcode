import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { PullRequestTarget, pullRequestTargetKey } from '../../../src/domain/pull-request-target.ts'
import { makePullRequestDetail, makePullRequestTarget, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import type { PullRequestDetailOverrides } from '../../support/pull-request-fixtures.ts'
import { makeFoundChecksPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { PullRequestDetailPanel, ReadPullRequestDetail, ReadPullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { FocusTitleInputIfFree } from '../../../src/ui/pull-request-detail/focus-title-input.ts'
import { gotTitleEditMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { EditPullRequestTitle } from '../../../src/ui/pull-request-detail/pull-request-title-edit-commands.ts'
import { TitleEditMessage, TitleSaveRequest } from '../../../src/ui/pull-request-detail/pull-request-title-edit.ts'
import { TitleEditButtonRef, TitleEditInputRef } from '../../../src/ui/pull-request-detail/pull-request-title-editor.ts'

const target = makePullRequestTarget(7)
const detailTimer = 'pull-request-detail-timer:"github.com/octo-org/octo-repo#7"'

const detailOf = (overrides: PullRequestDetailOverrides = {}) =>
  makePullRequestDetail({
    number: 7,
    title: 'Add the merge queue',
    headBranch: 'merge-queue',
    baseBranch: 'main',
    viewerMayEdit: true,
    ...overrides,
  })

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const textbox = (name: string | RegExp) => HtmlLocator.role('textbox', { name })
const input = () => textbox('Pull request title')
const titleInputFocus = [FocusTitleInputIfFree, { found: true, focused: true }] as const

const savedPage = (title: string) => makeFoundDetailPage(detailOf({ title }))

const sceneWith = (overrides: PullRequestDetailOverrides = {}) =>
  Effect.gen(function* () {
    const detail = detailOf(overrides)
    const s = yield* HtmlScene.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, {
      detail: makeFoundDetailPage(detail),
      checks: makeFoundChecksPage([], detail.headSha),
      linkedThreads: [],
    })
  })

type PendingStep = {
  readonly current: {
    readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }>
  }
}

const pendingTitleSave = (s: PendingStep): TitleSaveRequest | undefined => {
  const entry = s.current.pending.find(each => each.command.name === 'pr-cockpit/EditPullRequestTitle')
  return entry === undefined ? undefined : Schema.decodeUnknownSync(TitleSaveRequest)(entry.command.args)
}

const pendingFocusKey = (s: PendingStep): string | undefined => {
  const args = s.current.pending.find(entry => entry.command.name === 'HtmlCommand.focus')?.command.args
  if (typeof args !== 'object' || args === null || !('ref' in args)) {
    return undefined
  }
  const ref = args.ref
  return typeof ref === 'object' && ref !== null && 'key' in ref && typeof ref.key === 'string' ? ref.key : undefined
}

describe('PullRequestDetailPanel title editor', () => {
  it.effect('shows no pencil without the right to edit, and says the title plainly', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith({ viewerMayEdit: false })
      s.expect(button('Edit title')).toBeAbsent()
      s.expect(HtmlLocator.role('heading', { level: 1 })).toHaveText('Add the merge queue')
    }),
  )

  it.effect('shows the pencil and edits the title when the detail comes back from a renamed repository', () =>
    Effect.gen(function* () {
      const openedTarget = PullRequestTarget.make({ ...target, repository: 'old-org/repo' })
      const renamed = detailOf({ repository: makeRepositoryRef({ owner: 'new-org', name: 'repo' }) })
      const s = yield* HtmlScene.make(PullRequestDetailPanel, {})
      s.resolve(
        ReadPullRequestPanelParams,
        PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(openedTarget) }),
      )
      const loaded = settleDetailReads(s, {
        detail: makeFoundDetailPage(renamed),
        checks: makeFoundChecksPage([], renamed.headSha),
        linkedThreads: [],
      })
      loaded.expect(button('Edit title')).toExist()
      const opened = loaded.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
      const saving = opened
        .type(input(), 'Title for the moved repository')
        .click(button('Save'))
        .emitted(IslandEvents.TitleChanged({ title: '#7 Title for the moved repository' }))
      const request = pendingTitleSave(saving)!
      expect(request).toEqual({
        pullRequest: openedTarget,
        saveId: 1,
        title: 'Title for the moved repository',
        draft: 'Title for the moved repository',
        expectedTitle: 'Add the merge queue',
      })
      const done = saving
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output: { _tag: 'Done' } })))
        .expectExact(ReadPullRequestDetail.make({ pullRequest: openedTarget }))
        .resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
            pullRequest: openedTarget,
            page: makeFoundDetailPage({ ...renamed, title: 'Title for the moved repository' }),
          }),
        )
      done.expectNone()
      done.expect(HtmlLocator.role('heading', { level: 1 })).toHaveText('Title for the moved repository')
    }),
  )

  it.effect('opens a focused title input from Edit title, with Cancel and Save on the right and the pencil only with the right', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      s.expect(button('Edit title')).toExist()
      const opened = s.click(button('Edit title')).expect(input()).toHaveValue('Add the merge queue').expect(input()).toHaveAttribute('maxlength', '256')
      expect(pendingFocusKey(opened)).toBe(TitleEditInputRef.at(pullRequestTargetKey(target)).key)
      opened.expect(button('Edit title')).toBeAbsent()
      opened.expect(Locator.attr('data-pr-title-input')).toHaveAttribute('data-pr-title-input', pullRequestTargetKey(target))
      opened.resolve(HtmlCommand.Focus, { found: true })
      opened.expect(button('Cancel')).toExist()
      opened.expect(button('Save')).toExist()
    }),
  )

  it.effect('saves with Enter, closes at once with the new title, tells the page, and focuses the pencil', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = s.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
      const saved = opened
        .type(input(), 'New title')
        .keydown(input(), 'Enter')
        .emitted(IslandEvents.TitleChanged({ title: '#7 New title' }))

      expect(saved.defaultPrevented).toBe(true)
      expect(pendingTitleSave(saved)).toEqual({
        pullRequest: target,
        saveId: 1,
        title: 'New title',
        draft: 'New title',
        expectedTitle: 'Add the merge queue',
      })
      saved.expect(input()).toBeAbsent()
      saved.expect(HtmlLocator.role('heading', { level: 1 })).toHaveText('New title')
      expect(pendingFocusKey(saved)).toBe(TitleEditButtonRef.at(pullRequestTargetKey(target)).key)

      const request = pendingTitleSave(saved)!
      saved
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output: { _tag: 'Done' } })))
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
        .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: savedPage('New title') }))
        .expectNone()
      saved.expect(HtmlLocator.role('heading', { level: 1 })).toHaveText('New title')
    }),
  )

  it.effect('saves with the Save button', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = s.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
      const saved = opened
        .type(input(), 'Button title')
        .click(button('Save'))
        .emitted(IslandEvents.TitleChanged({ title: '#7 Button title' }))

      const request = pendingTitleSave(saved)!
      expect(request).toMatchObject({ title: 'Button title', draft: 'Button title', expectedTitle: 'Add the merge queue' })
      saved
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output: { _tag: 'Done' } })))
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
        .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: savedPage('Button title') }))
        .expectNone()
    }),
  )

  it.effect('cancels with Escape without writing and focuses the pencil', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = s.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
      const cancelled = opened.type(input(), 'Something else').keydown(input(), 'Escape')

      expect(cancelled.defaultPrevented).toBe(true)
      expect(pendingTitleSave(cancelled)).toBeUndefined()
      cancelled.expect(input()).toBeAbsent()
      cancelled.expect(HtmlLocator.role('heading', { level: 1 })).toHaveText('Add the merge queue')
      expect(pendingFocusKey(cancelled)).toBe(TitleEditButtonRef.at(pullRequestTargetKey(target)).key)
      cancelled.resolve(HtmlCommand.Focus, { found: true }).expectNone()
    }),
  )

  it.effect('ignores Enter and Escape during IME composition', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = s.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
      const composing = opened.type(input(), 'Title さん', { composing: true })

      composing.keydown(input(), 'Enter', { composing: true }).expectIgnored().expectDefaultPrevented(false)
      composing.expect(input()).toHaveValue('Title さん')
      composing.expect(input()).toExist()
      expect(pendingTitleSave(composing)).toBeUndefined()

      composing.keydown(input(), 'Escape', { composing: true }).expectIgnored().expectDefaultPrevented(false)
      composing.expect(input()).toHaveValue('Title さん')
      composing.expect(input()).toExist()

      const saved = composing.keydown(input(), 'Enter').emitted(IslandEvents.TitleChanged({ title: '#7 Title さん' }))
      const request = pendingTitleSave(saved)!
      expect(request).toMatchObject({ title: 'Title さん', draft: 'Title さん', expectedTitle: 'Add the merge queue' })
      saved
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output: { _tag: 'Done' } })))
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
        .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: savedPage('Title さん') }))
        .expectNone()
    }),
  )

  it.effect('disables Save when the title is empty, and closes without a write on Enter', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = s.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
      const empty = opened.type(input(), '   ')

      empty.expect(button('Save')).toHaveAttribute('disabled', '')
      const closed = empty.keydown(input(), 'Enter')
      expect(closed.defaultPrevented).toBe(true)
      expect(pendingTitleSave(closed)).toBeUndefined()
      closed.expect(input()).toBeAbsent()
      closed.expect(HtmlLocator.role('heading', { level: 1 })).toHaveText('Add the merge queue')
      expect(pendingFocusKey(closed)).toBe(TitleEditButtonRef.at(pullRequestTargetKey(target)).key)
      closed.resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('closes without a write when the title is unchanged apart from spaces', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = s.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
      const unchanged = opened.type(input(), '  Add the merge queue  ').click(button('Save'))

      expect(pendingTitleSave(unchanged)).toBeUndefined()
      unchanged.expect(input()).toBeAbsent()
      unchanged.expect(HtmlLocator.role('heading', { level: 1 })).toHaveText('Add the merge queue')
      expect(pendingFocusKey(unchanged)).toBe(TitleEditButtonRef.at(pullRequestTargetKey(target)).key)
      unchanged.resolve(HtmlCommand.Focus, { found: true }).expectNone()
    }),
  )

  it.effect('reopens the editor with the typed text kept when the save fails, says why, and puts the old title back', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = s.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
      const saving = opened
        .type(input(), '  My new title  ')
        .click(button('Save'))
        .emitted(IslandEvents.TitleChanged({ title: '#7 My new title' }))
      const request = pendingTitleSave(saving)!
      const failed = saving
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(
          EditPullRequestTitle,
          gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output: { _tag: 'Blocked', message: 'The repository is archived.' } })),
        )
        .emitted(IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }))

      failed.expect(input()).toHaveValue('  My new title  ')
      failed.expect(Locator.attr('data-pr-title-edit-error')).toHaveText(/The title could not be saved.*The repository is archived\./u)
      expect(failed.current.pending.find(entry => entry.command.name === 'pr-cockpit/FocusTitleInputIfFree')?.command.args).toEqual({
        panelKey: pullRequestTargetKey(target),
      })
      failed.resolve(...titleInputFocus)

      const reopened = failed.click(button('Cancel'))
      reopened.expect(input()).toBeAbsent()
      reopened.expect(HtmlLocator.role('heading', { level: 1 })).toHaveText('Add the merge queue')
      reopened.resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('shows the host’s fallback words when the failure gives no reason', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = s.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
      const saving = opened
        .type(input(), 'My new title')
        .click(button('Save'))
        .emitted(IslandEvents.TitleChanged({ title: '#7 My new title' }))
      const request = pendingTitleSave(saving)!
      const failed = saving
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.FailedSave({ request, message: '' })))
        .emitted(IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }))

      failed.expect(Locator.attr('data-pr-title-edit-error')).toHaveText(/The title could not be saved.*The host refused the new title\./u)
      failed.resolve(...titleInputFocus)
    }),
  )

  it.effect('reopens with the typed text and the current title on ChangedOnForge, then saves again compared with that current title', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = s.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
      const saving = opened
        .type(input(), 'My new title')
        .click(button('Save'))
        .emitted(IslandEvents.TitleChanged({ title: '#7 My new title' }))
      const first = pendingTitleSave(saving)!
      const changed = saving
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(
          EditPullRequestTitle,
          gotTitleEditMessage(TitleEditMessage.SucceededSave({ request: first, output: { _tag: 'ChangedOnForge', current: 'The title on GitHub, whole' } })),
        )
        .emitted(IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }))

      changed.expect(input()).toHaveValue('My new title')
      changed.expect(Locator.attr('data-pr-title-edit-changed')).toHaveText(/The title changed on GitHub since this edit began\..*The title on GitHub, whole/u)
      expect(changed.current.pending.some(entry => entry.command.name === 'pr-cockpit/FocusTitleInputIfFree')).toBe(true)
      const focused = changed.resolve(...titleInputFocus)

      const again = focused.click(button('Save')).emitted(IslandEvents.TitleChanged({ title: '#7 My new title' }))
      expect(pendingTitleSave(again)).toEqual({
        pullRequest: target,
        saveId: 2,
        title: 'My new title',
        draft: 'My new title',
        expectedTitle: 'The title on GitHub, whole',
      })
      const second = pendingTitleSave(again)!
      const done = again
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request: second, output: { _tag: 'Done' } })))
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
        .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: savedPage('My new title') }))

      done.expect(input()).toBeAbsent()
      done.expect(HtmlLocator.role('heading', { level: 1 })).toHaveText('My new title')
      done.expectNone()
    }),
  )

  it.effect(
    'keeps the text typed after opening the editor again while a save was in flight when that save fails, and shows the failed title and reason beside it',
    () =>
      Effect.gen(function* () {
        const s = yield* sceneWith()
        const opened = s.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
        const saving = opened
          .type(input(), 'First title')
          .click(button('Save'))
          .emitted(IslandEvents.TitleChanged({ title: '#7 First title' }))
        const request = pendingTitleSave(saving)!
        const reopened = saving
          .resolve(HtmlCommand.Focus, { found: true })
          .click(button('Edit title'))
          .resolve(HtmlCommand.Focus, { found: true })
          .type(input(), 'Second title')
        const failed = reopened
          .resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.FailedSave({ request, message: 'Lost the connection' })))
          .emitted(IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }))

        failed.expect(input()).toHaveValue('Second title')
        failed.expect(Locator.attr('data-pr-title-edit-error')).toHaveText(/The title could not be saved.*Lost the connection.*First title/u)
        failed.expect(button('Save')).toHaveAttribute('disabled', false)
        failed.resolve(...titleInputFocus)
        failed.expect(input()).toHaveValue('Second title')
      }),
  )

  it.effect('keeps the typed text and the title it was opened with through a background refresh', () =>
    Effect.gen(function* () {
      const s = yield* sceneWith()
      const opened = s.click(button('Edit title')).resolve(HtmlCommand.Focus, { found: true })
      const typed = opened.type(input(), 'My draft')
      const refreshed = typed
        .subscription(detailTimer, PullRequestDetailPanelMessage.TickedDetailTimer())
        .resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({
            page: makeFoundDetailPage(detailOf({ title: 'Renamed elsewhere on GitHub' }), PAGE_RECEIVED_AT + 1000),
          }),
        )
        .emitted(IslandEvents.TitleChanged({ title: '#7 Renamed elsewhere on GitHub' }))

      refreshed.expect(input()).toHaveValue('My draft')
      const saving = refreshed.click(button('Save')).emitted(IslandEvents.TitleChanged({ title: '#7 My draft' }))
      const request = pendingTitleSave(saving)!
      expect(request).toMatchObject({
        title: 'My draft',
        draft: 'My draft',
        expectedTitle: 'Add the merge queue',
      })
      saving
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output: { _tag: 'Done' } })))
        .expectExact(ReadPullRequestDetail.make({ pullRequest: target }))
        .resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: savedPage('My draft') }))
        .expectNone()
    }),
  )
})
