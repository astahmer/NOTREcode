import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { PullRequestActionOutput } from '../../contracts/pull-request-action-contract.ts'
import { PullRequestFilesOutput } from '../../contracts/pull-request-files-contract.ts'
import { PullRequestLinkedThreadsOutput } from '../../contracts/pull-request-linked-threads-contract.ts'
import { StartPullRequestThreadOutput } from '../../contracts/pull-request-start-thread-contract.ts'
import { RefetchReason } from '../../contracts/pull-request-refresh-contracts.ts'
import { MergeMethod } from '../../domain/forge-capabilities.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { PullRequestAction } from '../../domain/pull-request-action.ts'
import { DeleteBranchMessage } from '../pull-request-actions/delete-branch-dialog.ts'
import { PullRequestActionsMenuMessage } from '../pull-request-actions/pull-request-actions-menu.ts'
import { AutoMergeMessage } from '../pull-request-actions/auto-merge-state.ts'
import { ChosenLinesMessage } from '../pull-request-handoff/chosen-lines-message.ts'
import { ChangedImageMessage } from './changed-image-message.ts'
import { DescriptionMessage } from './description-edit-message.ts'
import { PatchExpansionMessage } from './patch-expansion-message.ts'
import { LoadedDiffMessage } from './loaded-diff-message.ts'
import { HandoffMessage } from '../pull-request-handoff/handoff-message.ts'
import { CommitsMessage } from '../pull-request-commits/commits-message.ts'
import { ConversationMessage } from '../pull-request-conversation/conversation-message.ts'
import { LabelMessage } from '../pull-request-labels/labels-state.ts'
import { ReactorMessage } from '../pull-request-reactors/reactor-state.ts'
import { TitleEditMessage } from './pull-request-title-edit.ts'
import { ReviewMessage } from '../pull-request-review/pull-request-review-message.ts'
import { ViewedFilesMessage } from '../pull-request-viewed-files/viewed-files-message.ts'
import { PullRequestActivityPage, PullRequestActivityUnreadable } from '../queries/get-pull-request-activity.ts'
import { PullRequestChecksPage, PullRequestChecksUnreadable } from '../queries/get-pull-request-checks.ts'
import { PullRequestDetailPage, PullRequestDetailUnreadable } from '../queries/get-pull-request-detail.ts'
import { PullRequestFilesUnreadable } from '../queries/get-pull-request-files.ts'
import { PullRequestLinkedThreadsUnreadable } from '../queries/list-pull-request-linked-threads.ts'
import { PullRequestTimelinePage, PullRequestTimelineUnreadable } from '../queries/get-pull-request-timeline.ts'
import { DiffSettings } from './diff-settings-storage.ts'
import { PullRequestFileTones } from './pull-request-file-tones.ts'

export const PullRequestPanelView = Schema.Literals(['summary', 'conversation', 'files'])
export type PullRequestPanelView = typeof PullRequestPanelView.Type

