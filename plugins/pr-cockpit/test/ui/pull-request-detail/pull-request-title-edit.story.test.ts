import '../../support/no-network.ts'
import { HtmlCommand } from '@effect/ui/html'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeFoundChecksPage, makeFoundDetailPage, settleDetailReads } from '../../support/ui/pull-request-detail-pages.ts'
import { PullRequestDetailPanel, ReadPullRequestDetail, ReadPullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-detail-panel.ts'
import { FocusTitleInputIfFree } from '../../../src/ui/pull-request-detail/focus-title-input.ts'
import { gotTitleEditMessage, PullRequestDetailPanelMessage } from '../../../src/ui/pull-request-detail/pull-request-detail-panel-message.ts'
import { writePullRequestPanelParams } from '../../../src/ui/pull-request-detail/pull-request-panel-params.ts'
import { EditPullRequestTitle } from '../../../src/ui/pull-request-detail/pull-request-title-edit-commands.ts'
import { initialTitleEditState, TitleEditMessage } from '../../../src/ui/pull-request-detail/pull-request-title-edit.ts'
import type { TitleSaveRequest } from '../../../src/ui/pull-request-detail/pull-request-title-edit.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const detail = makePullRequestDetail({ number: 7, title: 'Add the merge queue' })
const otherDetail = makePullRequestDetail({ number: 8, title: 'Another pull request' })

const storyWith = () =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestDetailPanel, {})

    s.resolve(ReadPullRequestPanelParams, PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
    return settleDetailReads(s, { detail: makeFoundDetailPage(detail), checks: makeFoundChecksPage([], detail.headSha), linkedThreads: [] })
  })

const titleMessage = (message: TitleEditMessage) => PullRequestDetailPanelMessage.GotTitleEditMessage({ message })
const titleInputFocus = [FocusTitleInputIfFree, { found: true, focused: true }] as const

const openAndSave = () =>
  Effect.gen(function* () {
    const s = yield* storyWith()

    s.send(titleMessage(TitleEditMessage.ClickedEdit({ title: 'Add the merge queue' })))
    s.resolve(HtmlCommand.Focus, { found: true })
    s.send(titleMessage(TitleEditMessage.TypedTitle({ text: 'New title' })))
    s.send(titleMessage(TitleEditMessage.ClickedSave())).emitted(IslandEvents.TitleChanged({ title: '#7 New title' }))
    const request: TitleSaveRequest = {
      pullRequest: target,
      saveId: 1,
      title: 'New title',
      draft: 'New title',
      expectedTitle: 'Add the merge queue',
    }
    expect(s.current.pending.find(each => each.command.name === 'pr-cockpit/EditPullRequestTitle')?.command.args).toEqual(request)
    s.resolve(HtmlCommand.Focus, { found: true })
    return { s, request }
  })

const settleOther = (s: Effect.Success<ReturnType<typeof storyWith>>) => {
  s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
  return settleDetailReads(s, {
    detail: makeFoundDetailPage(otherDetail),
    checks: makeFoundChecksPage([], otherDetail.headSha),
    linkedThreads: [],
  })
}

