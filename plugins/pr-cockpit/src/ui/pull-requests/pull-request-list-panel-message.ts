import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { PullRequestSort } from '../../domain/merge-readiness.ts'
import { AuthorFilter, ChecksFilter, DraftFilter, InvolvementFilter, PullRequestStateFilter, ReviewFilter } from '../../domain/pull-request-filters.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { RealProjects } from '../../domain/real-projects.ts'
import { FilterOptionsArgs, FoundFilterOptions } from '../queries/list-filter-options.ts'
import { ProjectListUnreadable } from '../queries/list-projects.ts'
import { PullRequestListPage, PullRequestListUnreadable } from '../queries/list-pull-requests.ts'
import { FilterPickerKind } from './filter-picker-state.ts'
import { ListPullRequestsArgs, PullRequestListParams } from './pull-request-list-params.ts'
import { SavedViewsChange, SavedViewsOutcome } from './saved-views.ts'
import { StoredSavedViews } from './saved-views-storage.ts'

export const PullRequestListPanelMessage = UiSchema.TaggedEnum({
  CompletedReadPanelParams: {
    params: Schema.Record(Schema.String, Schema.String),
    savedViews: StoredSavedViews,
    pickedViewId: Schema.NullOr(Schema.String),
  },
  OpenedWithoutSettings: { lastSettings: PullRequestListParams },
  ClickedStateFilter: { state: PullRequestStateFilter },
  ClickedInvolvementFilter: { involvement: InvolvementFilter },
  ChangedDraftFilter: { draft: DraftFilter },
  ChangedReviewFilter: { review: ReviewFilter },
  ChangedChecksFilter: { checks: ChecksFilter },
  OpenedFilterPicker: { kind: FilterPickerKind },
  TypedFilterPickerSearch: { search: Schema.String },
  PickedAuthor: { author: AuthorFilter },
  ToggledLabel: { name: Schema.String },
  ToggledProject: { path: Schema.String },
  ClickedClearTicks: {},
  ClickedApplyTicks: {},
  ClosedFilterPicker: {},
  SucceededReadFilterOptions: { found: FoundFilterOptions },
  FailedReadFilterOptions: { args: FilterOptionsArgs, failure: PullRequestListUnreadable },
  OpenedViewsMenu: {},
  ClosedViewsMenu: {},
  PickedSavedView: { id: Schema.String },
  ClickedSaveView: {},
  ClickedUpdateView: { id: Schema.String },
  ClickedRenameView: { id: Schema.String },
  ClickedDeleteView: { id: Schema.String },
  UpdatedViewName: { name: Schema.String },
  SubmittedViewName: {},
  ClosedViewNameDialog: {},
  SucceededChangeSavedViews: { change: SavedViewsChange, outcome: SavedViewsOutcome },
  FailedChangeSavedViews: {},
  ChangedSavedViews: { stored: StoredSavedViews },
  ChangedSort: { sort: PullRequestSort },
  UpdatedSearch: { search: Schema.String },
  SubmittedSearch: {},
  ClickedClearSearch: {},
  ClickedResetFilters: {},
  ClickedShowEveryProject: {},
  ClickedRefresh: {},
  ClickedRetry: {},
  SucceededRefreshPullRequestList: {},
  FailedRefreshPullRequestList: { message: Schema.String },
  ClickedLoadMore: {},
  ClickedPullRequest: { pullRequest: PullRequestTarget },
  SignalledRefetch: {},
  FocusedWindow: {},
  BlurredWindow: {},
  CompletedCheckPullRequestListAge: { stale: Schema.Boolean },
  CompletedRememberFocusForRemount: {},
  CompletedRecallPullRequestList: {
    recalled: Schema.NullOr(Schema.Struct({ args: ListPullRequestsArgs, page: PullRequestListPage })),
    stale: Schema.Boolean,
  },
  SucceededReadPullRequestList: { args: ListPullRequestsArgs, page: PullRequestListPage },
  FailedReadPullRequestList: { args: ListPullRequestsArgs, failure: PullRequestListUnreadable },
  SucceededReadMorePullRequests: { args: ListPullRequestsArgs, page: PullRequestListPage },
  FailedReadMorePullRequests: { args: ListPullRequestsArgs, failure: PullRequestListUnreadable },
  SucceededReadProjects: { found: RealProjects },
  FailedReadProjects: { failure: ProjectListUnreadable },
  TickedListTimer: {},
  CompletedLocatePanel: { inSidebar: Schema.Boolean },
})
export type PullRequestListPanelMessage = typeof PullRequestListPanelMessage.Type
