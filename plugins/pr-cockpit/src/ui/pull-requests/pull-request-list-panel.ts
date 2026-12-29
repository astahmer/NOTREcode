import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { Command, Component, Mount, Subscription } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import type { IslandModule } from '@notrecode/web-plugin'
import { explainError } from '@notrecode/web-plugin/errors'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { Duration, Effect, Option, Schema, Stream } from 'effect'
import { OPEN_PULL_REQUESTS_IN_MAIN, PULL_REQUEST_PANEL_KIND } from '../../contracts/pr-cockpit-panels.ts'
import { prCockpitPullRequestsInvalidate, prCockpitPullRequestsRefetchSignals } from '../../contracts/pull-request-refresh-contracts.ts'
import { RefreshButton } from '../components/refresh-button.ts'
import { css } from '@notrecode/design/css'
import { writePullRequestPanelParams } from '../pull-request-detail/pull-request-panel-params.ts'
import type { PullRequestFilterOptionKind } from '../../domain/pull-request-filter-options.ts'
import { realProjectFilter, RealProjects } from '../../domain/real-projects.ts'
import { FilterOptionsArgs, readFilterOptions } from '../queries/list-filter-options.ts'
import { ProjectListUnreadable, readProjects } from '../queries/list-projects.ts'
import {
  nextPullRequestListCursorOf,
  pullRequestListItemsOf,
  pullRequestListMoreFailureOf,
  pullRequestListPagesAfter,
  pullRequestListPagesAfterMore,
  PullRequestListPages,
  PullRequestListUnreadable,
  readPullRequestListPage,
} from '../queries/list-pull-requests.ts'
import { readAgainEvery } from '../queries/read-again-every.ts'
import { answeredWith, failedWith, latestValueOf, notAskedAnswer, readingAnswer, RemoteAnswer } from '../queries/remote-answer.ts'
import { recallPickedView, rememberPickedView } from './picked-view-memo.ts'
import { PanelFocusTarget, rememberFocusAfterRemount } from './focus-after-remount.ts'
import { FilterPickerDialog } from './filter-picker-dialog.ts'
import { FilterPickerState, toggleLabel, toggleProject } from './filter-picker-state.ts'
import type { ForgeOptionsPicker } from './filter-picker-state.ts'
import { tryToKeepLastSettings, readLastSettingsOrDefaults } from './last-settings-storage.ts'
import { LocatePanel } from './locate-panel.ts'
import { keepPullRequestListPage, recallPullRequestListPage } from './pull-request-list-memo.ts'
import { PullRequestListPanelMessage } from './pull-request-list-panel-message.ts'
import {
  defaultPullRequestListParams,
  hasPullRequestListParams,
  labelsOfParams,
  ListPullRequestsArgs,
  paramsOnRealProjects,
  projectsOfParams,
  PullRequestListParams,
  pullRequestListArgsKey,
  pullRequestListArgsOf,
  readPullRequestListParams,
  samePullRequestListParams,
  writeLabelsParam,
  writeProjectsParam,
  writePullRequestListParams,
} from './pull-request-list-params.ts'
import {
  displayPullRequestList,
  headerSummaryOf,
  LoadingRows,
  PullRequestListContent,
  PullRequestListMoreState,
  PullRequestListToolbar,
} from './pull-request-list-view.ts'
import { SavedViewsChange, viewNameProblem } from './saved-views.ts'
import {
  noSavedViews,
  openedNameDialogToRename,
  openedNameDialogToSave,
  savedViewsChanged,
  savedViewsRead,
  savedViewsRefused,
  SavedViewsState,
} from './saved-views-state.ts'
import { changeSavedViews, newSavedViewId, readSavedViews, savedViewsChanges } from './saved-views-storage.ts'
import { ViewNameDialog } from './view-name-dialog.ts'

export class ReadPanelParams extends Command.Service<ReadPanelParams>()('pr-cockpit/ReadPanelParams', {
  args: {},
  success: PullRequestListPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () =>
        hasPullRequestListParams(params)
          ? readSavedViews.pipe(
              Effect.orElseSucceed(() => ({ views: [], setAsideAs: null })),
              Effect.map(savedViews =>
                PullRequestListPanelMessage.CompletedReadPanelParams({ params, savedViews, pickedViewId: recallPickedView(readPullRequestListParams(params)) }),
              ),
            )
          : Effect.map(readLastSettingsOrDefaults, settings => PullRequestListPanelMessage.OpenedWithoutSettings({ lastSettings: settings }))
    }),
  )
}

