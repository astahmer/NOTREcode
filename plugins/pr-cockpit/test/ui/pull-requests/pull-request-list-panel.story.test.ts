import '../../support/no-network.ts'
import { Component } from '@effect/ui'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { PullRequestListProblem } from '../../../src/contracts/pull-request-list-contract.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makePullRequestListEntry, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { ProjectListUnreadable } from '../../../src/ui/queries/list-projects.ts'
import { pullRequestListItemsOf, PullRequestListUnreadable } from '../../../src/ui/queries/list-pull-requests.ts'
import type { PullRequestListPage } from '../../../src/ui/queries/list-pull-requests.ts'
import { latestValueOf } from '../../../src/ui/queries/remote-answer.ts'
import { makeListedPage, PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import {
  CheckPullRequestListAge,
  KeepLastSettings,
  PullRequestListPanel,
  ReadFilterOptions,
  ReadMorePullRequests,
  ReadPanelParams,
  ReadProjects,
  ReadPullRequestList,
  RecallPullRequestList,
  RefreshPullRequestList,
  RememberFocusForRemount,
} from '../../../src/ui/pull-requests/pull-request-list-panel.ts'
import type { PullRequestListPanelModel } from '../../../src/ui/pull-requests/pull-request-list-panel.ts'
import { PullRequestListPanelMessage } from '../../../src/ui/pull-requests/pull-request-list-panel-message.ts'
import { pullRequestListArgsOf, readPullRequestListParams, writePullRequestListParams } from '../../../src/ui/pull-requests/pull-request-list-params.ts'
import type { ListPullRequestsArgs } from '../../../src/ui/pull-requests/pull-request-list-params.ts'
import type { SavedView } from '../../../src/ui/pull-requests/saved-views.ts'

const openArgs: ListPullRequestsArgs = { state: 'open', involvement: 'all', draft: 'any', review: 'any', checks: 'any', search: '' }

const forgeFailed: PullRequestListProblem = {
  _tag: 'ForgeRequestFailed',
  host: ForgeHost.make('github.com'),
  forgeName: 'GitHub',
  message: 'GitHub answered 502',
}
const gheForgeFailed: PullRequestListProblem = {
  _tag: 'ForgeRequestFailed',
  host: ForgeHost.make('ghe.example'),
  forgeName: 'GitHub Enterprise',
  message: 'GitHub Enterprise answered 502',
}

const numbersHeld = (s: { readonly model: PullRequestListPanelModel }) =>
  pullRequestListItemsOf(latestValueOf(s.model.list)?.pages ?? []).map(entry => entry.number)

const problemsHeld = (s: { readonly model: PullRequestListPanelModel }) =>
  (latestValueOf(s.model.list)?.pages ?? []).flatMap(page => (page.answer._tag === 'Listed' ? page.answer.problems : []))

const argsOf = (params: Readonly<Record<string, string>>) => pullRequestListArgsOf(readPullRequestListParams(params))

const pendingArgs = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args?: unknown } }> }) => s.pending.map(entry => entry.command.args)

const timerKey = (args: ListPullRequestsArgs) =>
  `pull-request-list-timer:${JSON.stringify(JSON.stringify([args.state, args.involvement, args.projects ?? [], args.draft, args.review, args.checks, args.author ?? '', args.labels ?? [], args.search]))}`

const paramsRead = (params: Readonly<Record<string, string>>, views: ReadonlyArray<SavedView> = [], pickedViewId: string | null = null) =>
  PullRequestListPanelMessage.CompletedReadPanelParams({ params, savedViews: { views, setAsideAs: null }, pickedViewId })

const restoredStory = (params: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const s = yield* Story.make(PullRequestListPanel, {})

    s.resolve(ReadPanelParams, paramsRead(params)).expectExact(RecallPullRequestList, ReadProjects)
    return s
  })

const listedStory = (params: Readonly<Record<string, string>> = {}, page: PullRequestListPage = makeListedPage([])) =>
  Effect.gen(function* () {
    const s = yield* restoredStory(params)

    const args = argsOf(params)
    s.resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: null, stale: true }))
      .expectExact(ReadProjects, ReadPullRequestList)
      .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found: { projects: [], workingFolders: [] } }))
    expect(pendingArgs(s)).toEqual([{ args, delayMillis: 0 }])
    s.resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args, page })).expectNone()
    return s
  })

const foundLabels = (search: string) =>
  PullRequestListPanelMessage.SucceededReadFilterOptions({
    found: { args: { kind: 'labels', search }, answer: { authors: [], labels: [], truncated: false, problems: [] }, receivedAtMillis: 0 },
  })

const heard = (views: ReadonlyArray<SavedView>) => PullRequestListPanelMessage.ChangedSavedViews({ stored: { views, setAsideAs: null } })