export const PullRequestDetailPanelMessage = UiSchema.TaggedEnum({
  CompletedReadPullRequestPanelParams: { params: Schema.Record(Schema.String, Schema.String), diffSettings: Schema.optionalKey(DiffSettings) },
  SucceededReadPullRequestDetail: { pullRequest: Schema.optionalKey(PullRequestTarget), page: PullRequestDetailPage },
  FailedReadPullRequestDetail: { pullRequest: Schema.optionalKey(PullRequestTarget), failure: PullRequestDetailUnreadable },
  SucceededReadPullRequestChecks: { pullRequest: Schema.optionalKey(PullRequestTarget), page: PullRequestChecksPage },
  FailedReadPullRequestChecks: { pullRequest: Schema.optionalKey(PullRequestTarget), failure: PullRequestChecksUnreadable },
  SucceededReadPullRequestLinkedThreads: { pullRequest: Schema.optionalKey(PullRequestTarget), output: PullRequestLinkedThreadsOutput },
  FailedReadPullRequestLinkedThreads: { pullRequest: Schema.optionalKey(PullRequestTarget), failure: PullRequestLinkedThreadsUnreadable },
  SelectedView: { view: PullRequestPanelView },
  SucceededReadPullRequestFiles: { pullRequest: Schema.optionalKey(PullRequestTarget), output: PullRequestFilesOutput },
  FailedReadPullRequestFiles: { pullRequest: Schema.optionalKey(PullRequestTarget), failure: PullRequestFilesUnreadable },
  ClickedLoadMoreFiles: { commitSha: Schema.NullOr(Schema.String) },
  SucceededReadMorePullRequestFiles: {
    pullRequest: PullRequestTarget,
    page: Schema.Int,
    expectedHeadSha: Schema.String,
    output: PullRequestFilesOutput,
  },
  FailedReadMorePullRequestFiles: {
    pullRequest: PullRequestTarget,
    page: Schema.Int,
    expectedHeadSha: Schema.String,
    message: Schema.String,
  },
  CompletedMorePullRequestFiles: {
    tones: PullRequestFileTones,
    commitSha: Schema.NullOr(Schema.String),
    diffKey: Schema.optionalKey(Schema.String),
  },
  SucceededReadPullRequestActivity: {
    pullRequest: Schema.optionalKey(PullRequestTarget),
    page: PullRequestActivityPage,
    depth: Schema.optionalKey(Schema.Int),
  },
  FailedReadPullRequestActivity: {
    pullRequest: Schema.optionalKey(PullRequestTarget),
    failure: PullRequestActivityUnreadable,
    depth: Schema.optionalKey(Schema.Int),
  },
  SucceededReadPullRequestTimeline: { pullRequest: PullRequestTarget, before: Schema.NullOr(Schema.String), page: PullRequestTimelinePage },
  FailedReadPullRequestTimeline: { pullRequest: PullRequestTarget, before: Schema.NullOr(Schema.String), failure: PullRequestTimelineUnreadable },
  ClickedLoadEarlierEvents: {},
  ClickedRetryTimeline: {},
  ClickedTimelineCommit: { sha: Schema.String },
  GotReviewMessage: { message: ReviewMessage },
  GotLabelsMessage: { message: LabelMessage },
  GotDescriptionMessage: { message: DescriptionMessage },
  GotReactorMessage: { message: ReactorMessage },
  GotAutoMergeMessage: { message: AutoMergeMessage },
  GotTitleEditMessage: { message: TitleEditMessage },
  GotPullRequestActionsMenuMessage: { message: PullRequestActionsMenuMessage },
  GotDeleteBranchMessage: { message: DeleteBranchMessage },
  GotHandoffMessage: { message: HandoffMessage },
  GotChosenLinesMessage: { message: ChosenLinesMessage },
  GotCommitsMessage: { message: CommitsMessage },
  GotConversationMessage: { message: ConversationMessage },
  ClickedRemarkLink: { address: Schema.String },
  DismissedRemarkArrival: {},
  GotViewedFilesMessage: { message: ViewedFilesMessage },
  GotChangedImageMessage: { message: ChangedImageMessage },
  GotPatchExpansionMessage: { message: PatchExpansionMessage },
  GotLoadedDiffMessage: { message: LoadedDiffMessage },
  CompletedHighlightPullRequestFiles: { tones: PullRequestFileTones, diffKey: Schema.optionalKey(Schema.String) },
  ToggledFile: { path: Schema.String, open: Schema.Boolean },
  ToggledAllFiles: { open: Schema.Boolean, paths: Schema.optionalKey(Schema.Array(Schema.String)) },
  OpenedDiffOptions: {},
  ClosedDiffOptions: {},
  ChangedDiffSettings: { settings: DiffSettings },
  ReceivedDiffSettings: { settings: DiffSettings },
  ShowedWhitespace: { path: Schema.String, hunkIndex: Schema.NullOr(Schema.Int) },
  ToggledFileTree: {},
  ToggledFileTreeFolder: { path: Schema.String, open: Schema.Boolean, activeKey: Schema.String },
  FoldedAllFileTreeFolders: { open: Schema.Boolean, folders: Schema.Array(Schema.String), activeKey: Schema.NullOr(Schema.String) },
  MovedFileTreeFocus: { key: Schema.String },
  FocusedFileTreeRow: { key: Schema.String },
  BlurredFileTreeRow: {},
  ChoseFileInTree: { path: Schema.String, key: Schema.String },
  ClosedFileTreeDrawer: { restoreFocus: Schema.Boolean },
  MeasuredFileTreeLayout: { compact: Schema.Boolean, diffNarrow: Schema.optionalKey(Schema.Boolean) },
  ShowedFileTreeTestFiles: {},
  CompletedFocusFileTree: {},
  CompletedFocusDiffLine: { path: Schema.String, found: Schema.Boolean },
  CompletedFocusFileHead: {},
  CompletedFocusAfterDeleteBranch: {},
  TickedDetailTimer: {},
  TickedChecksTimer: {},
  ClickedRefresh: {},
  ClickedRetry: {},
  SucceededRefreshPullRequest: {},
  FailedRefreshPullRequest: { message: Schema.String },
  ClickedCopyLink: { url: Schema.String },
  SucceededCopyPullRequestLink: {},
  FailedCopyPullRequestLink: { message: Schema.String },
  SignalledRefetch: { reason: RefetchReason, pullRequest: Schema.NullOr(PullRequestTarget) },
  FocusedWindow: {},
  CompletedCheckPullRequestDetailAge: { stale: Schema.Boolean },
  ClickedReadyForReview: {},
  ClickedMerge: {},
  RequestedCloseMergeDialog: {},
  SelectedMergeMethod: { method: MergeMethod },
  SubmittedMergeForm: {},
  SucceededRunPullRequestAction: { pullRequest: PullRequestTarget, action: PullRequestAction, output: PullRequestActionOutput },
  FailedRunPullRequestAction: { pullRequest: PullRequestTarget, action: PullRequestAction, message: Schema.String },
  ClickedRetryPullRequestAction: {},
  ClickedReviewNewCommits: {},
  ClickedFixChecks: {},
  ClickedResolveConflicts: {},
  ClickedStartThread: {},
  SucceededStartPullRequestThread: {
    pullRequest: Schema.optionalKey(PullRequestTarget),
    prompt: Schema.optionalKey(Schema.String),
    output: StartPullRequestThreadOutput,
  },
  FailedStartPullRequestThread: {
    pullRequest: Schema.optionalKey(PullRequestTarget),
    prompt: Schema.optionalKey(Schema.String),
    message: Schema.String,
  },
})
export type PullRequestDetailPanelMessage = typeof PullRequestDetailPanelMessage.Type