export class RefreshPullRequestList extends Command.Service<RefreshPullRequestList>()('pr-cockpit/RefreshPullRequestList', {
  args: {},
  success: PullRequestListPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(prCockpitPullRequestsInvalidate, {}).pipe(
          Effect.match({
            onSuccess: () => PullRequestListPanelMessage.SucceededRefreshPullRequestList(),
            onFailure: error => PullRequestListPanelMessage.FailedRefreshPullRequestList({ message: explainError(error).text }),
          }),
        )
    }),
  )
}

const SEARCH_SETTLE_MILLIS = 250

const STALE_AFTER_MILLIS = 10_000

const READ_AGAIN_EVERY_MILLIS = 5 * 60_000

export class ReadPullRequestList extends Command.Service<ReadPullRequestList>()('pr-cockpit/ReadPullRequestList', {
  args: { args: ListPullRequestsArgs, delayMillis: Schema.Int },
  success: PullRequestListPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ args, delayMillis }) =>
        Effect.sleep(Duration.millis(delayMillis)).pipe(
          Effect.andThen(readPullRequestListPage(args, Option.none())),
          Effect.tap(page => Effect.sync(() => keepPullRequestListPage(args, page))),
          Effect.match({
            onSuccess: page => PullRequestListPanelMessage.SucceededReadPullRequestList({ args, page }),
            onFailure: failure => PullRequestListPanelMessage.FailedReadPullRequestList({ args, failure }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

export class ReadMorePullRequests extends Command.Service<ReadMorePullRequests>()('pr-cockpit/ReadMorePullRequests', {
  args: { args: ListPullRequestsArgs, cursor: Schema.Record(Schema.String, Schema.String) },
  success: PullRequestListPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ args, cursor }) =>
        readPullRequestListPage(args, Option.some(cursor)).pipe(
          Effect.match({
            onSuccess: page => PullRequestListPanelMessage.SucceededReadMorePullRequests({ args, page }),
            onFailure: failure => PullRequestListPanelMessage.FailedReadMorePullRequests({ args, failure }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

export class ReadProjects extends Command.Service<ReadProjects>()('pr-cockpit/ReadProjects', {
  args: {},
  success: PullRequestListPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        readProjects().pipe(
          Effect.match({
            onSuccess: found => PullRequestListPanelMessage.SucceededReadProjects({ found }),
            onFailure: failure => PullRequestListPanelMessage.FailedReadProjects({ failure }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

export class ReadFilterOptions extends Command.Service<ReadFilterOptions>()('pr-cockpit/ReadFilterOptions', {
  args: { args: FilterOptionsArgs, delayMillis: Schema.Int },
  success: PullRequestListPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ args, delayMillis }) =>
        Effect.sleep(Duration.millis(delayMillis)).pipe(
          Effect.andThen(readFilterOptions(args)),
          Effect.match({
            onSuccess: found => PullRequestListPanelMessage.SucceededReadFilterOptions({ found }),
            onFailure: failure => PullRequestListPanelMessage.FailedReadFilterOptions({ args, failure }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

export class RecallPullRequestList extends Command.Service<RecallPullRequestList>()('pr-cockpit/RecallPullRequestList', {
  args: { args: ListPullRequestsArgs },
  success: PullRequestListPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(({ args }) =>
    Effect.clockWith(clock =>
      Effect.map(clock.currentTimeMillis, now => {
        const recalled = recallPullRequestListPage(args)
        return PullRequestListPanelMessage.CompletedRecallPullRequestList({
          recalled,
          stale:
            recalled === null ||
            pullRequestListArgsKey(recalled.args) !== pullRequestListArgsKey(args) ||
            now - recalled.page.receivedAtMillis >= STALE_AFTER_MILLIS,
        })
      }),
    ),
  )
}

export class CheckPullRequestListAge extends Command.Service<CheckPullRequestListAge>()('pr-cockpit/CheckPullRequestListAge', {
  args: { receivedAtMillis: Schema.Int },
  success: PullRequestListPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(({ receivedAtMillis }) =>
    Effect.clockWith(clock =>
      Effect.map(clock.currentTimeMillis, now =>
        PullRequestListPanelMessage.CompletedCheckPullRequestListAge({ stale: now - receivedAtMillis >= STALE_AFTER_MILLIS }),
      ),
    ),
  )
}

export class RememberFocusForRemount extends Command.Service<RememberFocusForRemount>()('pr-cockpit/RememberFocusForRemount', {
  args: { focus: Schema.NullOr(PanelFocusTarget), pickedView: Schema.optionalKey(Schema.Struct({ params: PullRequestListParams, id: Schema.String })) },
  success: PullRequestListPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(({ focus, pickedView }) =>
    Effect.sync(() => {
      if (focus !== null) {
        rememberFocusAfterRemount(focus)
      }
      if (pickedView !== undefined) {
        rememberPickedView(pickedView.params, pickedView.id)
      }
      return PullRequestListPanelMessage.CompletedRememberFocusForRemount()
    }),
  )
}

export class RememberPickedView extends Command.Service<RememberPickedView>()('pr-cockpit/RememberPickedView', {
  args: { params: PullRequestListParams, id: Schema.String },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(({ params, id }) =>
    Effect.sync(() => {
      rememberPickedView(params, id)
      return Component.noop
    }),
  )
}

export class KeepLastSettings extends Command.Service<KeepLastSettings>()('pr-cockpit/KeepLastSettings', {
  args: { params: PullRequestListParams },
  success: Component.Noop,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(({ params }) => Effect.as(tryToKeepLastSettings(params), Component.noop))
}

const changeSavedViewsAndReport = (change: SavedViewsChange) =>
  changeSavedViews(change).pipe(
    Effect.match({
      onSuccess: outcome => PullRequestListPanelMessage.SucceededChangeSavedViews({ change, outcome }),
      onFailure: () => PullRequestListPanelMessage.FailedChangeSavedViews(),
    }),
  )

export class ChangeSavedViews extends Command.Service<ChangeSavedViews>()('pr-cockpit/ChangeSavedViews', {
  args: { change: SavedViewsChange },
  success: PullRequestListPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(({ change }) => changeSavedViewsAndReport(change))
}

export class SaveNewView extends Command.Service<SaveNewView>()('pr-cockpit/SaveNewView', {
  args: { name: Schema.String, params: PullRequestListParams },
  success: PullRequestListPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(({ name, params }) =>
    Effect.suspend(() => changeSavedViewsAndReport({ _tag: 'Add', id: newSavedViewId(), name, params })),
  )
}

const refetchSignals = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* KernelClient

    return Stream.merge(
      client.stream(prCockpitPullRequestsRefetchSignals, {}).pipe(Stream.map(() => PullRequestListPanelMessage.SignalledRefetch())),
      Connection.returns(client).pipe(Stream.map(() => PullRequestListPanelMessage.SignalledRefetch())),
    )
  }),
).pipe(Stream.catchCause(() => Stream.empty))

export const PullRequestListPanelModel = Schema.Struct({
  restored: Schema.Boolean,
  params: PullRequestListParams,
  persisted: PullRequestListParams,
  refreshing: Schema.Boolean,
  refreshFailure: Schema.NullOr(Schema.String),
  list: RemoteAnswer(PullRequestListPages, PullRequestListUnreadable),
  more: PullRequestListMoreState,
  projects: RemoteAnswer(RealProjects, ProjectListUnreadable),
  filterPicker: Schema.NullOr(FilterPickerState),
  savedViews: SavedViewsState,
})
export type PullRequestListPanelModel = typeof PullRequestListPanelModel.Type

const PullRequestListPanelDef = Html.component({
  name: 'PullRequestListPanel',
  model: PullRequestListPanelModel,
  message: PullRequestListPanelMessage,
  events: IslandEvents,
})

const readParamsCompleted = PullRequestListPanelDef.update('CompletedReadPanelParams', ($, { params, savedViews, pickedViewId }) => {
  const read = readPullRequestListParams(params)
  return $.evolve({
    restored: true,
    params: read,
    persisted: read,
    list: readingAnswer,
    projects: readingAnswer,
    savedViews: { ...noSavedViews, ...savedViews, pickedId: pickedViewId },
  }).run(RecallPullRequestList.make({ args: pullRequestListArgsOf(read) }), ReadProjects.make())
})

type PullRequestListPanelUpdate = Parameters<typeof readParamsCompleted>[0]

const readListFor = ($: PullRequestListPanelUpdate, params: PullRequestListParams, delayMillis: number) =>
  $.evolve({ params, list: readingAnswer, more: { _tag: 'Idle' } }).run(ReadPullRequestList.make({ args: pullRequestListArgsOf(params), delayMillis }))

const readList = ($: PullRequestListPanelUpdate) => readListFor($, $.model.params, 0)

const recallCompleted = PullRequestListPanelDef.update('CompletedRecallPullRequestList', ($, { recalled, stale }) => {
  if (!$.model.list.waiting) {
    return $.model
  }
  if (recalled === null) {
    return readList($)
  }
  const shown = $.evolve({ list: { _tag: 'Success', value: { args: recalled.args, pages: [recalled.page] }, waiting: stale } })
  return stale ? shown.run(ReadPullRequestList.make({ args: pullRequestListArgsOf($.model.params), delayMillis: 0 })) : shown
})

const forCurrentArgs = ($: PullRequestListPanelUpdate, args: ListPullRequestsArgs) =>
  pullRequestListArgsKey(args) === pullRequestListArgsKey(pullRequestListArgsOf($.model.params))

const readListSucceeded = PullRequestListPanelDef.update('SucceededReadPullRequestList', ($, { args, page }) => {
  if (!forCurrentArgs($, args)) {
    return $.model
  }
  const held = latestValueOf($.model.list)
  const heldPages = held !== null && pullRequestListArgsKey(held.args) === pullRequestListArgsKey(args) ? held.pages : []
  return $.evolve({ list: answeredWith({ args, pages: pullRequestListPagesAfter(heldPages, page) }), more: { _tag: 'Idle' } })
})

const readListFailed = PullRequestListPanelDef.update('FailedReadPullRequestList', ($, { args, failure }) =>
  forCurrentArgs($, args) ? $.evolve({ list: answer => failedWith(answer, failure) }) : $.model,
)

const clickedLoadMore = PullRequestListPanelDef.update('ClickedLoadMore', $ => {
  const held = latestValueOf($.model.list)
  const last = held?.pages.at(-1)
  const cursor = last === undefined ? Option.none() : nextPullRequestListCursorOf(last)
  return held === null || $.model.more._tag === 'Loading' || !forCurrentArgs($, held.args) || Option.isNone(cursor)
    ? $.model
    : $.evolve({ more: { _tag: 'Loading' } }).run(ReadMorePullRequests.make({ args: held.args, cursor: cursor.value }))
})

const readMoreSucceeded = PullRequestListPanelDef.update('SucceededReadMorePullRequests', ($, { args, page }) => {
  const held = latestValueOf($.model.list)
  if (held === null || !forCurrentArgs($, args) || pullRequestListArgsKey(held.args) !== pullRequestListArgsKey(args)) {
    return $.model
  }
  const failure = pullRequestListMoreFailureOf(page)
  const more: PullRequestListMoreState = failure === null ? { _tag: 'Idle' } : { _tag: 'Failed', failure }
  return $.evolve({ list: answeredWith({ args, pages: pullRequestListPagesAfterMore(held.pages, page) }), more })
})

const readMoreFailed = PullRequestListPanelDef.update('FailedReadMorePullRequests', ($, { args, failure }) =>
  forCurrentArgs($, args) ? $.evolve({ more: { _tag: 'Failed', failure } }) : $.model,
)

const rememberFocusCompleted = PullRequestListPanelDef.update('CompletedRememberFocusForRemount', $ =>
  samePullRequestListParams($.model.params, $.model.persisted)
    ? $.model
    : $.evolve({ persisted: $.model.params }).emit(IslandEvents.ParamsChanged({ params: writePullRequestListParams($.model.params) })),
)

const rememberForRemount = (params: PullRequestListParams, pickedId: string | null, focus: PanelFocusTarget | null) =>
  RememberFocusForRemount.make({ focus, ...(pickedId === null ? null : { pickedView: { params, id: pickedId } }) })

const remountWouldCloseSomething = ({ filterPicker, savedViews }: PullRequestListPanelModel): boolean =>
  filterPicker !== null || savedViews.menuOpen || savedViews.nameDialog !== null

const windowBlurred = PullRequestListPanelDef.update('BlurredWindow', $ =>
  !$.model.restored || remountWouldCloseSomething($.model) || samePullRequestListParams($.model.params, $.model.persisted)
    ? $.model
    : $.run(rememberForRemount($.model.params, $.model.savedViews.pickedId, null)),
)

const refreshRequested = PullRequestListPanelDef.update($ =>
  $.model.refreshing ? $.model : $.evolve({ refreshing: true, refreshFailure: null }).run(RefreshPullRequestList.make()),
)

const withParams = ($: PullRequestListPanelUpdate, next: PullRequestListParams, delayMillis: number) => {
  const changed =
    pullRequestListArgsKey(pullRequestListArgsOf(next)) === pullRequestListArgsKey(pullRequestListArgsOf($.model.params))
      ? $.evolve({ params: next })
      : readListFor($, next, delayMillis)
  return changed.run(KeepLastSettings.make({ params: next }))
}

const changedParams = ($: PullRequestListPanelUpdate, next: PullRequestListParams, focus: PanelFocusTarget) =>
  samePullRequestListParams(next, $.model.params) ? $.model : withParams($, next, 0).run(rememberForRemount(next, $.model.savedViews.pickedId, focus))

const filterOptionsArgsOf = (params: PullRequestListParams, kind: PullRequestFilterOptionKind, search: string): FilterOptionsArgs => ({
  kind,
  search: search.trim().toLowerCase(),
  ...(params.projects === '' ? null : { projects: projectsOfParams(params) }),
})

const workingFoldersOf = ({ projects }: PullRequestListPanelModel) => latestValueOf(projects)?.workingFolders ?? []

const openedFilterPicker = PullRequestListPanelDef.update('OpenedFilterPicker', ($, { kind }) =>
  kind === 'projects'
    ? $.evolve({
        filterPicker: { kind, search: '', ticked: realProjectFilter(projectsOfParams($.model.params), workingFoldersOf($.model)) },
        projects: readingAnswer,
      }).run(ReadProjects.make())
    : $.evolve({ filterPicker: { kind, search: '', ticked: labelsOfParams($.model.params), options: readingAnswer(notAskedAnswer) } }).run(
        ReadFilterOptions.make({ args: filterOptionsArgsOf($.model.params, kind, ''), delayMillis: 0 }),
      ),
)

const readProjectsSucceeded = PullRequestListPanelDef.update('SucceededReadProjects', ($, { found }) =>
  $.evolve({
    projects: answeredWith(found),
    filterPicker: picker => (picker?.kind === 'projects' ? { ...picker, ticked: realProjectFilter(picker.ticked, found.workingFolders) } : picker),
  }),
)

const typedFilterPickerSearch = PullRequestListPanelDef.update('TypedFilterPickerSearch', ($, { search }) => {
  const picker = $.model.filterPicker
  if (picker === null) {
    return $.model
  }
  return picker.kind === 'projects'
    ? $.evolve({ filterPicker: { ...picker, search } })
    : $.evolve({ filterPicker: { ...picker, search, options: readingAnswer(picker.options) } }).run(
        ReadFilterOptions.make({ args: filterOptionsArgsOf($.model.params, picker.kind, search), delayMillis: SEARCH_SETTLE_MILLIS }),
      )
})

const pickerAwaiting = ($: PullRequestListPanelUpdate, args: FilterOptionsArgs): ForgeOptionsPicker | null => {
  const picker = $.model.filterPicker
  return picker !== null && picker.kind !== 'projects' && picker.kind === args.kind && picker.search.trim().toLowerCase() === args.search ? picker : null
}

const readFilterOptionsSucceeded = PullRequestListPanelDef.update('SucceededReadFilterOptions', ($, { found }) => {
  const picker = pickerAwaiting($, found.args)
  return picker === null ? $.model : $.evolve({ filterPicker: { ...picker, options: answeredWith(found) } })
})

const readFilterOptionsFailed = PullRequestListPanelDef.update('FailedReadFilterOptions', ($, { args, failure }) => {
  const picker = pickerAwaiting($, args)
  return picker === null ? $.model : $.evolve({ filterPicker: { ...picker, options: failedWith(picker.options, failure) } })
})

const withTicked = ($: PullRequestListPanelUpdate, change: (ticked: FilterPickerState['ticked']) => FilterPickerState['ticked']) => {
  const picker = $.model.filterPicker
  return picker === null ? $.model : $.evolve({ filterPicker: { ...picker, ticked: change(picker.ticked) } })
}

const appliedPicked = ($: PullRequestListPanelUpdate, next: PullRequestListParams, focus: PanelFocusTarget) =>
  samePullRequestListParams(next, $.model.params)
    ? $.evolve({ filterPicker: null })
    : withParams($, next, 0)
        .evolve({ filterPicker: null })
        .run(rememberForRemount(next, $.model.savedViews.pickedId, focus))

const clickedApplyTicks = PullRequestListPanelDef.update('ClickedApplyTicks', $ => {
  const { filterPicker: picker, params } = $.model
  if (picker === null) {
    return $.model
  }
  return picker.kind === 'projects'
    ? appliedPicked($, { ...params, projects: writeProjectsParam(picker.ticked) }, 'projects')
    : appliedPicked($, { ...params, labels: writeLabelsParam(picker.ticked) }, 'labels')
})

const withSavedViews = ($: PullRequestListPanelUpdate, savedViews: SavedViewsState) => $.evolve({ savedViews })

const pickedSavedView = PullRequestListPanelDef.update('PickedSavedView', ($, { id }) => {
  const { savedViews, params } = $.model
  const view = savedViews.views.find(each => each.id === id)
  if (view === undefined) {
    return $.model
  }
  const picked = { ...savedViews, menuOpen: false, pickedId: id }
  const applied = withParams($, view.params, 0).evolve({ savedViews: picked })
  return samePullRequestListParams(view.params, params)
    ? applied.run(RememberPickedView.make({ params: view.params, id }))
    : applied.run(rememberForRemount(view.params, id, 'views'))
})

const changeSavedViewsSucceeded = PullRequestListPanelDef.update('SucceededChangeSavedViews', ($, { change, outcome }) => {
  const changed = withSavedViews($, savedViewsChanged($.model.savedViews, change, outcome))
  return outcome._tag === 'Changed' && change._tag !== 'Delete' ? changed.run(RememberPickedView.make({ params: $.model.params, id: change.id })) : changed
})

const clickedRenameView = PullRequestListPanelDef.update('ClickedRenameView', ($, { id }) => {
  const view = $.model.savedViews.views.find(each => each.id === id)
  return view === undefined ? $.model : withSavedViews($, openedNameDialogToRename($.model.savedViews, view))
})

const updatedViewName = PullRequestListPanelDef.update('UpdatedViewName', ($, { name }) => {
  const { nameDialog } = $.model.savedViews
  return nameDialog === null ? $.model : withSavedViews($, { ...$.model.savedViews, nameDialog: { ...nameDialog, name, touched: true } })
})

const submittedViewName = PullRequestListPanelDef.update('SubmittedViewName', $ => {
  const { savedViews, params } = $.model
  const { nameDialog } = savedViews
  if (nameDialog === null) {
    return $.model
  }
  const { name, renamedId } = nameDialog
  const submitted = withSavedViews($, { ...savedViews, nameDialog: { ...nameDialog, touched: true } })
  if (viewNameProblem(savedViews.views, name, renamedId) !== null) {
    return submitted
  }
  return submitted.run(renamedId === null ? SaveNewView.make({ name, params }) : ChangeSavedViews.make({ change: { _tag: 'Rename', id: renamedId, name } }))
})

const windowFocused = PullRequestListPanelDef.update('FocusedWindow', $ => {
  const list = $.model.list
  const received = list._tag === 'Success' && !list.waiting ? Option.fromUndefinedOr(list.value.pages[0]?.receivedAtMillis) : Option.none()
  return Option.match(received, {
    onNone: () => $.model,
    onSome: receivedAtMillis => $.run(CheckPullRequestListAge.make({ receivedAtMillis })),
  })
})

const readListUnlessBusy = ($: PullRequestListPanelUpdate) => ($.model.refreshing || $.model.list.waiting ? $.model : readList($))

const styles = {
  /** The host's page (`panelClasses.page`) caps its width at 1200 px. */
  page: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 2.5,
    width: '100%',
    minWidth: 0,
    paddingTop: 2,
    paddingBottom: 3,
    paddingInline: 3,
    color: 'fg',
    paneNarrow: { paddingTop: 1, paddingBottom: 2, paddingInline: 1.5, gap: 2 },
    phone: { paddingTop: 1, paddingBottom: 2, paddingInline: 1.5, gap: 2 },
  }),
}

const PullRequestListPanelNoDeps = PullRequestListPanelDef.make({
  init: $ =>
    $.set({
      restored: false,
      params: defaultPullRequestListParams,
      persisted: defaultPullRequestListParams,
      refreshing: false,
      refreshFailure: null,
      list: notAskedAnswer,
      more: { _tag: 'Idle' },
      projects: notAskedAnswer,
      filterPicker: null,
      savedViews: noSavedViews,
    }).run(ReadPanelParams.make()),
  subscriptions: $ =>
    $.model.restored
      ? [
          Subscription.make('refetch-signals', refetchSignals),
          readAgainEvery('pull-request-list-timer', pullRequestListArgsKey(pullRequestListArgsOf($.model.params)), READ_AGAIN_EVERY_MILLIS, () =>
            PullRequestListPanelMessage.TickedListTimer(),
          ),
          Subscription.make('saved-views', savedViewsChanges.pipe(Stream.map(stored => PullRequestListPanelMessage.ChangedSavedViews({ stored })))),
          HtmlSubscription.onWindow('focus', () => PullRequestListPanelMessage.FocusedWindow()),
          HtmlSubscription.onWindow('blur', () => PullRequestListPanelMessage.BlurredWindow()),
        ]
      : [],
  update: {
    CompletedReadPanelParams: readParamsCompleted,
    // The layout mounts the body again on them. The panel then has settings of its own, which no other panel's change reaches, even after a reload.
    OpenedWithoutSettings: ($, { lastSettings }) => $.emit(IslandEvents.ParamsChanged({ params: writePullRequestListParams(lastSettings) })),
    ClickedStateFilter: ($, { state }) => changedParams($, { ...$.model.params, state }, 'state'),
    ClickedInvolvementFilter: ($, { involvement }) => changedParams($, { ...$.model.params, involvement }, 'involvement'),
    ChangedDraftFilter: ($, { draft }) => changedParams($, { ...$.model.params, draft }, 'draft'),
    ChangedReviewFilter: ($, { review }) => changedParams($, { ...$.model.params, review }, 'review'),
    ChangedChecksFilter: ($, { checks }) => changedParams($, { ...$.model.params, checks }, 'checks'),
    OpenedFilterPicker: openedFilterPicker,
    TypedFilterPickerSearch: typedFilterPickerSearch,
    PickedAuthor: ($, { author }) => appliedPicked($, { ...$.model.params, author }, 'author'),
    ToggledLabel: ($, { name }) => withTicked($, ticked => toggleLabel(ticked, name)),
    ToggledProject: ($, { path }) => withTicked($, ticked => toggleProject(ticked, path)),
    ClickedClearTicks: $ => withTicked($, () => []),
    ClickedApplyTicks: clickedApplyTicks,
    ClosedFilterPicker: $ => $.evolve({ filterPicker: null }),
    SucceededReadFilterOptions: readFilterOptionsSucceeded,
    FailedReadFilterOptions: readFilterOptionsFailed,
    OpenedViewsMenu: $ => withSavedViews($, { ...$.model.savedViews, menuOpen: true, menuProblem: null }),
    ClosedViewsMenu: $ => withSavedViews($, { ...$.model.savedViews, menuOpen: false }),
    PickedSavedView: pickedSavedView,
    ClickedSaveView: $ => withSavedViews($, openedNameDialogToSave($.model.savedViews, $.model.params)),
    ClickedUpdateView: ($, { id }) => $.run(ChangeSavedViews.make({ change: { _tag: 'Update', id, params: $.model.params } })),
    ClickedRenameView: clickedRenameView,
    ClickedDeleteView: ($, { id }) => $.run(ChangeSavedViews.make({ change: { _tag: 'Delete', id } })),
    UpdatedViewName: updatedViewName,
    SubmittedViewName: submittedViewName,
    ClosedViewNameDialog: $ => withSavedViews($, { ...$.model.savedViews, nameDialog: null }),
    SucceededChangeSavedViews: changeSavedViewsSucceeded,
    FailedChangeSavedViews: $ => withSavedViews($, savedViewsRefused($.model.savedViews)),
    ChangedSavedViews: ($, { stored }) => withSavedViews($, savedViewsRead($.model.savedViews, stored)),
    ChangedSort: ($, { sort }) => changedParams($, { ...$.model.params, sort }, 'sort'),
    UpdatedSearch: ($, { search }) => withParams($, { ...$.model.params, search }, SEARCH_SETTLE_MILLIS),
    SubmittedSearch: $ =>
      samePullRequestListParams($.model.params, $.model.persisted) ? $.model : $.run(rememberForRemount($.model.params, $.model.savedViews.pickedId, 'search')),
    ClickedClearSearch: $ => changedParams($, { ...$.model.params, search: '' }, 'search'),
    ClickedResetFilters: $ => changedParams($, { ...defaultPullRequestListParams, sort: $.model.params.sort, search: $.model.params.search }, 'state'),
    ClickedShowEveryProject: $ => changedParams($, { ...$.model.params, projects: '' }, 'projects'),
    ClickedRefresh: refreshRequested,
    ClickedRetry: refreshRequested,
    SucceededRefreshPullRequestList: $ => readList($).evolve({ refreshing: false }),
    FailedRefreshPullRequestList: ($, { message }) => readList($).evolve({ refreshing: false, refreshFailure: message }),
    CompletedRecallPullRequestList: recallCompleted,
    SucceededReadPullRequestList: readListSucceeded,
    FailedReadPullRequestList: readListFailed,
    ClickedLoadMore: clickedLoadMore,
    SucceededReadMorePullRequests: readMoreSucceeded,
    FailedReadMorePullRequests: readMoreFailed,
    SucceededReadProjects: readProjectsSucceeded,
    FailedReadProjects: ($, { failure }) => $.evolve({ projects: answer => failedWith(answer, failure) }),
    TickedListTimer: readListUnlessBusy,
    CompletedLocatePanel: ($, { inSidebar }) =>
      inSidebar ? $.emit(IslandEvents.RunCommand({ command: 'panel.open', input: { ...OPEN_PULL_REQUESTS_IN_MAIN } })) : $.model,
    ClickedPullRequest: ($, { pullRequest }) =>
      $.emit(IslandEvents.OpenPanel({ kind: PULL_REQUEST_PANEL_KIND, params: writePullRequestPanelParams(pullRequest), beside: true, besideSameKind: true })),
    SignalledRefetch: readListUnlessBusy,
    FocusedWindow: windowFocused,
    BlurredWindow: windowBlurred,
    CompletedCheckPullRequestListAge: ($, { stale }) => (stale ? readListUnlessBusy($) : $.model),
    CompletedRememberFocusForRemount: rememberFocusCompleted,
  },
  view: (h, model) => {
    const display = displayPullRequestList(model.refreshing ? readingAnswer(model.list) : model.list, model.more, pullRequestListArgsOf(model.params))
    const workingFolders = workingFoldersOf(model)
    const params = paramsOnRealProjects(model.params, workingFolders)
    const savedViews = {
      ...model.savedViews,
      views: model.savedViews.views.map(view => ({ ...view, params: paramsOnRealProjects(view.params, workingFolders) })),
    }
    return h.main
      .class(styles.page)
      .attr('data-pr-cockpit', 'pull-requests')
      .onMount(LocatePanel({}).pipe(Mount.map(({ inSidebar }) => PullRequestListPanelMessage.CompletedLocatePanel({ inSidebar }))))
      .children(
        PanelParts.header(h, {
          title: 'Pull requests',
          ...headerSummaryOf(display, params),
          actions: [RefreshButton(h, { refreshing: model.refreshing, onPress: PullRequestListPanelMessage.ClickedRefresh() })],
        }),
        model.restored && PullRequestListToolbar(h, { params, knownProjects: latestValueOf(model.projects)?.projects ?? [], savedViews }),
        model.refreshFailure !== null && PanelParts.error(h, { message: `Refresh failed: ${model.refreshFailure}` }),
        model.restored ? PullRequestListContent(h, { display, params }) : LoadingRows(h),
        model.filterPicker !== null &&
          FilterPickerDialog(h, {
            picker: model.filterPicker,
            loaded: pullRequestListItemsOf(latestValueOf(model.list)?.pages ?? []),
            author: model.params.author,
            labels: labelsOfParams(model.params),
            projects: projectsOfParams(params),
            projectList: model.projects,
          }),
        model.savedViews.nameDialog !== null && ViewNameDialog(h, { dialog: model.savedViews.nameDialog, views: model.savedViews.views }),
      )
  },
})

export const PullRequestListPanel = PullRequestListPanelNoDeps.pipe(
  Component.provide(
    [
      ReadPanelParams.layer,
      RefreshPullRequestList.layer,
      ReadPullRequestList.layer,
      ReadMorePullRequests.layer,
      ReadProjects.layer,
      ReadFilterOptions.layer,
      RecallPullRequestList.layer,
      CheckPullRequestListAge.layer,
      RememberFocusForRemount.layer,
      RememberPickedView.layer,
      KeepLastSettings.layer,
      ChangeSavedViews.layer,
      SaveNewView.layer,
    ],
    { local: true },
  ),
)

export default { component: PullRequestListPanel, events: IslandEvents } satisfies IslandModule