describe('PullRequestListPanel story', () => {
  it.effect('reads its filters, sort and search from the panel params before it asks for anything', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestListPanel, {})
      s.expectExact(ReadPanelParams)
      expect(s.model.list).toEqual({ _tag: 'Initial', waiting: false })
      expect(s.subscriptions).toEqual([])

      const params = { state: 'merged', sort: 'newest', search: 'login', projects: '["/work/octo-repo"]' }
      s.resolve(ReadPanelParams, paramsRead(params)).expectExact(RecallPullRequestList, ReadProjects)
      expect(pendingArgs(s)[0]).toEqual({ args: { ...openArgs, state: 'merged', search: 'login', projects: ['/work/octo-repo'] } })
      expect(s.model.params.sort).toBe('newest')
      expect(s.model.list.waiting).toBe(true)
      expect(s.subscriptions).toEqual([
        'refetch-signals',
        timerKey(argsOf(params)),
        'saved-views',
        '@effect/ui/html/window:"focus"',
        '@effect/ui/html/window:"blur"',
      ])
      s.resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: null, stale: true }))
        .resolve(
          ReadProjects,
          PullRequestListPanelMessage.SucceededReadProjects({ found: { projects: [{ path: '/work/octo-repo', name: 'octo-repo' }], workingFolders: [] } }),
        )
        .resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args: argsOf(params), page: makeListedPage([]) }))
      expect(latestValueOf(s.model.projects)?.projects).toEqual([{ path: '/work/octo-repo', name: 'octo-repo' }])
      expect(s.model.list).toMatchObject({ _tag: 'Success', waiting: false })
    }),
  )

  it.effect('starts from the last settings used when opened without any, asking for nothing before they are applied', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PullRequestListPanel, {})
      const lastSettings = readPullRequestListParams({ state: 'merged', sort: 'newest', search: 'login' })
      s.resolve(ReadPanelParams, PullRequestListPanelMessage.OpenedWithoutSettings({ lastSettings }))
        .expectNone()
        .emitted(IslandEvents.ParamsChanged({ params: writePullRequestListParams(lastSettings) }))
      expect(s.model.list).toEqual({ _tag: 'Initial', waiting: false })
      expect(s.subscriptions).toEqual([])
    }),
  )

  it.effect('keeps each change as the last settings used: a filter, a search as typed, and Reset filters', () =>
    Effect.gen(function* () {
      const s = yield* listedStory({ state: 'merged', sort: 'newest' })
      const changes = [
        [PullRequestListPanelMessage.ChangedDraftFilter({ draft: 'only' }), { state: 'merged', draft: 'only', sort: 'newest' }],
        [PullRequestListPanelMessage.UpdatedSearch({ search: 'login' }), { state: 'merged', draft: 'only', sort: 'newest', search: 'login' }],
        [PullRequestListPanelMessage.ClickedResetFilters(), { sort: 'newest', search: 'login' }],
      ] as const
      for (const [message, kept] of changes) {
        s.send(message)
        const keeping = s.pending.find(entry => entry.command.name === 'pr-cockpit/KeepLastSettings')
        expect(keeping?.command.args).toEqual({ params: readPullRequestListParams(kept) })
        s.resolve(KeepLastSettings, Component.noop)
      }
      s.resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(IslandEvents.ParamsChanged({ params: writePullRequestListParams(s.model.params) }))
        .resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args: argsOf({ search: 'login' }), page: makeListedPage([]) }))
    }),
  )

  it.effect('draws a fresh list the memo kept at once, without reading it again', () =>
    Effect.gen(function* () {
      const s = yield* restoredStory()
      const page = makeListedPage([makePullRequestListEntry({ number: 3 })])
      s.resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: { args: openArgs, page }, stale: false }))
        .expectExact(ReadProjects)
        .resolve(ReadProjects, PullRequestListPanelMessage.FailedReadProjects({ failure: new ProjectListUnreadable({ message: 'threads plugin off' }) }))
      expect(s.model.list).toEqual({ _tag: 'Success', value: { args: openArgs, pages: [page] }, waiting: false })
      expect(s.model.projects).toMatchObject({ _tag: 'Failure', previous: null, waiting: false })
    }),
  )

  it.effect('draws a stale kept list, or another filter’s, while it reads its own', () =>
    Effect.gen(function* () {
      const stale = yield* restoredStory()
      const page = makeListedPage([makePullRequestListEntry({ number: 3 })])
      stale
        .resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: { args: openArgs, page }, stale: true }))
        .expectExact(ReadProjects, ReadPullRequestList)
      expect(stale.model.list).toEqual({ _tag: 'Success', value: { args: openArgs, pages: [page] }, waiting: true })
      expect(pendingArgs(stale)[1]).toEqual({ args: openArgs, delayMillis: 0 })
      stale
        .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found: { projects: [], workingFolders: [] } }))
        .resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page }))

      const other = yield* restoredStory({ state: 'merged' })
      const mergedArgs = argsOf({ state: 'merged' })
      other
        .resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: { args: openArgs, page }, stale: true }))
        .expectExact(ReadProjects, ReadPullRequestList)
      expect(other.model.list).toMatchObject({ _tag: 'Success', value: { args: openArgs }, waiting: true })
      expect(pendingArgs(other)[1]).toEqual({ args: mergedArgs, delayMillis: 0 })
      const merged = makeListedPage([makePullRequestListEntry({ number: 4, state: 'merged' })])
      other
        .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found: { projects: [], workingFolders: [] } }))
        .resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args: mergedArgs, page: merged }))
      expect(other.model.list).toEqual({ _tag: 'Success', value: { args: mergedArgs, pages: [merged] }, waiting: false })
    }),
  )

  it.effect('ignores choices found for a search typed over, or once the picker is closed', () =>
    Effect.gen(function* () {
      const s = yield* listedStory()
      s.send(PullRequestListPanelMessage.OpenedFilterPicker({ kind: 'labels' })).resolve(ReadFilterOptions, foundLabels(''))
      s.send(PullRequestListPanelMessage.TypedFilterPickerSearch({ search: 'bug' })).send(foundLabels('bu'))
      expect(s.model.filterPicker).toMatchObject({ options: { waiting: true } })
      s.resolve(ReadFilterOptions, foundLabels('bug'))
      expect(s.model.filterPicker).toMatchObject({ options: { _tag: 'Success', waiting: false } })
      s.send(PullRequestListPanelMessage.ClosedFilterPicker()).send(foundLabels('bug'))
      expect(s.model.filterPicker).toBe(null)
    }),
  )

  it.effect('ticks at most ten labels, and applying the ones already set only closes the picker', () =>
    Effect.gen(function* () {
      const names = Array.from({ length: 10 }, (_, index) => `label ${index}`)
      const s = yield* listedStory({ labels: JSON.stringify(names) })
      s.send(PullRequestListPanelMessage.OpenedFilterPicker({ kind: 'labels' }))
        .resolve(ReadFilterOptions, foundLabels(''))
        .send(PullRequestListPanelMessage.ToggledLabel({ name: 'bug' }))
      expect(s.model.filterPicker?.ticked).toEqual(names)
      s.send(PullRequestListPanelMessage.ClickedApplyTicks()).expectNone()
      expect(s.model.filterPicker).toBe(null)
    }),
  )

  it.effect('clears the ticked labels, and stops filtering by them once applied', () =>
    Effect.gen(function* () {
      const s = yield* listedStory({ labels: '["bug"]' })
      s.send(PullRequestListPanelMessage.OpenedFilterPicker({ kind: 'labels' }))
        .resolve(ReadFilterOptions, foundLabels(''))
        .send(PullRequestListPanelMessage.ClickedClearTicks())
      expect(s.model.params.labels).toBe('["bug"]')
      s.send(PullRequestListPanelMessage.ClickedApplyTicks())
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(IslandEvents.ParamsChanged({ params: writePullRequestListParams(s.model.params) }))
        .resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([]) }))
      expect(s.model.params.labels).toBe('')
    }),
  )

  it.effect('waits for the picker to close before it keeps a typed search with the layout', () =>
    Effect.gen(function* () {
      const s = yield* listedStory()
      s.send(PullRequestListPanelMessage.UpdatedSearch({ search: 'login' }))
        .resolve(KeepLastSettings, Component.noop)
        .resolve(
          ReadPullRequestList,
          PullRequestListPanelMessage.SucceededReadPullRequestList({ args: { ...openArgs, search: 'login' }, page: makeListedPage([]) }),
        )
      s.send(PullRequestListPanelMessage.OpenedFilterPicker({ kind: 'authors' })).resolve(
        ReadFilterOptions,
        PullRequestListPanelMessage.FailedReadFilterOptions({
          args: { kind: 'authors', search: '' },
          failure: new PullRequestListUnreadable({ message: 'server away', hint: null }),
        }),
      )
      s.send(PullRequestListPanelMessage.BlurredWindow())
      expect(s.model.persisted.search).toBe('')
      s.send(PullRequestListPanelMessage.ClosedFilterPicker())
        .send(PullRequestListPanelMessage.BlurredWindow())
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
      expect(s.model.persisted.search).toBe('login')
      s.emitted(IslandEvents.ParamsChanged({ params: writePullRequestListParams(s.model.params) }))
    }),
  )

  it.effect('asks for the list again on a filter change, then keeps every param with the layout and hands the focus over', () =>
    Effect.gen(function* () {
      const s = yield* listedStory()

      s.send(PullRequestListPanelMessage.ClickedStateFilter({ state: 'closed' })).expectExact(ReadPullRequestList, KeepLastSettings, RememberFocusForRemount)
      expect(pendingArgs(s)).toEqual([{ args: { ...openArgs, state: 'closed' }, delayMillis: 0 }, { params: s.model.params }, { focus: 'state' }])

      s.resolve(KeepLastSettings, Component.noop).resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
      s.emitted(
        IslandEvents.ParamsChanged({
          params: {
            state: 'closed',
            involvement: 'all',
            projects: '',
            draft: 'any',
            review: 'any',
            checks: 'any',
            author: '',
            labels: '',
            sort: 'merge-readiness',
            search: '',
          },
        }),
      )
      s.resolve(
        ReadPullRequestList,
        PullRequestListPanelMessage.SucceededReadPullRequestList({ args: { ...openArgs, state: 'closed' }, page: makeListedPage([]) }),
      )
    }),
  )

  it.effect('changes nothing when a filter is picked again at the value it holds', () =>
    Effect.gen(function* () {
      const s = yield* listedStory({ checks: 'failing' })
      s.send(PullRequestListPanelMessage.ChangedChecksFilter({ checks: 'failing' })).expectNone()
    }),
  )

  it.effect('re-sorts without reading the list again: the sort is the view’s', () =>
    Effect.gen(function* () {
      const s = yield* listedStory()
      s.send(PullRequestListPanelMessage.ChangedSort({ sort: 'newest' })).expectExact(KeepLastSettings, RememberFocusForRemount)
      s.resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(
          IslandEvents.ParamsChanged({
            params: {
              state: 'open',
              involvement: 'all',
              projects: '',
              draft: 'any',
              review: 'any',
              checks: 'any',
              author: '',
              labels: '',
              sort: 'newest',
              search: '',
            },
          }),
        )
    }),
  )

  it.effect('reads a typed search once it has held still for 250 ms, and not at all when only spaces change', () =>
    Effect.gen(function* () {
      const s = yield* listedStory()

      s.send(PullRequestListPanelMessage.UpdatedSearch({ search: 'login' }))
        .resolve(KeepLastSettings, Component.noop)
        .expectExact(ReadPullRequestList)
      expect(pendingArgs(s)).toEqual([{ args: { ...openArgs, search: 'login' }, delayMillis: 250 }])
      expect(s.model.list).toMatchObject({ _tag: 'Success', value: { args: openArgs }, waiting: true })

      s.send(PullRequestListPanelMessage.UpdatedSearch({ search: 'login f' }))
        .resolve(KeepLastSettings, Component.noop)
        .expectExact(ReadPullRequestList)
      expect(pendingArgs(s)).toEqual([{ args: { ...openArgs, search: 'login f' }, delayMillis: 250 }])

      s.send(PullRequestListPanelMessage.UpdatedSearch({ search: 'login f  ' }))
        .resolve(KeepLastSettings, Component.noop)
        .expectExact(ReadPullRequestList)
      expect(pendingArgs(s)).toEqual([{ args: { ...openArgs, search: 'login f' }, delayMillis: 250 }])
      expect(s.model.params.search).toBe('login f  ')
      expect(s.current.emitted).toEqual([])
      s.resolve(
        ReadPullRequestList,
        PullRequestListPanelMessage.SucceededReadPullRequestList({ args: { ...openArgs, search: 'login f' }, page: makeListedPage([]) }),
      )
    }),
  )

  it.effect('drops an answer for args it has since left', () =>
    Effect.gen(function* () {
      const s = yield* listedStory()
      const before = s.model.list
      s.send(PullRequestListPanelMessage.UpdatedSearch({ search: 'login' })).resolve(KeepLastSettings, Component.noop)
      s.send(
        PullRequestListPanelMessage.SucceededReadPullRequestList({ args: { ...openArgs, search: 'log' }, page: makeListedPage([makePullRequestListEntry()]) }),
      )
      s.send(PullRequestListPanelMessage.FailedReadPullRequestList({ args: openArgs, failure: new PullRequestListUnreadable({ message: 'late', hint: null }) }))
      expect(s.model.list).toEqual({ ...before, waiting: true })
      s.resolve(
        ReadPullRequestList,
        PullRequestListPanelMessage.SucceededReadPullRequestList({ args: { ...openArgs, search: 'login' }, page: makeListedPage([]) }),
      )
      expect(s.model.list).toMatchObject({ _tag: 'Success', value: { args: { ...openArgs, search: 'login' } }, waiting: false })
    }),
  )

  it.effect('keeps the list of filters picked before the memo answered, whatever the memo then recalls', () =>
    Effect.gen(function* () {
      const s = yield* restoredStory()
      const mergedArgs = argsOf({ state: 'merged' })
      const merged = makeListedPage([makePullRequestListEntry({ number: 4, state: 'merged' })])
      s.resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found: { projects: [], workingFolders: [] } }))
        .send(PullRequestListPanelMessage.ClickedStateFilter({ state: 'merged' }))
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(IslandEvents.ParamsChanged({ params: writePullRequestListParams(readPullRequestListParams({ state: 'merged' })) }))
        .resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args: mergedArgs, page: merged }))
        .resolve(
          RecallPullRequestList,
          PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: { args: openArgs, page: makeListedPage([]) }, stale: false }),
        )
        .expectNone()
      expect(s.model.list).toEqual({ _tag: 'Success', value: { args: mergedArgs, pages: [merged] }, waiting: false })
    }),
  )

  it.effect('keeps the rows it showed when a read fails, with why', () =>
    Effect.gen(function* () {
      const page = makeListedPage([makePullRequestListEntry({ number: 5 })])
      const s = yield* listedStory({}, page)
      s.send(PullRequestListPanelMessage.SignalledRefetch()).expectExact(ReadPullRequestList)
      const failure = new PullRequestListUnreadable({ message: 'the connection dropped', hint: null })
      s.resolve(ReadPullRequestList, PullRequestListPanelMessage.FailedReadPullRequestList({ args: openArgs, failure }))
      expect(s.model.list).toEqual({ _tag: 'Failure', failure, previous: { args: openArgs, pages: [page] }, waiting: false })
    }),
  )

  it.effect('sends a typed search to the list but keeps it with the layout only once submitted, so typing never remounts', () =>
    Effect.gen(function* () {
      const s = yield* listedStory()

      s.send(PullRequestListPanelMessage.UpdatedSearch({ search: 'login ' }))
        .resolve(KeepLastSettings, Component.noop)
        .expectExact(ReadPullRequestList)
      expect(pendingArgs(s)).toEqual([{ args: { ...openArgs, search: 'login' }, delayMillis: 250 }])
      expect(s.current.emitted).toEqual([])

      s.send(PullRequestListPanelMessage.SubmittedSearch()).expectExact(ReadPullRequestList, RememberFocusForRemount)
      expect(pendingArgs(s)[1]).toEqual({ focus: 'search' })
      s.resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
      s.emitted(
        IslandEvents.ParamsChanged({
          params: {
            state: 'open',
            involvement: 'all',
            projects: '',
            draft: 'any',
            review: 'any',
            checks: 'any',
            author: '',
            labels: '',
            sort: 'merge-readiness',
            search: 'login ',
          },
        }),
      )
      s.resolve(
        ReadPullRequestList,
        PullRequestListPanelMessage.SucceededReadPullRequestList({ args: { ...openArgs, search: 'login' }, page: makeListedPage([]) }),
      )
    }),
  )

  it.effect('keeps a typed search with the layout when the window loses focus, with no focus to hand over', () =>
    Effect.gen(function* () {
      const s = yield* listedStory()
      s.send(PullRequestListPanelMessage.UpdatedSearch({ search: 'flaky' }))
        .resolve(KeepLastSettings, Component.noop)
        .expectExact(ReadPullRequestList)
      s.send(PullRequestListPanelMessage.BlurredWindow())
        .expectExact(ReadPullRequestList, RememberFocusForRemount.make({ focus: null }))
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
      s.emitted(
        IslandEvents.ParamsChanged({
          params: {
            state: 'open',
            involvement: 'all',
            projects: '',
            draft: 'any',
            review: 'any',
            checks: 'any',
            author: '',
            labels: '',
            sort: 'merge-readiness',
            search: 'flaky',
          },
        }),
      )
      s.send(PullRequestListPanelMessage.BlurredWindow()).expectExact(ReadPullRequestList)
      expect(s.current.emitted).toEqual([])
      s.resolve(
        ReadPullRequestList,
        PullRequestListPanelMessage.SucceededReadPullRequestList({ args: { ...openArgs, search: 'flaky' }, page: makeListedPage([]) }),
      )
    }),
  )

  it.effect('hears the views changed elsewhere, keeps the picked one, and keeps an open menu through a blur', () =>
    Effect.gen(function* () {
      const mine: SavedView = { id: 'mine', name: 'Mine', params: { ...readPullRequestListParams({}), involvement: 'authored' } }
      const s = yield* listedStory()
      s.send(heard([mine])).expectNone()
      expect(s.model.savedViews).toMatchObject({ views: [mine], pickedId: null })
      s.send(PullRequestListPanelMessage.PickedSavedView({ id: 'mine' }))
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(IslandEvents.ParamsChanged({ params: writePullRequestListParams(mine.params) }))
        .send(heard([{ ...mine, name: 'My work' }]))
      expect(s.model.savedViews).toMatchObject({ views: [{ name: 'My work' }], pickedId: 'mine' })
      s.send(PullRequestListPanelMessage.UpdatedSearch({ search: 'login' }))
        .resolve(KeepLastSettings, Component.noop)
        .send(PullRequestListPanelMessage.OpenedViewsMenu())
        .send(PullRequestListPanelMessage.BlurredWindow())
      expect(s.current.emitted).toEqual([])
      expect(s.model.savedViews.menuOpen).toBe(true)
      const typed = { ...mine.params, search: 'login' }
      s.send(PullRequestListPanelMessage.ClosedViewsMenu())
        .send(PullRequestListPanelMessage.BlurredWindow())
        .expectExact(ReadPullRequestList, RememberFocusForRemount.make({ focus: null, pickedView: { params: typed, id: 'mine' } }))
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(IslandEvents.ParamsChanged({ params: writePullRequestListParams(typed) }))
      const args = pullRequestListArgsOf({ ...mine.params, search: 'login' })
      s.resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args, page: makeListedPage([]) }))
    }),
  )

  it.effect('refreshes once at a time, ignores the refetch signal its own refresh sends, then reads the list again', () =>
    Effect.gen(function* () {
      const s = yield* listedStory()

      s.send(PullRequestListPanelMessage.ClickedRefresh()).expectExact(RefreshPullRequestList)
      expect(s.model.refreshing).toBe(true)
      s.send(PullRequestListPanelMessage.ClickedRefresh()).expectExact(RefreshPullRequestList)
      s.send(PullRequestListPanelMessage.SignalledRefetch()).expectExact(RefreshPullRequestList)
      s.resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList()).expectExact(ReadPullRequestList)
      expect(s.model.refreshing).toBe(false)
      expect(pendingArgs(s)).toEqual([{ args: openArgs, delayMillis: 0 }])
      expect(s.model.list.waiting).toBe(true)

      s.send(PullRequestListPanelMessage.SignalledRefetch()).expectExact(ReadPullRequestList)
      s.resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([]) }))

      s.send(PullRequestListPanelMessage.SignalledRefetch()).expectExact(ReadPullRequestList)
      expect(pendingArgs(s)).toEqual([{ args: openArgs, delayMillis: 0 }])
      s.resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([]) }))
    }),
  )

  it.effect('says why a refresh failed, reads the list again anyway, and clears it on the next one', () =>
    Effect.gen(function* () {
      const s = yield* listedStory()
      s.send(PullRequestListPanelMessage.ClickedRefresh())
      s.resolve(RefreshPullRequestList, PullRequestListPanelMessage.FailedRefreshPullRequestList({ message: 'the connection dropped' })).expectExact(
        ReadPullRequestList,
      )
      expect(s.model.refreshFailure).toBe('the connection dropped')
      expect(s.model.refreshing).toBe(false)
      s.resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([]) }))
      s.send(PullRequestListPanelMessage.ClickedRetry()).expectExact(RefreshPullRequestList)
      expect(s.model.refreshFailure).toBeNull()
      s.resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList()).resolve(
        ReadPullRequestList,
        PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([]) }),
      )
    }),
  )

  it.effect('reads the list again every 5 minutes, unless a read or a refresh already runs', () =>
    Effect.gen(function* () {
      const s = yield* listedStory()
      const timer = timerKey(openArgs)
      expect(s.subscriptions).toContain(timer)

      s.subscription(timer, PullRequestListPanelMessage.TickedListTimer()).expectExact(ReadPullRequestList)
      expect(pendingArgs(s)).toEqual([{ args: openArgs, delayMillis: 0 }])
      s.subscription(timer, PullRequestListPanelMessage.TickedListTimer()).expectExact(ReadPullRequestList)
      s.resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([]) }))

      s.send(PullRequestListPanelMessage.ClickedRefresh())
      s.subscription(timer, PullRequestListPanelMessage.TickedListTimer()).expectExact(RefreshPullRequestList)
      s.resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList()).resolve(
        ReadPullRequestList,
        PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([]) }),
      )

      s.send(PullRequestListPanelMessage.ClickedStateFilter({ state: 'merged' }))
      expect(s.subscriptions).toContain(timerKey({ ...openArgs, state: 'merged' }))
      expect(s.subscriptions).not.toContain(timer)
      s.resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(
          IslandEvents.ParamsChanged({
            params: {
              state: 'merged',
              involvement: 'all',
              projects: '',
              draft: 'any',
              review: 'any',
              checks: 'any',
              author: '',
              labels: '',
              sort: 'merge-readiness',
              search: '',
            },
          }),
        )
        .resolve(
          ReadPullRequestList,
          PullRequestListPanelMessage.SucceededReadPullRequestList({ args: { ...openArgs, state: 'merged' }, page: makeListedPage([]) }),
        )
    }),
  )

  it.effect('reads the list again on a window focus only once what it shows is 10 seconds old', () =>
    Effect.gen(function* () {
      const s = yield* listedStory({}, makeListedPage([makePullRequestListEntry()]))

      s.send(PullRequestListPanelMessage.FocusedWindow()).expectExact(CheckPullRequestListAge)
      expect(pendingArgs(s)).toEqual([{ receivedAtMillis: PAGE_RECEIVED_AT }])
      s.resolve(CheckPullRequestListAge, PullRequestListPanelMessage.CompletedCheckPullRequestListAge({ stale: false })).expectNone()

      s.send(PullRequestListPanelMessage.FocusedWindow())
      s.resolve(CheckPullRequestListAge, PullRequestListPanelMessage.CompletedCheckPullRequestListAge({ stale: true })).expectExact(ReadPullRequestList)

      s.send(PullRequestListPanelMessage.FocusedWindow()).expectExact(ReadPullRequestList)
      s.resolve(ReadPullRequestList, PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([]) }))
    }),
  )

  it.effect('loads the next page of the list when asked, appending it, once at a time', () =>
    Effect.gen(function* () {
      const first = makeListedPage([makePullRequestListEntry({ number: 1 })], { hasMore: true })
      const s = yield* listedStory({}, first)
      s.send(PullRequestListPanelMessage.ClickedLoadMore()).expectExact(ReadMorePullRequests)
      expect(pendingArgs(s)).toEqual([{ args: openArgs, cursor: { 'github.com': '1' } }])
      expect(s.model.more).toEqual({ _tag: 'Loading' })
      s.send(PullRequestListPanelMessage.ClickedLoadMore()).expectExact(ReadMorePullRequests)

      const second = makeListedPage([makePullRequestListEntry({ number: 2 })])
      s.resolve(ReadMorePullRequests, PullRequestListPanelMessage.SucceededReadMorePullRequests({ args: openArgs, page: second }))
      expect(s.model.more).toEqual({ _tag: 'Idle' })
      expect(s.model.list).toEqual({ _tag: 'Success', value: { args: openArgs, pages: [first, second] }, waiting: false })

      s.send(PullRequestListPanelMessage.ClickedLoadMore()).expectNone()
    }),
  )

  it.effect('keeps the pages it has when the next one fails, and says why', () =>
    Effect.gen(function* () {
      const first = makeListedPage([makePullRequestListEntry({ number: 1 })], { hasMore: true })
      const s = yield* listedStory({}, first)
      s.send(PullRequestListPanelMessage.ClickedLoadMore())
      const failure = new PullRequestListUnreadable({ message: 'rate limited', hint: null })
      s.resolve(ReadMorePullRequests, PullRequestListPanelMessage.FailedReadMorePullRequests({ args: openArgs, failure }))
      expect(s.model.more).toEqual({ _tag: 'Failed', failure })
      expect(s.model.list).toEqual({ _tag: 'Success', value: { args: openArgs, pages: [first] }, waiting: false })
      s.send(PullRequestListPanelMessage.ClickedLoadMore()).expectExact(ReadMorePullRequests)
      s.resolve(ReadMorePullRequests, PullRequestListPanelMessage.SucceededReadMorePullRequests({ args: openArgs, page: makeListedPage([]) }))
    }),
  )

  it.effect('loads the next page also after the list could not be read again', () =>
    Effect.gen(function* () {
      const first = makeListedPage([makePullRequestListEntry({ number: 1 })], { hasMore: true })
      const s = yield* listedStory({}, first)
      const failure = new PullRequestListUnreadable({ message: 'the connection dropped', hint: null })
      s.send(PullRequestListPanelMessage.SignalledRefetch())
        .resolve(ReadPullRequestList, PullRequestListPanelMessage.FailedReadPullRequestList({ args: openArgs, failure }))
        .send(PullRequestListPanelMessage.ClickedLoadMore())
        .expectExact(ReadMorePullRequests)
      expect(pendingArgs(s)).toEqual([{ args: openArgs, cursor: { 'github.com': '1' } }])
      const second = makeListedPage([makePullRequestListEntry({ number: 2 })])
      s.resolve(ReadMorePullRequests, PullRequestListPanelMessage.SucceededReadMorePullRequests({ args: openArgs, page: second }))
      expect(s.model.list).toEqual({ _tag: 'Success', value: { args: openArgs, pages: [first, second] }, waiting: false })
    }),
  )

  it.effect('keeps the held rows when a background update fails, then shows the fresh answer once one succeeds', () =>
    Effect.gen(function* () {
      const first = makeListedPage([makePullRequestListEntry({ number: 1 })], { hasMore: true })
      const s = yield* listedStory({}, first)
      s.send(PullRequestListPanelMessage.SignalledRefetch()).expectExact(ReadPullRequestList)
      expect(s.model.list.waiting).toBe(true)
      s.resolve(
        ReadPullRequestList,
        PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([], { problems: [forgeFailed] }) }),
      )
      expect(numbersHeld(s)).toEqual([1])
      expect(problemsHeld(s)).toEqual([forgeFailed])
      expect(s.model.list.waiting).toBe(false)

      s.send(PullRequestListPanelMessage.SignalledRefetch()).expectExact(ReadPullRequestList)
      s.resolve(
        ReadPullRequestList,
        PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([makePullRequestListEntry({ number: 2 })]) }),
      )
      expect(numbersHeld(s)).toEqual([2])
      expect(problemsHeld(s)).toEqual([])
    }),
  )

  it.effect('keeps the held rows when a manual Refresh ends in a forge failure', () =>
    Effect.gen(function* () {
      const s = yield* listedStory({}, makeListedPage([makePullRequestListEntry({ number: 1 })]))
      s.send(PullRequestListPanelMessage.ClickedRefresh())
        .expectExact(RefreshPullRequestList)
        .resolve(RefreshPullRequestList, PullRequestListPanelMessage.SucceededRefreshPullRequestList())
        .expectExact(ReadPullRequestList)
      s.resolve(
        ReadPullRequestList,
        PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([], { problems: [forgeFailed] }) }),
      )
      expect(s.model.refreshing).toBe(false)
      expect(numbersHeld(s)).toEqual([1])
      expect(problemsHeld(s)).toEqual([forgeFailed])
    }),
  )

  it.effect('never mixes the held rows of another filter when the new filter’s update fails', () =>
    Effect.gen(function* () {
      const s = yield* listedStory({}, makeListedPage([makePullRequestListEntry({ number: 1 })]))
      s.send(PullRequestListPanelMessage.ClickedStateFilter({ state: 'merged' }))
        .expectExact(ReadPullRequestList, KeepLastSettings, RememberFocusForRemount)
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(IslandEvents.ParamsChanged({ params: writePullRequestListParams(readPullRequestListParams({ state: 'merged' })) }))
      const mergedArgs = argsOf({ state: 'merged' })
      s.resolve(
        ReadPullRequestList,
        PullRequestListPanelMessage.SucceededReadPullRequestList({ args: mergedArgs, page: makeListedPage([], { problems: [forgeFailed] }) }),
      )
      expect(numbersHeld(s)).toEqual([])
      expect(problemsHeld(s)).toEqual([forgeFailed])
    }),
  )

  it.effect('loads more after a failed update from the held cursor', () =>
    Effect.gen(function* () {
      const first = makeListedPage([makePullRequestListEntry({ number: 1 })], { hasMore: true })
      const s = yield* listedStory({}, first)
      s.send(PullRequestListPanelMessage.SignalledRefetch())
        .resolve(
          ReadPullRequestList,
          PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([], { problems: [forgeFailed] }) }),
        )
        .send(PullRequestListPanelMessage.ClickedLoadMore())
        .expectExact(ReadMorePullRequests)
      expect(pendingArgs(s)).toEqual([{ args: openArgs, cursor: { 'github.com': '1' } }])
      s.resolve(
        ReadMorePullRequests,
        PullRequestListPanelMessage.SucceededReadMorePullRequests({ args: openArgs, page: makeListedPage([makePullRequestListEntry({ number: 2 })]) }),
      )
      expect(numbersHeld(s)).toEqual([1, 2])
    }),
  )

  it.effect('keeps the Load more cursor after a failed Load more and a failed update, and loads more again', () =>
    Effect.gen(function* () {
      const first = makeListedPage([makePullRequestListEntry({ number: 1 })], { hasMore: true })
      const s = yield* listedStory({}, first)
      s.send(PullRequestListPanelMessage.ClickedLoadMore())
        .expectExact(ReadMorePullRequests)
        .resolve(
          ReadMorePullRequests,
          PullRequestListPanelMessage.SucceededReadMorePullRequests({ args: openArgs, page: makeListedPage([], { problems: [forgeFailed] }) }),
        )
        .send(PullRequestListPanelMessage.SignalledRefetch())
        .expectExact(ReadPullRequestList)
        .resolve(
          ReadPullRequestList,
          PullRequestListPanelMessage.SucceededReadPullRequestList({ args: openArgs, page: makeListedPage([], { problems: [forgeFailed] }) }),
        )
        .send(PullRequestListPanelMessage.ClickedLoadMore())
        .expectExact(ReadMorePullRequests)
      expect(pendingArgs(s)).toEqual([{ args: openArgs, cursor: { 'github.com': '1' } }])
      s.resolve(
        ReadMorePullRequests,
        PullRequestListPanelMessage.SucceededReadMorePullRequests({ args: openArgs, page: makeListedPage([makePullRequestListEntry({ number: 2 })]) }),
      )
      expect(numbersHeld(s)).toEqual([1, 2])
    }),
  )

  it.effect('adds the healthy host rows, reports the failed Load more and keeps the failed host cursor', () =>
    Effect.gen(function* () {
      const base = makeListedPage([makePullRequestListEntry({ number: 1 })], { hasMore: true })
      const first: PullRequestListPage =
        base.answer._tag === 'Listed' ? { ...base, answer: { ...base.answer, cursor: { 'github.com': '1', 'ghe.example': '4' } } } : base
      const s = yield* listedStory({}, first)
      s.send(PullRequestListPanelMessage.ClickedLoadMore())
        .expectExact(ReadMorePullRequests)
        .resolve(
          ReadMorePullRequests,
          PullRequestListPanelMessage.SucceededReadMorePullRequests({
            args: openArgs,
            page: makeListedPage([makePullRequestListEntry({ number: 2 })], { problems: [gheForgeFailed] }),
          }),
        )
      expect(numbersHeld(s)).toEqual([1, 2])
      expect(problemsHeld(s)).toEqual([])
      expect(s.model.more).toMatchObject({
        _tag: 'Failed',
        failure: { message: 'GitHub Enterprise: GitHub Enterprise answered 502', hint: null },
      })
      s.send(PullRequestListPanelMessage.ClickedLoadMore()).expectExact(ReadMorePullRequests)
      expect(pendingArgs(s)).toEqual([{ args: openArgs, cursor: { 'ghe.example': '4' } }])
      s.resolve(
        ReadMorePullRequests,
        PullRequestListPanelMessage.SucceededReadMorePullRequests({ args: openArgs, page: makeListedPage([makePullRequestListEntry({ number: 3 })]) }),
      )
      expect(s.model.more).toEqual({ _tag: 'Idle' })
      expect(problemsHeld(s)).toEqual([])
      expect(numbersHeld(s)).toEqual([1, 2, 3])
    }),
  )

  it.effect('opens the Pull request panel beside the list for a pressed row, changing nothing of its own', () =>
    Effect.gen(function* () {
      const s = yield* listedStory({}, makeListedPage([makePullRequestListEntry({ number: 12 })]))

      s.send(PullRequestListPanelMessage.ClickedPullRequest({ pullRequest: makePullRequestTarget(12) }))
        .expectNone()
        .emitted(
          IslandEvents.OpenPanel({
            kind: 'pr-cockpit.pull-request',
            params: { pullRequest: 'github.com/octo-org/octo-repo#12', host: 'github.com', repository: 'octo-org/octo-repo', number: '12' },
            beside: true,
            besideSameKind: true,
          }),
        )
      expect(s.model.params).toEqual(s.model.persisted)
    }),
  )
})