describe('PullRequestDetailPanel title edit story', () => {
  it.effect('closes the editor without writing when another pull request opens in the panel', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(titleMessage(TitleEditMessage.ClickedEdit({ title: 'Add the merge queue' })))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.send(titleMessage(TitleEditMessage.TypedTitle({ text: 'My draft' })))

      const moved = settleOther(s)
      expect(moved.model.titleEdit).toEqual(initialTitleEditState)
      expect(moved.pending.some(entry => entry.command.name === 'pr-cockpit/EditPullRequestTitle')).toBe(false)
      expect(moved.model.tabTitle).toBe('#8 Another pull request')
    }),
  )

  it.effect('drops a save answer that ends after the panel moved to another pull request', () =>
    Effect.gen(function* () {
      const { s, request } = yield* openAndSave()
      const moved = settleOther(s)
      expect(moved.model.titleEdit).toEqual({ ...initialTitleEditState, nextSaveId: 1 })
      moved.resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output: { _tag: 'Done' } })))
      expect(moved.model.titleEdit).toEqual({ ...initialTitleEditState, nextSaveId: 1 })
      expect(moved.model.tabTitle).toBe('#8 Another pull request')
      expect(moved.current.emitted).toEqual([])
    }),
  )

  it.effect('does not reopen the old editor when a failed save ends after the panel moved on', () =>
    Effect.gen(function* () {
      const { s, request } = yield* openAndSave()
      const moved = settleOther(s)
      moved.resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.FailedSave({ request, message: 'Lost the connection' })))
      expect(moved.model.titleEdit).toEqual({ ...initialTitleEditState, nextSaveId: 1 })
      expect(moved.model.tabTitle).toBe('#8 Another pull request')
      expect(moved.current.emitted).toEqual([])
    }),
  )

  it.effect('closes the editor on 7 and lets neither edit nor save start on 8 before its detail answers, with no stale tab title', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      s.send(titleMessage(TitleEditMessage.ClickedEdit({ title: 'Add the merge queue' })))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.send(titleMessage(TitleEditMessage.TypedTitle({ text: 'Draft on seven' })))

      const moved = s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      expect(moved.model.titleEdit.editor).toBeNull()
      expect(moved.model.tabTitle).toBeNull()

      const edited = moved.send(titleMessage(TitleEditMessage.ClickedEdit({ title: 'Add the merge queue' })))
      expect(edited.model.titleEdit.editor).toBeNull()
      expect(edited.current.pending.some(entry => entry.command.name === 'HtmlCommand.focus')).toBe(false)
      const saving = edited.send(titleMessage(TitleEditMessage.ClickedSave()))
      expect(saving.current.pending.some(entry => entry.command.name === 'pr-cockpit/EditPullRequestTitle')).toBe(false)
      expect(saving.model.titleEdit).toMatchObject({ editor: null, saving: null, optimisticTitle: null })

      const read = settleDetailReads(saving, {
        detail: makeFoundDetailPage(otherDetail),
        checks: makeFoundChecksPage([], otherDetail.headSha),
        linkedThreads: [],
      })
      expect(read.model.titleEdit.editor).toBeNull()
      expect(read.model.tabTitle).toBe('#8 Another pull request')
    }),
  )

  it.effect('never shows one pull request’s number with another’s title before the new detail answers', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      const moved = s.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(otherTarget) }))
      const edited = moved.send(titleMessage(TitleEditMessage.ClickedEdit({ title: 'Add the merge queue' })))
      const typed = edited.send(titleMessage(TitleEditMessage.TypedTitle({ text: 'Title for eight' })))
      const saving = typed.send(titleMessage(TitleEditMessage.ClickedSave()))

      expect(saving.current.emitted).toEqual([])
      expect(saving.model.tabTitle).toBeNull()
      expect(saving.current.pending.some(entry => entry.command.name === 'pr-cockpit/EditPullRequestTitle')).toBe(false)
      const read = settleDetailReads(saving, {
        detail: makeFoundDetailPage({ ...otherDetail, title: 'Title eight' }),
        checks: makeFoundChecksPage([], otherDetail.headSha),
        linkedThreads: [],
      })
      expect(read.model.tabTitle).toBe('#8 Title eight')
    }),
  )

  it.effect('follows a saved title in the page title, goes back when the save fails, and keeps the typed text in the reopened editor', () =>
    Effect.gen(function* () {
      const { s, request } = yield* openAndSave()
      expect(s.model.tabTitle).toBe('#7 New title')

      s.resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.FailedSave({ request, message: 'Lost the connection' }))).emitted(
        IslandEvents.TitleChanged({ title: '#7 Add the merge queue' }),
      )
      expect(s.model.tabTitle).toBe('#7 Add the merge queue')
      expect(s.model.titleEdit.editor).toMatchObject({
        draft: 'New title',
        expectedTitle: 'Add the merge queue',
        problem: { _tag: 'Failed', message: 'Lost the connection' },
      })
      expect(s.pending.some(entry => entry.command.name === 'pr-cockpit/FocusTitleInputIfFree')).toBe(true)
      s.resolve(...titleInputFocus)
    }),
  )

  it.effect('ignores a detail read that started before the save was accepted when it returns the old title', () =>
    Effect.gen(function* () {
      const { s, request } = yield* openAndSave()
      s.send(PullRequestDetailPanelMessage.TickedDetailTimer())
      const stale = s.resolve(ReadPullRequestDetail, PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage(detail) }))
      expect(stale.model.titleEdit.optimisticTitle).toBe('New title')
      expect(stale.model.tabTitle).toBe('#7 New title')
      expect(stale.current.emitted).toEqual([])

      const accepted = stale.resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output: { _tag: 'Done' } })))
      const fresh = accepted.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage({ ...detail, title: 'New title' }) }),
      )
      expect(fresh.model.titleEdit.optimisticTitle).toBeNull()
      expect(fresh.model.tabTitle).toBe('#7 New title')
      fresh.expectNone()
    }),
  )

  it.effect('lets a detail read started after the save was accepted win whatever title it holds, and starts the next edit from it', () =>
    Effect.gen(function* () {
      const { s, request } = yield* openAndSave()
      const accepted = s.resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output: { _tag: 'Done' } })))
      accepted.send(PullRequestDetailPanelMessage.TickedDetailTimer())
      const fresh = accepted.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage({ ...detail, title: 'Renamed by someone else' }) }),
      )

      expect(fresh.model.titleEdit.optimisticTitle).toBeNull()
      expect(fresh.model.tabTitle).toBe('#7 Renamed by someone else')
      fresh.emitted(IslandEvents.TitleChanged({ title: '#7 Renamed by someone else' }))
      fresh.send(titleMessage(TitleEditMessage.ClickedEdit({ title: 'Renamed by someone else' })))
      fresh.resolve(HtmlCommand.Focus, { found: true })
      expect(fresh.model.titleEdit.editor).toMatchObject({
        draft: 'Renamed by someone else',
        expectedTitle: 'Renamed by someone else',
      })
    }),
  )

  it.effect('lets a follow-up detail read that starts before Done still let the true title win', () =>
    Effect.gen(function* () {
      const { s, request } = yield* openAndSave()
      s.send(PullRequestDetailPanelMessage.TickedDetailTimer())
      const accepted = s.resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output: { _tag: 'Done' } })))
      const fresh = accepted.resolve(
        ReadPullRequestDetail,
        PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage({ ...detail, title: 'New title from forge' }) }),
      )

      expect(fresh.model.titleEdit.optimisticTitle).toBeNull()
      expect(fresh.model.tabTitle).toBe('#7 New title from forge')
      fresh.emitted(IslandEvents.TitleChanged({ title: '#7 New title from forge' }))
    }),
  )

  it.effect('lets a detail read from the announcement after Done bring the true title', () =>
    Effect.gen(function* () {
      const { s, request } = yield* openAndSave()
      const accepted = s.resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output: { _tag: 'Done' } })))
      accepted.send(PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      const fresh = settleDetailReads(accepted, {
        detail: makeFoundDetailPage({ ...detail, title: 'New title from forge' }),
        checks: makeFoundChecksPage([], detail.headSha),
        linkedThreads: [],
      })

      expect(fresh.model.titleEdit.optimisticTitle).toBeNull()
      expect(fresh.model.tabTitle).toBe('#7 New title from forge')
    }),
  )

  it.effect('shows a title somebody else changes right after ours', () =>
    Effect.gen(function* () {
      const { s, request } = yield* openAndSave()
      const accepted = s.resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request, output: { _tag: 'Done' } })))
      accepted.send(PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: target }))
      const renamed = settleDetailReads(accepted, {
        detail: makeFoundDetailPage({ ...detail, title: 'Renamed by someone else' }),
        checks: makeFoundChecksPage([], detail.headSha),
        linkedThreads: [],
      })

      expect(renamed.model.titleEdit.optimisticTitle).toBeNull()
      expect(renamed.model.tabTitle).toBe('#7 Renamed by someone else')
    }),
  )

  it.effect('keeps a save identity unique across leaving and returning to a pull request', () =>
    Effect.gen(function* () {
      const s = yield* storyWith()
      const first: TitleSaveRequest = { pullRequest: target, saveId: 1, title: 'First title', draft: 'First title', expectedTitle: 'Add the merge queue' }
      s.send(titleMessage(TitleEditMessage.ClickedEdit({ title: 'Add the merge queue' })))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.send(titleMessage(TitleEditMessage.TypedTitle({ text: 'First title' })))
      s.send(titleMessage(TitleEditMessage.ClickedSave())).emitted(IslandEvents.TitleChanged({ title: '#7 First title' }))
      expect(s.current.pending.find(each => each.command.name === 'pr-cockpit/EditPullRequestTitle')?.command.args).toEqual(first)
      s.resolve(HtmlCommand.Focus, { found: true })

      const away = settleOther(s)
      away.send(PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params: writePullRequestPanelParams(target) }))
      const back = settleDetailReads(away, {
        detail: makeFoundDetailPage(detail),
        checks: makeFoundChecksPage([], detail.headSha),
        linkedThreads: [],
      })
      back.send(titleMessage(TitleEditMessage.ClickedEdit({ title: 'Add the merge queue' })))
      back.resolve(HtmlCommand.Focus, { found: true })
      back.send(titleMessage(TitleEditMessage.TypedTitle({ text: 'Second title' })))
      const saving = back.send(titleMessage(TitleEditMessage.ClickedSave())).emitted(IslandEvents.TitleChanged({ title: '#7 Second title' }))
      const second: TitleSaveRequest = { pullRequest: target, saveId: 2, title: 'Second title', draft: 'Second title', expectedTitle: 'Add the merge queue' }
      expect(saving.current.pending.filter(each => each.command.name === 'pr-cockpit/EditPullRequestTitle').map(each => each.command.args)).toEqual([
        first,
        second,
      ])
      const pending = saving.resolve(HtmlCommand.Focus, { found: true })

      const oldAnswered = pending.resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.FailedSave({ request: first, message: 'Old failure' })))
      expect(oldAnswered.model.titleEdit.saving).toEqual({ saveId: 2, title: 'Second title', draft: 'Second title', expectedTitle: 'Add the merge queue' })
      expect(oldAnswered.model.titleEdit.optimisticTitle).toBe('Second title')
      expect(oldAnswered.model.tabTitle).toBe('#7 Second title')

      const done = oldAnswered.resolve(EditPullRequestTitle, gotTitleEditMessage(TitleEditMessage.SucceededSave({ request: second, output: { _tag: 'Done' } })))
      expect(done.model.titleEdit.saving).toBeNull()
      expect(done.model.titleEdit.optimisticTitle).toBe('Second title')
      expect(done.model.titleEdit.editor).toBeNull()
      done
        .resolve(
          ReadPullRequestDetail,
          PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ page: makeFoundDetailPage({ ...detail, title: 'Second title' }) }),
        )
        .expectNone()
    }),
  )
})