// oxlint-disable-next-line antislop/no-export-bag -- the panel message constructors: the detail panel, its views, the other panel parts and the scene tests wrap sub-panel messages through these got-message helpers
export const gotPullRequestActionsMenuMessage = (message: PullRequestActionsMenuMessage) =>
  PullRequestDetailPanelMessage.GotPullRequestActionsMenuMessage({ message })
export const gotViewedFilesMessage = (message: ViewedFilesMessage) => PullRequestDetailPanelMessage.GotViewedFilesMessage({ message })

export const gotDescriptionMessage = (message: DescriptionMessage) => PullRequestDetailPanelMessage.GotDescriptionMessage({ message })

export const gotConversationMessage = (message: ConversationMessage) => PullRequestDetailPanelMessage.GotConversationMessage({ message })

export const gotReactorMessage = (message: ReactorMessage) => PullRequestDetailPanelMessage.GotReactorMessage({ message })

export const gotTitleEditMessage = (message: TitleEditMessage) => PullRequestDetailPanelMessage.GotTitleEditMessage({ message })

export const gotLabelsMessage = (message: LabelMessage) => PullRequestDetailPanelMessage.GotLabelsMessage({ message })
export const gotChangedImageMessage = (message: ChangedImageMessage) => PullRequestDetailPanelMessage.GotChangedImageMessage({ message })

export const gotPatchExpansionMessage = (message: PatchExpansionMessage) => PullRequestDetailPanelMessage.GotPatchExpansionMessage({ message })

export const gotLoadedDiffMessage = (message: LoadedDiffMessage) => PullRequestDetailPanelMessage.GotLoadedDiffMessage({ message })
