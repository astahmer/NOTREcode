import { Command, Component, Mount, Subscription } from '@effect/ui'
import { Html, HtmlCommand, HtmlSubscription } from '@effect/ui/html'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import type { IslandModule } from '@notrecode/web-plugin'
import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { panelClasses } from '@notrecode/web-plugin/panel'
import { Duration, Effect, Match, Option, Queue, Schema, Stream } from 'effect'
import type { DateTime } from 'effect'
import { PULL_REQUEST_PANEL_KIND } from '../../contracts/pr-cockpit-panels.ts'
import { prCockpitPullRequestsRunAction } from '../../contracts/pull-request-action-contract.ts'
import { prCockpitPullRequestsThreadComments } from '../../contracts/pull-request-activity-contract.ts'
import { PullRequestFilesOutput } from '../../contracts/pull-request-files-contract.ts'
import { PullRequestLinkedThreadsOutput } from '../../contracts/pull-request-linked-threads-contract.ts'
import { prCockpitPullRequestsInvalidate, prCockpitPullRequestsRefetchSignals } from '../../contracts/pull-request-refresh-contracts.ts'
import { prCockpitPullRequestsReviewerCandidates, prCockpitPullRequestsWriteReview } from '../../contracts/pull-request-review-contracts.ts'
import { prCockpitPullRequestsStartThread } from '../../contracts/pull-request-start-thread-contract.ts'
import type { StartPullRequestThreadOutput } from '../../contracts/pull-request-start-thread-contract.ts'
import type { RefetchReason } from '../../contracts/pull-request-refresh-contracts.ts'
import { PullRequestAction } from '../../domain/pull-request-action.ts'
import { PullRequestActivityDepth } from '../../domain/pull-request-activity.ts'
import type { PullRequestActivity } from '../../domain/pull-request-activity.ts'
import { headBranchLabelOf } from '../../domain/pull-request-branch-checkout.ts'
import { diffLineKey, diffLineRefOf } from '../../domain/diff-placement.ts'
import { mergePullRequestFiles } from '../../domain/pull-request-files.ts'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import { parsePullRequestRemarkLink } from '../../domain/pull-request-remark-link.ts'
import { PullRequestReviewWrite } from '../../domain/pull-request-review.ts'
import type { DiffLineRef, ReviewAnchor } from '../../domain/pull-request-review.ts'
import type { PatchHunk } from '../../domain/unified-patch.ts'
import { PullRequestTarget, pullRequestTargetKey, samePullRequestTarget } from '../../domain/pull-request-target.ts'
import { permittedPullRequestActions } from '../../domain/forge-capabilities.ts'
import type { MergeMethod } from '../../domain/forge-capabilities.ts'
import { copyTextToClipboard } from '../components/copy-to-clipboard.ts'
import {
  deleteBranchActionOfDialog,
  DeleteBranchDialogState,
  deleteBranchDialogClosesOnRefresh,
  openedDeleteBranchDialog,
} from '../pull-request-actions/delete-branch-dialog.ts'
import { DELETE_BRANCH_ENTRY_ID } from '../pull-request-actions/delete-branch-menu-entry.ts'
import {
  failedPullRequestAction,
  failureMessageOfPullRequestActionOutput,
  idlePullRequestActionState,
  MergeDialogState,
  mergeActionOfDialog,
  openedMergeDialog,
  PullRequestActionState,
  settledPullRequestAction,
  startedPullRequestAction,
} from '../pull-request-actions/pull-request-action-state.ts'
import {
  armInlineConfirm,
  CONFIRM_GUARD_MILLIS,
  inlineConfirmForScope,
  inlineConfirmSubscriptions,
  isInlineConfirmArmed,
  pressInlineConfirm,
} from '../pull-request-actions/inline-confirm.ts'
import {
  AutoMergeState,
  autoMergeAfterConfirm,
  autoMergeMethodInForce,
  clearAutoMergeArmedHead,
  clearEnableAutoMergeConfirm,
  initialAutoMergeState,
  isConflicting,
  normalizeAutoMergeAfterDetail,
  resolveAutoMergeMethod,
} from '../pull-request-actions/auto-merge-state.ts'
import {
  initialPullRequestActionsMenuState,
  PullRequestActionsMenuMessage,
  PullRequestActionsMenuState,
  pullRequestActionsMenuEntries,
  pullRequestActionsMenuTransition,
  reconcilePullRequestActionsMenu,
} from '../pull-request-actions/pull-request-actions-menu.ts'
import {
  forgetRunningAction,
  initialRunningPullRequestActions,
  rememberRunningAction,
  runningActionFor,
  RunningPullRequestActions,
  samePullRequestAction,
} from '../pull-request-actions/running-pull-request-actions.ts'
import type { PullRequestActionsMenuChoice } from '../pull-request-actions/pull-request-actions-menu.ts'
import {
  failingChecksOf,
  fixChecksPrompt,
  fixFindingMessage,
  resolveConflictsPrompt,
  THREAD_OPEN_PAGE_COMMAND,
  threadHandoffEvents,
} from '../pull-request-actions/thread-handoff.ts'
import type { HandoffMessage } from '../pull-request-handoff/handoff-message.ts'
import { chosenLinesContext, discussionContext, fixAllFindingsPrompt, openFindingsOf } from '../pull-request-handoff/handoff-messages.ts'
import {
  chosenThreadGoneMessageOf,
  handoffPressedOf,
  handoffProblemAfterLinksRead,
  handoffTargetsOf,
  handoffTargetsOfThreads,
  handoffViewOf,
  idleHandoffState,
  PullRequestHandoffState,
} from '../pull-request-handoff/handoff-state.ts'
import type { HandoffProblem, HandoffSubject } from '../pull-request-handoff/handoff-state.ts'
import type { ChosenLinesMessage } from '../pull-request-handoff/chosen-lines-message.ts'
import {
  chosenLinesTransition,
  chosenLineButtonKey,
  ChosenLinesState,
  initialChosenLinesState,
  shownCommitOf,
  visibleChosenLinesOf,
} from '../pull-request-handoff/chosen-lines-state.ts'
import {
  CHOSEN_LINES_BAR_KEY,
  ChosenLineButtonRef,
  ChosenLinesAboveRef,
  ChosenLinesActionRef,
  ChosenLinesBelowRef,
} from '../pull-request-handoff/chosen-lines-view.ts'
import {
  HighlightPullRequestCommitFiles,
  ReadMorePullRequestCommitFiles,
  ReadPullRequestCommitFiles,
  ReadPullRequestCommits,
} from '../pull-request-commits/commits-commands.ts'
import { CommitsMessage } from '../pull-request-commits/commits-message.ts'
import { changeConversationChoice, readConversationChoice } from '../pull-request-conversation/conversation-choice-storage.ts'
import {
  conversationFocusAfterLoad,
  ConversationHiddenLineRef,
  ConversationLoadMoreButtonRef,
  ConversationLoadState,
  ConversationRemarkRef,
  conversationCanLoadMore,
  initialConversationLoadState,
  loadedRemarkFocusIsFree,
  panelLoadMoreHasFocus,
} from '../pull-request-conversation/conversation-load-more.ts'
import { ConversationMessage } from '../pull-request-conversation/conversation-message.ts'
import { ConversationChoiceChange } from '../pull-request-conversation/conversation-choice.ts'
import { ConversationState, conversationTransition, initialConversationState } from '../pull-request-conversation/conversation-state.ts'
import {
  ConversationArrivalNoticeRef,
  ConversationCommentRef,
  initialRemarkArrival,
  nextRemarkSearchAction,
  prefersReducedMotion,
  RemarkArrival,
  remarkAnchorKind,
  remarkFocusIsFree,
  remarkTargetEntryId,
  threadCursorKey,
} from '../pull-request-conversation/remark-arrival.ts'
import type { RemarkArrivalTarget } from '../pull-request-conversation/remark-arrival.ts'
import {
  initialTimelineState,
  nextTimelinePageRequest,
  PullRequestTimelineState,
  receiveTimelineFailure,
  receiveTimelinePage,
  startLoadEarlier,
  startLoadEarlierDuringRead,
  startRetryEarlier,
  startTimelineRead,
} from '../pull-request-timeline/timeline-state.ts'
import { ReadPullRequestTimeline } from '../pull-request-timeline/timeline-commands.ts'
import {
  beginCommitFilesRead,
  closeCommitsChooser,
  commitsTransition,
  initialCommitsState,
  PullRequestCommitsState,
  showAllChanges,
  shownDiffOf,
  startCommitsListRead,
} from '../pull-request-commits/commits-state.ts'
import { KeepDiffSettings } from './diff-settings-commands.ts'
import { ChangePullRequestLabels, ReadPullRequestLabelCandidates } from '../pull-request-labels/labels-commands.ts'
import { initialLabelsState, labelsAfter, labelsAfterDetailRead, PullRequestLabelsState } from '../pull-request-labels/labels-state.ts'
import type { LabelMessage } from '../pull-request-labels/labels-state.ts'
import { ReadPullRequestReactors } from '../pull-request-reactors/reactor-commands.ts'
import {
  initialReactorsState,
  reactionSignaturesOf,
  reactorsForViewSwitch,
  reactorsAfter,
  reactorSubscriptions,
  ReactorsState,
  ReactorMessage,
} from '../pull-request-reactors/reactor-state.ts'
import {
  failMoreFilePage,
  filePageEntryOf,
  filePageLimitReached,
  filePageRelationOf,
  forgetFilePageEntry,
  headMovedFilePage,
  initialFilePagesState,
  moveFilePageEntry,
  receiveMoreFilePage,
  startLoadMoreFilePage,
  FilePagesState,
} from './file-pages-state.ts'
import type { FilePageIdentity, FilePageRelation } from './file-pages-state.ts'
import type { FilesLoadMore } from './pull-request-files-view.ts'
import { FileTreeLayoutProbe } from '../pull-request-file-tree/file-tree-layout-probe.ts'
import { FileTreeRowRef, FileTreeToggleRef } from '../pull-request-file-tree/file-tree-refs.ts'
import { fileTreeFileKeyOf } from '../pull-request-file-tree/file-tree.ts'
import { visibleDiffFilesOf } from './diff-visibility.ts'
import {
  FileTreeState,
  fileTreeRowsFor,
  fileTreeShownIn,
  foldedAllFileTreeFolders,
  forgottenFileTreeState,
  initialFileTreeState,
  normalizedFileTree,
  sameFileTreeFiles,
  toggledFileTreeFolder,
} from '../pull-request-file-tree/file-tree-state.ts'
import { defaultDiffSettings, DiffSettings, diffSettingsChanges, readDiffSettings } from './diff-settings-storage.ts'
import { heldWhitespaceKeysOf, whitespaceShownFileKey, whitespaceShownHunkKey } from './whitespace-hunks.ts'
import { reviewFieldKey, ReviewMessage } from '../pull-request-review/pull-request-review-message.ts'
import {
  afterActivityRead,
  initialReviewState,
  loadedHeadShaOf,
  PullRequestReviewState,
  refusalNamesLoadedCommit,
  reviewAfter,
  shownShasWithDiffOnScreen,
  threadCommentsOf,
  unansweredWriteOf,
} from '../pull-request-review/pull-request-review-state.ts'
import type { ReviewAsk, ReviewFacts, ReviewStep } from '../pull-request-review/pull-request-review-state.ts'
import { displayPullRequestActivity, reviewing } from '../pull-request-review/review-context.ts'
import { missingDraftsFromKept, noReviewDrafts, unansweredMissingFromKept } from '../pull-request-review/review-drafts-change.ts'
import { closeReopenAfterRead, closeReopenIsRunning, closeReopenOfferOf, closeReopenPullRequestAction } from '../pull-request-review/close-reopen.ts'
import { keepReviewDrafts, readReviewDrafts, reviewDraftsChanges } from '../pull-request-review/review-drafts-storage.ts'
import { FocusQuickApprovalIfFree } from '../pull-request-review/focus-quick-approval.ts'
import { LineAboveRef, LineBelowRef, ReviewFieldRef } from '../pull-request-review/review-field-view.ts'
import { writingTabRefAt } from '../pull-request-review/writing-field.ts'
import { FindWritingCompletion, InsertWritingCompletion, ReadWritingCaret, WaitWritingCompletion } from '../pull-request-review/writing-completion-commands.ts'
import { noWritingState } from '../pull-request-review/writing-state.ts'
import { ViewButtonRef, ThreadReplyButtonRef } from '../pull-request-review/closed-text-view.ts'
import { LineCommentButtonRef } from '../pull-request-review/line-comment-button.ts'
import { lineDragSubscription } from '../pull-request-review/line-drag.ts'
import { findingOf } from '../pull-request-review/review-finding.ts'
import {
  QUICK_APPROVAL_CONFIRM_MILLIS,
  QUICK_APPROVAL_EXPIRED_SUBSCRIPTION,
  QUICK_APPROVAL_GUARD_SUBSCRIPTION,
  cancelQuickApprovalArmed,
  clearAcceptedReview,
  resetQuickApproval,
  settleQuickApproval,
  viewerApprovalOf,
} from '../pull-request-review/quick-approval.ts'
import { PullRequestActivityPage, PullRequestActivityUnreadable, readPullRequestActivity } from '../queries/get-pull-request-activity.ts'
import {
  PullRequestChecksPage,
  pullRequestChecksReadAgainMillis,
  PullRequestChecksUnreadable,
  readPullRequestChecks,
} from '../queries/get-pull-request-checks.ts'
import { PullRequestDetailPage, PullRequestDetailUnreadable, readPullRequestDetail } from '../queries/get-pull-request-detail.ts'
import { PullRequestFilesUnreadable, readPullRequestFiles } from '../queries/get-pull-request-files.ts'
import { PullRequestLinkedThreadsUnreadable, readPullRequestLinkedThreads } from '../queries/list-pull-request-linked-threads.ts'
import { readFailureMessage } from '../queries/read-failure-message.ts'
import type { PullRequestTimelinePage } from '../queries/get-pull-request-timeline.ts'
import { readAgainEvery } from '../queries/read-again-every.ts'
import { answeredWith, failedWith, latestValueOf, notAskedAnswer, readingAnswer, RemoteAnswer } from '../queries/remote-answer.ts'
import { ReadPullRequestViewedFiles, WritePullRequestFileViewed } from '../pull-request-viewed-files/viewed-files-commands.ts'
import { ViewedFilesMessage } from '../pull-request-viewed-files/viewed-files-message.ts'
import {
  beginViewedRead,
  forgottenViewedFilesState,
  initialViewedFilesState,
  nextViewedMoreRead,
  pressViewedFile,
  readMarksAfterAnswer,
  readMarksAfterFiles,
  receiveViewedFiles,
  retryMoreViewedRead,
  seedViewedFoldsOf,
  settleViewedWrite,
  takePendingViewedRead,
  ViewedFilesState,
} from '../pull-request-viewed-files/viewed-files-state.ts'
import { ViewedFileToggleRef } from '../pull-request-viewed-files/viewed-files-view.ts'
import {
  gotChangedImageMessage,
  gotConversationMessage,
  gotDescriptionMessage,
  gotLoadedDiffMessage,
  gotPatchExpansionMessage,
  gotReactorMessage,
  gotTitleEditMessage,
  gotPullRequestActionsMenuMessage,
  gotViewedFilesMessage,
  PullRequestDetailPanelMessage,
  PullRequestPanelView,
} from './pull-request-detail-panel-message.ts'
import { FocusTitleAreaIfFree, FocusTitleInputIfFree } from './focus-title-input.ts'
import { EditPullRequestTitle } from './pull-request-title-edit-commands.ts'
import {
  beginTitleEdit,
  cancelTitleEdit,
  initialTitleEditState,
  resetTitleEditState,
  settleTitleSaveFailure,
  settleTitleSaveOutput,
  shownTitleOf,
  titleEditAfterDetailRead,
  titleSaveOf,
  titleTabOf,
  typeTitle,
  TitleEditMessage,
  TitleEditState,
} from './pull-request-title-edit.ts'
import type { TitleSaveSettlement } from './pull-request-title-edit.ts'
import { TitleEditButtonRef, TitleEditInputRef } from './pull-request-title-editor.ts'
import { ChangedImageMessage } from './changed-image-message.ts'
import { EditPullRequestDescription } from './description-edit-commands.ts'
import { FocusDescriptionEditIfFree } from './description-edit-focus.ts'
import { DescriptionMessage } from './description-edit-message.ts'
import {
  cancelDescriptionEdit,
  clickedDescriptionTask,
  descriptionAfterDetailRead,
  descriptionBodyOf,
  descriptionEditorOf,
  descriptionFieldKey,
  descriptionFieldOf,
  descriptionHostBodyOf,
  descriptionKeyOfReviewMessage,
  descriptionWritingMessage,
  initialDescriptionEditState,
  openDescriptionEditor,
  settleDescriptionEdit,
  submitDescriptionEdit,
  descriptionWaitingOf,
  DescriptionEditState,
} from './description-edit-state.ts'
import type { WritingAsk } from '../pull-request-review/writing-state.ts'
import { HighlightPatchText, ReadPullRequestFileText } from './patch-expansion-commands.ts'
import { HighlightLoadedDiff, ReadPullRequestFileDiff } from './loaded-diff-commands.ts'
import { LoadedDiffMessage } from './loaded-diff-message.ts'
import {
  failLoadedDiff,
  filesWithoutLoadedPatches,
  forgetLoadedDiffFile,
  forgetLoadedDiffs,
  forgetAllChangesDiffsExcept,
  forgetLoadedDiffsOutsideBase,
  initialLoadedDiffsState,
  keepOnlyChosenCommitLoadedDiffs,
  keepOnlyFileTones,
  LoadedDiffsState,
  mergeFileTones,
  patchMatchesFile,
  pressLoadedDiff,
  receiveLoadedDiff,
  receiveLoadedDiffUnavailable,
  revealDiffLinesThrough,
  revealLimitOf,
  showMoreDiffLines,
  withLoadedPatches,
} from './loaded-diffs-state.ts'
import {
  allChangesDiffKeyOf,
  chosenCommitDiffKeyOf,
  clearLoadedPatchesFromAnswer,
  highlightedAllChangesTones,
  highlightedCommitFiles,
  listedFileForDiffKey,
  removedLoadedPatches,
  updateLoadedDiffAnswer,
} from './loaded-diff-answers.ts'
import { hunkLineCountOf, hunkLinesThroughAnchorOf } from './diff-draw-blocks.ts'
import { PatchExpansionMessage } from './patch-expansion-message.ts'
import {
  failPatchExpansion,
  forgetPatchExpansion,
  initialPatchExpansionState,
  PatchExpansionState,
  patchExpansionFileOf,
  patchTextToneSourceOf,
  pressPatchGap,
  receivePatchExpansionOutput,
  receivePatchExpansionTones,
  retryPatchExpansion,
} from './patch-expansion-state.ts'
import { patchFocusAfterGapPress, patchFocusAfterLoad, patchGapButtonRefAt, patchGapRowRefAt, patchOpenedLinesRefAt } from './patch-expansion-view.ts'
import { patchFocusAllowed } from './patch-expansion-focus.ts'
import type { PatchExpansionFocusTarget } from './patch-expansion-view.ts'
import { parsedHunksOf } from './parsed-patch-hunks.ts'
import { ReadPullRequestChangedImage } from './changed-image-commands.ts'
import { ChangedImageAreaRef } from './changed-image-view.ts'
import { DiffSpotUnderRef, FileHeadRef } from './diff-focus-refs.ts'
import {
  ChangedImagesState,
  changedImageUrlLifetime,
  changedImagesKeyOf,
  drawnImageUrlsOf,
  forgetChangedImages,
  initialChangedImagesState,
  receiveChangedImageDrawn,
  receiveChangedImageFailure,
  receiveChangedImageOutput,
  startChangedImageRead,
} from './changed-images-state.ts'
import { highlightToneSources, PullRequestFileTones, ToneSource, toneSourcesOf, toneSourcesOfPatch } from './pull-request-file-tones.ts'
import {
  detailActionFactsOf,
  displayPullRequestChecks,
  displayPullRequestDetail,
  displayPullRequestFiles,
  linkedThreadsOf,
  newestChecksRollupOf,
  PullRequestDetailContent,
} from './pull-request-detail-view.ts'
import { readPullRequestPanelParams, readPullRequestPanelRemark, writePullRequestPanelParams } from './pull-request-panel-params.ts'

export class ReadPullRequestPanelParams extends Command.Service<ReadPullRequestPanelParams>()('pr-cockpit/ReadPullRequestPanelParams', {
  args: {},
  success: PullRequestDetailPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.map(readDiffSettings, diffSettings => PullRequestDetailPanelMessage.CompletedReadPullRequestPanelParams({ params, diffSettings }))
    }),
  )
}

export class RefreshPullRequest extends Command.Service<RefreshPullRequest>()('pr-cockpit/RefreshPullRequest', {
  args: { pullRequest: PullRequestTarget },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest }) =>
        client.invoke(prCockpitPullRequestsInvalidate, { pullRequest }).pipe(
          Effect.match({
            onSuccess: () => PullRequestDetailPanelMessage.SucceededRefreshPullRequest(),
            onFailure: error => PullRequestDetailPanelMessage.FailedRefreshPullRequest({ message: explainError(error).text }),
          }),
        )
    }),
  )
}

export class ReadPullRequestDetail extends Command.Service<ReadPullRequestDetail>()('pr-cockpit/ReadPullRequestDetail', {
  args: { pullRequest: PullRequestTarget },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest }) =>
        readPullRequestDetail(pullRequest).pipe(
          Effect.match({
            onSuccess: page => PullRequestDetailPanelMessage.SucceededReadPullRequestDetail({ pullRequest, page }),
            onFailure: failure => PullRequestDetailPanelMessage.FailedReadPullRequestDetail({ pullRequest, failure }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

export class ReadPullRequestChecks extends Command.Service<ReadPullRequestChecks>()('pr-cockpit/ReadPullRequestChecks', {
  args: { pullRequest: PullRequestTarget },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest }) =>
        readPullRequestChecks(pullRequest).pipe(
          Effect.match({
            onSuccess: page => PullRequestDetailPanelMessage.SucceededReadPullRequestChecks({ pullRequest, page }),
            onFailure: failure => PullRequestDetailPanelMessage.FailedReadPullRequestChecks({ pullRequest, failure }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

export class ReadPullRequestFiles extends Command.Service<ReadPullRequestFiles>()('pr-cockpit/ReadPullRequestFiles', {
  args: { pullRequest: PullRequestTarget },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest }) =>
        readPullRequestFiles(pullRequest).pipe(
          Effect.match({
            onSuccess: output => PullRequestDetailPanelMessage.SucceededReadPullRequestFiles({ pullRequest, output }),
            onFailure: failure => PullRequestDetailPanelMessage.FailedReadPullRequestFiles({ pullRequest, failure }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

export class ReadMorePullRequestFiles extends Command.Service<ReadMorePullRequestFiles>()('pr-cockpit/ReadMorePullRequestFiles', {
  args: { pullRequest: PullRequestTarget, page: Schema.Int, expectedHeadSha: Schema.String },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, page, expectedHeadSha }) =>
        readPullRequestFiles(pullRequest, page, expectedHeadSha).pipe(
          Effect.match({
            onSuccess: output => PullRequestDetailPanelMessage.SucceededReadMorePullRequestFiles({ pullRequest, page, expectedHeadSha, output }),
            onFailure: failure =>
              PullRequestDetailPanelMessage.FailedReadMorePullRequestFiles({ pullRequest, page, expectedHeadSha, message: failure.message }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

export class ReadPullRequestActivity extends Command.Service<ReadPullRequestActivity>()('pr-cockpit/ReadPullRequestActivity', {
  args: { pullRequest: PullRequestTarget, depth: Schema.optionalKey(Schema.Int) },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, depth }) => {
        const wanted = depth ?? 1
        return readPullRequestActivity(wanted > 1 ? { ...pullRequest, depth: wanted } : pullRequest).pipe(
          Effect.match({
            onSuccess: page => PullRequestDetailPanelMessage.SucceededReadPullRequestActivity({ pullRequest, page, depth: wanted }),
            onFailure: failure => PullRequestDetailPanelMessage.FailedReadPullRequestActivity({ pullRequest, failure, depth: wanted }),
          }),
          Effect.provideService(KernelClient, client),
        )
      }
    }),
  )
}

export class RestoreReviewDrafts extends Command.Service<RestoreReviewDrafts>()('pr-cockpit/RestoreReviewDrafts', {
  args: { pullRequest: PullRequestTarget },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(({ pullRequest }) =>
    readReviewDrafts(pullRequest).pipe(
      Effect.orElseSucceed(() => ({ drafts: noReviewDrafts, setAsideAs: null })),
      Effect.map(({ drafts, setAsideAs }) => reviewing(ReviewMessage.RestoredDrafts({ pullRequest, drafts, setAsideAs }))),
    ),
  )
}

export class ChangeConversationChoice extends Command.Service<ChangeConversationChoice>()('pr-cockpit/ChangeConversationChoice', {
  args: { change: ConversationChoiceChange },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(({ change }) =>
    changeConversationChoice(change).pipe(Effect.as(gotConversationMessage(ConversationMessage.KeptConversationChoice()))),
  )
}

export class WritePullRequestReview extends Command.Service<WritePullRequestReview>()('pr-cockpit/WritePullRequestReview', {
  args: { pullRequest: PullRequestTarget, write: PullRequestReviewWrite },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, write }) =>
        client.invoke(prCockpitPullRequestsWriteReview, { pullRequest, write }).pipe(
          Effect.match({
            onSuccess: output => reviewing(ReviewMessage.SucceededWriteReview({ pullRequest, write, output })),
            onFailure: error => reviewing(ReviewMessage.FailedWriteReview({ pullRequest, write, message: explainError(error).text })),
          }),
        )
    }),
  )
}

export class ReadReviewThreadComments extends Command.Service<ReadReviewThreadComments>()('pr-cockpit/ReadReviewThreadComments', {
  args: { pullRequest: PullRequestTarget, threadId: Schema.String, cursor: Schema.String },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, threadId, cursor }) =>
        client.invoke(prCockpitPullRequestsThreadComments, { pullRequest, threadId, cursor }).pipe(
          Effect.match({
            onSuccess: output => reviewing(ReviewMessage.SucceededReadThreadComments({ threadId, cursor, output })),
            onFailure: error => reviewing(ReviewMessage.FailedReadThreadComments({ threadId, cursor, message: explainError(error).text })),
          }),
        )
    }),
  )
}

const REVIEWER_SEARCH_PAUSE_MILLIS = 250

export class FindPullRequestReviewers extends Command.Service<FindPullRequestReviewers>()('pr-cockpit/FindPullRequestReviewers', {
  args: { pullRequest: PullRequestTarget, query: Schema.String },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, query }) =>
        Effect.sleep(Duration.millis(query === '' ? 0 : REVIEWER_SEARCH_PAUSE_MILLIS)).pipe(
          Effect.andThen(client.invoke(prCockpitPullRequestsReviewerCandidates, { pullRequest, query })),
          Effect.match({
            onSuccess: output => reviewing(ReviewMessage.SucceededFindReviewers({ output })),
            onFailure: error => reviewing(ReviewMessage.FailedFindReviewers({ message: explainError(error).text })),
          }),
        )
    }),
  )
}

/**
 * Colours the changed files' diffs with the page's highlighter, off the view: the first call loads shiki and each
 * language's grammar from the page. A file in a language it has no grammar for stays plain.
 */
export class HighlightPullRequestFiles extends Command.Service<HighlightPullRequestFiles>()('pr-cockpit/HighlightPullRequestFiles', {
  args: { sources: Schema.Array(ToneSource), diffKey: Schema.String },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(({ sources, diffKey }) =>
    highlightToneSources(sources).pipe(Effect.map(tones => PullRequestDetailPanelMessage.CompletedHighlightPullRequestFiles({ tones, diffKey }))),
  )
}

export class HighlightMorePullRequestFiles extends Command.Service<HighlightMorePullRequestFiles>()('pr-cockpit/HighlightMorePullRequestFiles', {
  args: { sources: Schema.Array(ToneSource), commitSha: Schema.NullOr(Schema.String), diffKey: Schema.String },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(({ sources, commitSha, diffKey }) =>
    highlightToneSources(sources).pipe(Effect.map(tones => PullRequestDetailPanelMessage.CompletedMorePullRequestFiles({ tones, commitSha, diffKey }))),
  )
}

export class ReadPullRequestLinkedThreads extends Command.Service<ReadPullRequestLinkedThreads>()('pr-cockpit/ReadPullRequestLinkedThreads', {
  args: { pullRequest: PullRequestTarget },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest }) =>
        readPullRequestLinkedThreads(pullRequest).pipe(
          Effect.match({
            onSuccess: output => PullRequestDetailPanelMessage.SucceededReadPullRequestLinkedThreads({ pullRequest, output }),
            onFailure: failure => PullRequestDetailPanelMessage.FailedReadPullRequestLinkedThreads({ pullRequest, failure }),
          }),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

export class RunPullRequestAction extends Command.Service<RunPullRequestAction>()('pr-cockpit/RunPullRequestAction', {
  args: { pullRequest: PullRequestTarget, action: PullRequestAction },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, action }) =>
        client.invoke(prCockpitPullRequestsRunAction, { pullRequest, action }).pipe(
          Effect.match({
            onSuccess: output => PullRequestDetailPanelMessage.SucceededRunPullRequestAction({ pullRequest, action, output }),
            onFailure: error => PullRequestDetailPanelMessage.FailedRunPullRequestAction({ pullRequest, action, message: explainError(error).text }),
          }),
        )
    }),
  )
}

export class StartPullRequestThread extends Command.Service<StartPullRequestThread>()('pr-cockpit/StartPullRequestThread', {
  args: { pullRequest: PullRequestTarget, prompt: Schema.optionalKey(Schema.String) },
  success: PullRequestDetailPanelMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pullRequest, prompt }) =>
        client.invoke(prCockpitPullRequestsStartThread, { pullRequest }).pipe(
          Effect.match({
            onSuccess: output =>
              PullRequestDetailPanelMessage.SucceededStartPullRequestThread({ pullRequest, ...(prompt === undefined ? null : { prompt }), output }),
            onFailure: error =>
              PullRequestDetailPanelMessage.FailedStartPullRequestThread({
                pullRequest,
                ...(prompt === undefined ? null : { prompt }),
                message: explainError(error).text,
              }),
          }),
        )
    }),
  )
}

const DETAIL_STALE_AFTER_MILLIS = 60_000

const DETAIL_READ_AGAIN_EVERY_MILLIS = 10 * 60_000

export class CheckPullRequestDetailAge extends Command.Service<CheckPullRequestDetailAge>()('pr-cockpit/CheckPullRequestDetailAge', {
  args: { receivedAtMillis: Schema.Int },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(({ receivedAtMillis }) =>
    Effect.clockWith(clock =>
      Effect.map(clock.currentTimeMillis, now =>
        PullRequestDetailPanelMessage.CompletedCheckPullRequestDetailAge({ stale: now - receivedAtMillis >= DETAIL_STALE_AFTER_MILLIS }),
      ),
    ),
  )
}

export class CopyPullRequestLink extends Command.Service<CopyPullRequestLink>()('pr-cockpit/CopyPullRequestLink', {
  args: { url: Schema.String },
  success: PullRequestDetailPanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(({ url }) =>
    copyTextToClipboard(url).pipe(
      Effect.match({
        onSuccess: () => PullRequestDetailPanelMessage.SucceededCopyPullRequestLink(),
        onFailure: error => PullRequestDetailPanelMessage.FailedCopyPullRequestLink({ message: error.message }),
      }),
    ),
  )
}

const refetchSignals = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* KernelClient

    return Stream.merge(
      client
        .stream(prCockpitPullRequestsRefetchSignals, {})
        .pipe(Stream.map(signal => PullRequestDetailPanelMessage.SignalledRefetch({ reason: signal.reason, pullRequest: signal.pullRequest ?? null }))),
      Connection.returns(client).pipe(Stream.map(() => PullRequestDetailPanelMessage.SignalledRefetch({ reason: 'invalidated', pullRequest: null }))),
    )
  }),
).pipe(Stream.catchCause(() => Stream.empty))

const signalConcernsPullRequest = (
  signal: { readonly reason: RefetchReason; readonly pullRequest: PullRequestTarget | null },
  target: PullRequestTarget,
): boolean => signal.pullRequest === null || (signal.reason === 'invalidated' && samePullRequestTarget(signal.pullRequest, target))

const answerConcernsTarget = (target: PullRequestTarget | null, answeredFor: PullRequestTarget | undefined): boolean =>
  answeredFor === undefined || (target !== null && samePullRequestTarget(target, answeredFor))

const LinkCopy = Schema.Literals(['idle', 'copied', 'failed'])

const ThreadStartState = Schema.Struct({ starting: Schema.Boolean, problem: Schema.NullOr(Schema.String) })
type ThreadStartState = typeof ThreadStartState.Type

const idleThreadStart: ThreadStartState = { starting: false, problem: null }

const HeardHead = Schema.Struct({ sha: Schema.NonEmptyString, readAtMillis: Schema.Finite })
type HeardHead = typeof HeardHead.Type

const PullRequestDetailPanelModel = Schema.Struct({
  restored: Schema.Boolean,
  target: Schema.NullOr(PullRequestTarget),
  tabTitle: Schema.NullOr(Schema.String),
  titleEdit: TitleEditState,
  view: PullRequestPanelView,
  commits: PullRequestCommitsState,
  filePages: FilePagesState,
  conversation: ConversationState,
  conversationLoad: ConversationLoadState,
  remarkArrival: RemarkArrival,
  remarkMarkSeq: Schema.Int,
  activityDepth: PullRequestActivityDepth,
  chosenLines: ChosenLinesState,
  fileFolds: Schema.Record(Schema.String, Schema.Boolean),
  fileTree: FileTreeState,
  fileTones: PullRequestFileTones,
  diffSettings: DiffSettings,
  diffAreaNarrow: Schema.Boolean,
  diffOptionsOpen: Schema.Boolean,
  revealedFiles: Schema.Array(Schema.String),
  revealedWhitespace: Schema.Array(Schema.String),
  viewedFiles: ViewedFilesState,
  changedImages: ChangedImagesState,
  patchExpansion: PatchExpansionState,
  loadedDiffs: LoadedDiffsState,
  refreshing: Schema.Boolean,
  detailReadSeq: Schema.Int,
  detailReadAsked: Schema.Boolean,
  refreshFailure: Schema.NullOr(Schema.String),
  loadFailure: Schema.NullOr(Schema.String),
  linkCopy: LinkCopy,
  action: PullRequestActionState,
  runningActions: RunningPullRequestActions,
  actionsMenu: PullRequestActionsMenuState,
  autoMerge: AutoMergeState,
  autoMergeOutcomeReadSeq: Schema.NullOr(Schema.Int),
  mergeDialog: Schema.NullOr(MergeDialogState),
  deleteBranchDialog: Schema.NullOr(DeleteBranchDialogState),
  returnFocusAfterDeleteBranch: Schema.Boolean,
  threadStart: ThreadStartState,
  detail: RemoteAnswer(PullRequestDetailPage, PullRequestDetailUnreadable),
  checks: RemoteAnswer(PullRequestChecksPage, PullRequestChecksUnreadable),
  files: RemoteAnswer(PullRequestFilesOutput, PullRequestFilesUnreadable),
  filesBaseBranch: Schema.NullOr(Schema.String),
  filesFirstReadCount: Schema.Int,
  loadingNewCommits: Schema.Boolean,
  newestHead: Schema.NullOr(HeardHead),
  heldHead: Schema.NullOr(Schema.String),
  activity: RemoteAnswer(PullRequestActivityPage, PullRequestActivityUnreadable),
  timeline: PullRequestTimelineState,
  timelineAnswered: Schema.Boolean,
  reactors: ReactorsState,
  review: PullRequestReviewState,
  labels: PullRequestLabelsState,
  description: DescriptionEditState,
  linkedThreads: RemoteAnswer(PullRequestLinkedThreadsOutput, PullRequestLinkedThreadsUnreadable),
  handoff: PullRequestHandoffState,
})
type PullRequestDetailPanelModel = typeof PullRequestDetailPanelModel.Type

const PullRequestDetailPanelDef = Html.component({
  name: 'PullRequestDetailPanel',
  model: PullRequestDetailPanelModel,
  message: PullRequestDetailPanelMessage,
  events: IslandEvents,
})

const closedMergeDialog = PullRequestDetailPanelDef.update('RequestedCloseMergeDialog', $ => $.evolve({ mergeDialog: null }))

type PullRequestDetailPanelUpdate = Parameters<typeof closedMergeDialog>[0]

type PullRequestPanelCommands =
  | ReadPullRequestDetail
  | ReadPullRequestChecks
  | ReadPullRequestLinkedThreads
  | ReadPullRequestFiles
  | ReadMorePullRequestFiles
  | HighlightMorePullRequestFiles
  | ReadMorePullRequestCommitFiles
  | ReadPullRequestViewedFiles
  | WritePullRequestFileViewed
  | ReadPullRequestCommits
  | ReadPullRequestCommitFiles
  | ReadPullRequestActivity
  | ReadPullRequestReactors
  | ReadPullRequestChangedImage
  | ReadPullRequestTimeline
  | ReadPullRequestFileText
  | HighlightPatchText
  | ReadPullRequestFileDiff
  | HighlightLoadedDiff
  | RestoreReviewDrafts
  | ChangeConversationChoice
  | WritePullRequestReview
  | ReadPullRequestLabelCandidates
  | ChangePullRequestLabels
  | ReadReviewThreadComments
  | FindPullRequestReviewers
  | WaitWritingCompletion
  | FindWritingCompletion
  | ReadWritingCaret
  | InsertWritingCompletion
  | RefreshPullRequest
  | HighlightPullRequestFiles
  | HighlightPullRequestCommitFiles
  | RunPullRequestAction
  | StartPullRequestThread
  | KeepDiffSettings
  | EditPullRequestTitle
  | EditPullRequestDescription

type PullRequestDetailPanelStep = Component.Step<PullRequestDetailPanelModel, PullRequestDetailPanelMessage, IslandEvents, PullRequestPanelCommands>

const settleReviewShownShas = (review: PullRequestReviewState, diffOnScreen: boolean): PullRequestReviewState => ({
  ...review,
  shownShas: shownShasWithDiffOnScreen(review, diffOnScreen),
})

const activityReadDepthOf = (model: Pick<PullRequestDetailPanelModel, 'activityDepth' | 'conversationLoad'>): number =>
  model.conversationLoad._tag === 'Loading' ? model.conversationLoad.depth : model.activityDepth

const startActivityRead = (
  step: PullRequestDetailPanelStep | PullRequestDetailPanelUpdate,
  pullRequest: PullRequestTarget,
  options: { readonly depth?: number; readonly markWaiting?: boolean } = {},
): PullRequestDetailPanelStep => {
  const depth = options.depth ?? activityReadDepthOf(step.model)
  const prepared = options.markWaiting === false ? step : step.evolve({ activity: readingAnswer })
  return prepared.run(ReadPullRequestActivity.make({ pullRequest, ...(depth > 1 ? { depth } : null) }))
}

const readShownAgain = (step: PullRequestDetailPanelStep | PullRequestDetailPanelUpdate, pullRequest: PullRequestTarget, viewChosen = false) => {
  const { view, review, activity } = step.model
  const keepsActivity = activity.waiting || (activity._tag === 'Success' && activity.value.answer._tag === 'Found')
  const reading = viewChosen && view === 'summary' && keepsActivity ? step.evolve({}) : startActivityRead(step, pullRequest)
  const restoring = review.restored ? reading : reading.run(RestoreReviewDrafts.make({ pullRequest }))
  return view === 'files' || filesOutsideView(step.model)
    ? restoring.evolve({ files: readingAnswer }).run(ReadPullRequestFiles.make({ pullRequest }))
    : restoring
}

const readPullRequestAgain = (step: PullRequestDetailPanelStep | PullRequestDetailPanelUpdate, pullRequest: PullRequestTarget) => {
  const reading = step
    .evolve({ detail: readingAnswer, checks: readingAnswer, linkedThreads: readingAnswer, detailReadSeq: step.model.detailReadSeq + 1 })
    .run(ReadPullRequestDetail.make({ pullRequest }), ReadPullRequestChecks.make({ pullRequest }), ReadPullRequestLinkedThreads.make({ pullRequest }))
  const shown = readShownAgain(reading, pullRequest)
  const reread = timelineReadAllowed(shown.model)
    ? rereadTimelineWhenShown(shown, pullRequest, { force: true })
    : shown.evolve({ timeline: initialTimelineState })
  return settleQuickApprovalIn(reread)
}

const readParamsCompleted = PullRequestDetailPanelDef.update('CompletedReadPullRequestPanelParams', ($, { params, diffSettings }) => {
  const target = Option.getOrNull(readPullRequestPanelParams(params))
  const remark = readPullRequestPanelRemark(params)
  const arrival: RemarkArrival = remark === null ? initialRemarkArrival : { _tag: 'Searching', anchor: remark, tried: [] }
  const sameTarget = $.model.target !== null && target !== null && samePullRequestTarget($.model.target, target)
  const runningAtTarget = target === null ? null : runningActionFor($.model.runningActions, target)
  const restored = $.evolve({
    restored: true,
    target,
    ...(remark === null ? null : { view: 'conversation' as const }),
    timelineAnswered: false,
    titleEdit: sameTarget ? $.model.titleEdit : resetTitleEditState($.model.titleEdit),
    commits: initialCommitsState,
    filePages: initialFilePagesState,
    conversation: initialConversationState,
    conversationLoad: initialConversationLoadState,
    remarkArrival: arrival,
    remarkMarkSeq: 0,
    activityDepth: 1,
    chosenLines: initialChosenLinesState,
    fileFolds: {},
    fileTree: forgottenFileTreeState($.model.fileTree),
    diffSettings: $.model.restored ? $.model.diffSettings : (diffSettings ?? defaultDiffSettings),
    diffOptionsOpen: false,
    revealedFiles: [],
    revealedWhitespace: [],
    viewedFiles: forgottenViewedFilesState($.model.viewedFiles),
    changedImages: forgetChangedImages($.model.changedImages),
    patchExpansion: forgetPatchExpansion($.model.patchExpansion),
    loadedDiffs: forgetLoadedDiffs($.model.loadedDiffs),
    filesBaseBranch: null,
    filesFirstReadCount: 0,
    loadFailure: null,
    detailReadAsked: false,
    timeline: initialTimelineState,
    reactors: initialReactorsState,
    ...(sameTarget
      ? null
      : {
          tabTitle: null,
          detail: notAskedAnswer,
          checks: notAskedAnswer,
          linkedThreads: notAskedAnswer,
          activity: notAskedAnswer,
          files: notAskedAnswer,
          newestHead: null,
          heldHead: null,
          loadingNewCommits: false,
          refreshing: false,
          refreshFailure: null,
          linkCopy: 'idle' as const,
          action: runningAtTarget === null ? idlePullRequestActionState : startedPullRequestAction(runningAtTarget),
          actionsMenu: initialPullRequestActionsMenuState,
          autoMerge: initialAutoMergeState,
          autoMergeOutcomeReadSeq: null,
          mergeDialog: null,
          deleteBranchDialog: null,
          returnFocusAfterDeleteBranch: false,
          threadStart: idleThreadStart,
          handoff: idleHandoffState,
        }),
    labels: sameTarget ? $.model.labels : initialLabelsState,
    review: resetQuickApproval(sameTarget ? $.model.review : { ...$.model.review, discardQuestion: null, writing: noWritingState, closeReopen: null }),
  })
  const step = target === null ? restored : seedViewedFolds(startViewedReadWhenShown(readPullRequestAgain(restored, target), target))
  return target === null || remark === null ? step : step.emit(IslandEvents.PanelMoved({ params: { remark: '' } }))
})

const newestHeadOf = (known: HeardHead | null, sha: string | null, readAt: DateTime.Utc): HeardHead | null =>
  sha === null || sha === '' || (known !== null && known.readAtMillis > readAt.epochMilliseconds) ? known : { sha, readAtMillis: readAt.epochMilliseconds }

const hasCommit = (sha: string | null): sha is string => sha !== null && sha !== ''

const shownShasAfterLoad = (review: PullRequestReviewState, commit: string | null): ReadonlyArray<string> =>
  review.dialog === 'submit' && hasCommit(commit) ? [commit] : []

const newestHeadAfter = (
  model: Pick<PullRequestDetailPanelModel, 'newestHead' | 'heldHead'>,
  sha: string | null,
  readAt: DateTime.Utc,
): { readonly newestHead: HeardHead | null; readonly heldHead: string | null } =>
  model.heldHead !== null && sha !== model.heldHead
    ? { newestHead: model.newestHead, heldHead: model.heldHead }
    : { newestHead: newestHeadOf(model.newestHead, sha, readAt), heldHead: null }

const movedHeadOf = (known: HeardHead | null, sha: string): HeardHead | null => (sha === '' ? known : { sha, readAtMillis: known?.readAtMillis ?? 0 })

const headShaOf = (page: PullRequestDetailPage | null): string | null => (page?.answer._tag === 'Found' ? page.answer.detail.headSha : null)

const shownFilesOf = (model: Pick<PullRequestDetailPanelModel, 'files'>) => {
  const answer = latestValueOf(model.files)
  return answer?._tag === 'Found' ? answer : null
}

const allChangesOnScreen = (model: Pick<PullRequestDetailPanelModel, 'view' | 'commits' | 'files'>): boolean =>
  model.view === 'files' && model.commits.chosen._tag === 'AllChanges' && shownFilesOf(model) !== null

const shownDiffInModel = (model: Pick<PullRequestDetailPanelModel, 'commits' | 'files'>) =>
  shownDiffOf(model.commits.chosen, shownFilesOf(model)?.files.headSha ?? null)

const chosenLinesFilesOf = (model: Pick<PullRequestDetailPanelModel, 'commits' | 'files'>): ReadonlyArray<PullRequestFile> =>
  model.commits.chosen._tag === 'AllChanges'
    ? (shownFilesOf(model)?.files.files ?? [])
    : model.commits.chosen._tag === 'Found'
      ? model.commits.chosen.files.files
      : []

const allChangesView = (model: Pick<PullRequestDetailPanelModel, 'view' | 'commits'>): boolean =>
  model.view === 'files' && model.commits.chosen._tag === 'AllChanges'

const startViewedReadWhenShown = (step: PullRequestDetailPanelStep, target: PullRequestTarget | null): PullRequestDetailPanelStep => {
  if (target === null || !allChangesView(step.model)) {
    return step
  }
  const started = beginViewedRead(step.model.viewedFiles, target)
  return step.evolve({ viewedFiles: started.state }).run(ReadPullRequestViewedFiles.make(started.request))
}

const timelineReadAllowed = (model: Pick<PullRequestDetailPanelModel, 'view' | 'conversation'>): boolean =>
  model.view === 'conversation' && model.conversation.restored && model.conversation.choice.filters.events !== true

const rereadTimelineWhenShown = (
  step: PullRequestDetailPanelStep,
  target: PullRequestTarget,
  options: { readonly force?: boolean } = {},
): PullRequestDetailPanelStep => {
  if (!timelineReadAllowed(step.model)) {
    return step
  }
  const next = startTimelineRead(step.model.timeline, options.force === true)
  return next.started ? step.evolve({ timeline: next.state }).run(ReadPullRequestTimeline.make({ pullRequest: target, before: null })) : step
}

const startPendingViewedRead = (step: PullRequestDetailPanelStep, target: PullRequestTarget | null): PullRequestDetailPanelStep => {
  if (target === null || !allChangesView(step.model)) {
    return step
  }
  const pending = takePendingViewedRead(step.model.viewedFiles, target)
  return pending === null ? step : step.evolve({ viewedFiles: pending.state }).run(ReadPullRequestViewedFiles.make(pending.request))
}

const startViewedMoreIfNeeded = (step: PullRequestDetailPanelStep, target: PullRequestTarget | null): PullRequestDetailPanelStep => {
  if (target === null || !allChangesView(step.model)) {
    return step
  }
  const shown = shownFilesOf(step.model)
  if (shown === null) {
    return step
  }
  const next = nextViewedMoreRead(step.model.viewedFiles, target, shown.files.headSha, shown.files.files.length)
  if (next === null) {
    return step
  }
  return step.evolve({ viewedFiles: next.state }).run(ReadPullRequestViewedFiles.make(next.request))
}

const seedViewedFolds = (step: PullRequestDetailPanelStep): PullRequestDetailPanelStep => {
  const { model } = step
  if (!allChangesView(model)) {
    return step
  }
  const shown = shownFilesOf(model)
  if (shown === null) {
    return step
  }
  const seeded = seedViewedFoldsOf(model.viewedFiles, shown.files.files, shown.files.headSha)
  if (seeded.state === model.viewedFiles) {
    return step
  }
  const folds = { ...model.fileFolds }
  for (const path of seeded.foldedPaths) {
    if (!Object.hasOwn(folds, path)) {
      folds[path] = false
    }
  }
  return step.evolve({ viewedFiles: seeded.state, fileFolds: folds })
}

const applyViewedFilesMessage = ($: PullRequestDetailPanelUpdate, message: ViewedFilesMessage): PullRequestDetailPanelStep => {
  const { model } = $
  const { target } = model
  const handleLoadedViewedFilesOrFailedReadViewedFiles = (value: Extract<typeof message, { readonly _tag: 'LoadedViewedFiles' | 'FailedReadViewedFiles' }>) => {
    if (target === null) {
      return $.evolve({})
    }
    const received = receiveViewedFiles(model.viewedFiles, value, target)
    if (received === model.viewedFiles) {
      return $.evolve({})
    }
    const found = value._tag === 'LoadedViewedFiles' && value.output._tag === 'Found'
    const heard = found
      ? newestHeadAfter(model, value.output.viewedFiles.headSha, value.output.fetchedAt)
      : { newestHead: model.newestHead, heldHead: model.heldHead }
    const updated = $.evolve({ viewedFiles: received, ...heard })
    const seeded = seedViewedFolds(found ? settleQuickApprovalIn(updated) : updated)
    if (!found || !allChangesOnScreen(seeded.model)) {
      return seeded
    }
    const shownHeadSha = shownFilesOf(seeded.model)?.files.headSha ?? null
    const after = readMarksAfterAnswer(seeded.model.viewedFiles, {
      shownHeadSha,
      noNotice: newCommitsOf(seeded.model) === 'none',
    })
    if (!after.read) {
      return after.state === seeded.model.viewedFiles ? seeded : seeded.evolve({ viewedFiles: after.state })
    }
    return startPendingViewedRead(seeded.evolve({ viewedFiles: after.state }), target)
  }
  const handleSucceededWriteFileOrFailedWriteFile = (value: Extract<typeof message, { readonly _tag: 'SucceededWriteFile' | 'FailedWriteFile' }>) => {
    if (target === null) {
      return $.evolve({})
    }
    const shownHeadSha = allChangesOnScreen(model) ? (shownFilesOf(model)?.files.headSha ?? null) : null
    const settled = settleViewedWrite(model.viewedFiles, value, target, shownHeadSha)
    if (settled === null) {
      return $.evolve({})
    }
    const moved = settled.headMove
    const newestHead = moved?._tag === 'Moved' ? movedHeadOf(model.newestHead, moved.headSha) : model.newestHead
    const heldHead = moved?._tag === 'Moved' ? moved.headSha : model.heldHead
    const step: PullRequestDetailPanelStep = $.evolve({
      viewedFiles: settled.state,
      newestHead,
      heldHead,
      ...(settled.fold === null ? null : { fileFolds: { ...model.fileFolds, [settled.fold.path]: settled.fold.open } }),
    })
    const withApproval = moved?._tag === 'Moved' ? settleQuickApprovalIn(step) : step
    return seedViewedFolds(startPendingViewedRead(withApproval, target))
  }
  return Match.valueTags(message, {
    ClickedToggle: message => {
      if (target === null || !allChangesOnScreen(model)) {
        return $.evolve({})
      }
      const shown = shownFilesOf(model)
      const pressed = pressViewedFile(model.viewedFiles, { path: message.path, shownHeadSha: shown?.files.headSha ?? null })
      if (pressed === null) {
        return $.evolve({})
      }
      return $.evolve({ viewedFiles: pressed.state })
        .run(
          WritePullRequestFileViewed.make({
            pullRequest: target,
            path: pressed.request.write.path,
            viewed: pressed.request.write.viewed,
            expectedHeadSha: pressed.request.write.expectedHeadSha,
            writeId: pressed.request.writeId,
          }),
        )
        .run(HtmlCommand.focus(ViewedFileToggleRef.at(message.path), () => gotViewedFilesMessage(ViewedFilesMessage.CompletedFocusToggle())))
    },
    RetriedRead: () => {
      if (target === null || !allChangesView(model)) {
        return $.evolve({})
      }
      const retriedMore = retryMoreViewedRead(model.viewedFiles, target)
      if (retriedMore !== null) {
        return $.evolve({ viewedFiles: retriedMore.state }).run(ReadPullRequestViewedFiles.make(retriedMore.request))
      }
      const started = beginViewedRead(model.viewedFiles, target)
      return $.evolve({ viewedFiles: started.state }).run(ReadPullRequestViewedFiles.make(started.request))
    },
    LoadedViewedFiles: handleLoadedViewedFilesOrFailedReadViewedFiles,
    FailedReadViewedFiles: handleLoadedViewedFilesOrFailedReadViewedFiles,
    SucceededWriteFile: handleSucceededWriteFileOrFailedWriteFile,
    FailedWriteFile: handleSucceededWriteFileOrFailedWriteFile,
    CompletedFocusToggle: () => {
      return $.evolve({})
    },
  })
}

const viewedFilesMessageReceived = ($: PullRequestDetailPanelUpdate, message: ViewedFilesMessage): PullRequestDetailPanelStep => {
  const step = applyViewedFilesMessage($, message)
  return message._tag === 'LoadedViewedFiles' || message._tag === 'FailedReadViewedFiles' ? startViewedMoreIfNeeded(step, $.model.target) : step
}

const rereadCommitsList = (
  step: PullRequestDetailPanelStep,
  target: PullRequestTarget,
  options: { readonly force?: boolean; readonly freshForHead?: string } = {},
): PullRequestDetailPanelStep => {
  const { commits } = step.model
  if (commits.chosen._tag === 'AllChanges' && !commits.dialogOpen) {
    return step
  }
  if (options.force !== true && commits.list._tag === 'Reading') {
    return step
  }
  if (options.freshForHead !== undefined && commits.list._tag === 'Found' && commits.list.commits.headSha === options.freshForHead) {
    return step
  }
  const next = startCommitsListRead(commits, options.force === true)
  return next === commits ? step : step.evolve({ commits: next }).run(ReadPullRequestCommits.make({ pullRequest: target }))
}

const rereadFailedCommitFiles = (step: PullRequestDetailPanelStep, target: PullRequestTarget): PullRequestDetailPanelStep => {
  if (step.model.commits.chosen._tag !== 'Failed') {
    return step
  }
  const sha = step.model.commits.chosen.sha
  return step.evolve({ commits: beginCommitFilesRead(step.model.commits, sha) }).run(ReadPullRequestCommitFiles.make({ pullRequest: target, sha }))
}

const filesOutsideView = (model: PullRequestDetailPanelModel): boolean =>
  model.review.dialog === 'submit' || (model.loadingNewCommits && shownFilesOf(model) !== null)

const foundDetailOf = (page: PullRequestDetailPage | null) => (page?.answer._tag === 'Found' ? page.answer.detail : null)

interface SettledAutoMergeOutcome {
  readonly action: PullRequestActionState
  readonly settledAtReadSeq: number | null
}

const settleAutoMergeOutcomeAfterRead = (
  action: PullRequestActionState,
  detail: PullRequestDetail | null,
  detailReadSeq: number,
  settledAtReadSeq: number | null,
  ignoreOlderRead = true,
): SettledAutoMergeOutcome => {
  const { outcome, lastAction } = action
  if (
    detail !== null &&
    detail.state !== 'open' &&
    outcome !== null &&
    (lastAction?._tag === 'enable-auto-merge' || lastAction?._tag === 'disable-auto-merge')
  ) {
    return { action: { ...action, outcome: null }, settledAtReadSeq: null }
  }
  if (outcome?._tag === 'Failed' && outcome.unknown && lastAction !== null && detail !== null) {
    const wanted =
      lastAction._tag === 'enable-auto-merge'
        ? detail.autoMerge?.method === lastAction.method
        : lastAction._tag === 'disable-auto-merge'
          ? detail.autoMerge === null
          : null
    if (wanted === true) {
      return {
        action: { ...action, outcome: { _tag: lastAction._tag === 'enable-auto-merge' ? 'AutoMergeEnabled' : 'AutoMergeDisabled' } },
        settledAtReadSeq: null,
      }
    }
  }
  if (outcome === null || (outcome._tag !== 'AutoMergeEnabled' && outcome._tag !== 'AutoMergeDisabled')) {
    return { action, settledAtReadSeq }
  }
  if (ignoreOlderRead && settledAtReadSeq !== null && detailReadSeq <= settledAtReadSeq) {
    return { action, settledAtReadSeq }
  }
  const reflected = detail !== null && (outcome._tag === 'AutoMergeEnabled' ? detail.autoMerge !== null : detail.autoMerge === null)
  return { action: reflected ? action : { ...action, outcome: null }, settledAtReadSeq: reflected ? detailReadSeq : null }
}

const releaseArmedAutoMergeForHead = (model: Pick<PullRequestDetailPanelModel, 'autoMerge' | 'actionsMenu'>, headSha: string) => {
  const { autoMerge } = model
  if (headSha === '' || autoMerge.armedHeadSha === null || autoMerge.armedHeadSha === headSha) {
    return null
  }
  const confirm = clearEnableAutoMergeConfirm(model.actionsMenu.confirm, true)
  return {
    autoMerge: clearAutoMergeArmedHead(autoMerge),
    ...(confirm === model.actionsMenu.confirm ? null : { actionsMenu: { ...model.actionsMenu, confirm } }),
  }
}

const baseBranchOf = (model: Pick<PullRequestDetailPanelModel, 'detail'>): string | null => foundDetailOf(latestValueOf(model.detail))?.baseBranch ?? null

const changedBetween = (known: PullRequestDetailPage | null, page: PullRequestDetailPage): boolean => {
  const before = foundDetailOf(known)
  const now = foundDetailOf(page)
  return now !== null && (before === null || before.headSha !== now.headSha || before.updatedAt.epochMilliseconds !== now.updatedAt.epochMilliseconds)
}

const actionsMenuButtonShown = (model: PullRequestDetailPanelModel): boolean => menuEntriesOf(model).length > 0

const reconcileActionsMenuState = (
  actionsMenu: PullRequestActionsMenuState,
  entries: ReturnType<typeof pullRequestActionsMenuEntries>,
  primaryEnable: { readonly was: boolean; readonly now: boolean },
): PullRequestActionsMenuState => {
  if (actionsMenu.confirm?.actionId === 'enable-auto-merge' && primaryEnable.was) {
    if (!primaryEnable.now) {
      return { ...actionsMenu, confirm: null }
    }
    return entries.length === 0 && actionsMenu.open ? { ...actionsMenu, open: false } : actionsMenu
  }
  return reconcilePullRequestActionsMenu(actionsMenu, entries)
}

const detailRead = PullRequestDetailPanelDef.update('SucceededReadPullRequestDetail', ($, { page }) => {
  const { target, view, activity, files } = $.model
  const { answer } = page
  const deleteBranchRunning = target !== null && runningActionFor($.model.runningActions, target)?._tag === 'delete-branch'
  const resolveDeleteBranchFocus = $.model.returnFocusAfterDeleteBranch && !deleteBranchRunning
  const heldPage = latestValueOf($.model.detail)
  const previousArmedMethod = foundDetailOf(heldPage)?.autoMerge?.method ?? null
  const heldFailure =
    answer._tag === 'ForgeRequestFailed' && foundDetailOf(heldPage) !== null ? new PullRequestDetailUnreadable({ message: readFailureMessage(answer) }) : null
  const clearsStaleLoadFailure = answer._tag === 'Found' && shownFilesOf($.model) === null && answer.detail.headSha !== headShaOf(heldPage)
  const heard =
    answer._tag === 'Found' ? newestHeadAfter($.model, answer.detail.headSha, answer.fetchedAt) : { newestHead: $.model.newestHead, heldHead: $.model.heldHead }
  const pageRead =
    heldFailure !== null ? $.evolve({ detail: answer => failedWith(answer, heldFailure), ...heard }) : $.evolve({ detail: answeredWith(page), ...heard })
  const closesHandoff = heldFailure === null && !(answer._tag === 'Found' && answer.detail.state === 'open')
  const closesCommits = heldFailure === null && answer._tag !== 'Found'
  let cleared = pageRead
  if (closesHandoff) {
    cleared = cleared.evolve({ handoff: handoff => ({ ...handoff, chooser: null }) })
  }
  if (closesCommits) {
    cleared = cleared.evolve({
      commits: commits => closeCommitsChooser(commits),
      deleteBranchDialog: null,
      ...(deleteBranchRunning ? null : { returnFocusAfterDeleteBranch: false }),
    })
  }
  if (heldFailure === null && answer._tag === 'Found' && deleteBranchDialogClosesOnRefresh(answer.detail)) {
    cleared = cleared.evolve({
      deleteBranchDialog: null,
      ...(deleteBranchRunning ? null : { returnFocusAfterDeleteBranch: false }),
    })
  }
  const loadAnswer = $.model.loadingNewCommits && !$.model.refreshing && shownFilesOf($.model) === null
  const loadedWithoutDiff = loadAnswer && answer._tag === 'Found'
  const failedWithoutDiff = loadAnswer && answer._tag !== 'Found'
  const detailReadAsked = $.model.refreshing && $.model.detailReadAsked
  const oldBaseBranch = baseBranchOf($.model)
  const newBaseBranch = answer._tag === 'Found' ? answer.detail.baseBranch : null
  const baseBranchChanged = target !== null && newBaseBranch !== null && oldBaseBranch !== newBaseBranch
  const shownBefore = shownFilesOf($.model)
  const filesPageRelation: FilePageRelation | null =
    target !== null && shownBefore !== null && newBaseBranch !== null
      ? (() => {
          const firstRead = shownBefore.files.files.slice(0, $.model.filesFirstReadCount)
          const before: FilePageIdentity = {
            pullRequest: pullRequestTargetKey(target),
            baseBranch: $.model.filesBaseBranch,
            headSha: shownBefore.files.headSha,
            commitSha: null,
            firstRead,
          }
          return filePageRelationOf(before, { ...before, baseBranch: newBaseBranch })
        })()
      : null
  const baseBranchCleanup = baseBranchChanged
    ? (() => {
        const loadedDiffs = forgetLoadedDiffsOutsideBase($.model.loadedDiffs, pullRequestTargetKey(target), newBaseBranch)
        const removed = removedLoadedPatches($.model.loadedDiffs, loadedDiffs)
        const answers = clearLoadedPatchesFromAnswer(loadedDiffAnswersOf($.model), removed)
        let filePages = $.model.filePages
        let filesBaseBranch = $.model.filesBaseBranch
        if (filesPageRelation === 'base-became-known' && shownBefore !== null) {
          const oldKey = allChangesDiffKeyOf(target, shownBefore, filesBaseBranch)
          const newKey = allChangesDiffKeyOf(target, shownBefore, newBaseBranch)
          if (oldKey !== null && newKey !== null) {
            filePages = moveFilePageEntry(filePages, oldKey, newKey)
          }
          filesBaseBranch = newBaseBranch
        } else if (filesPageRelation === 'changed' && shownBefore !== null) {
          const oldKey = filesBaseBranch === null ? null : allChangesDiffKeyOf(target, shownBefore, filesBaseBranch)
          const newKey = newBaseBranch === null ? null : allChangesDiffKeyOf(target, shownBefore, newBaseBranch)
          if (oldKey !== null) {
            filePages = forgetFilePageEntry(filePages, oldKey)
          }
          if (newKey !== null) {
            filePages = forgetFilePageEntry(filePages, newKey)
          }
        }
        return {
          loadedDiffs,
          files: answers.files,
          commits: answers.commits,
          filePages,
          filesBaseBranch,
          ...forgetShownDiff($.model),
        }
      })()
    : null
  const loadCleanup = (() => {
    if (loadedWithoutDiff) {
      return {
        loadingNewCommits: false,
        loadFailure: null,
        heldHead: null,
        review: {
          ...$.model.review,
          shownShas: shownShasAfterLoad($.model.review, headShaOf(page)),
          tasks: $.model.review.tasks.filter(task => task.failure?._tag !== 'HeadMoved'),
        },
      }
    }
    if (failedWithoutDiff) {
      return { loadingNewCommits: false, loadFailure: readFailureMessage(answer) }
    }
    if (clearsStaleLoadFailure) {
      return { loadFailure: null }
    }
    return null
  })()
  const answered = cleared.evolve({
    detailReadAsked,
    labels: answer._tag === 'Found' ? labelsAfterDetailRead($.model.labels, answer.detail.labels) : $.model.labels,
    ...(baseBranchCleanup ?? null),
    ...(loadCleanup ?? null),
  })
  const offered =
    answer._tag === 'Found' ? closeReopenOfferOf(answer.detail.state, permittedPullRequestActions(answer.capabilities, answer.detail.merge).actions) : undefined
  const withOffer = answered.evolve({
    review: review => {
      const closeReopen = closeReopenAfterRead(review.closeReopen, offered)
      return closeReopen === review.closeReopen ? review : { ...review, closeReopen }
    },
  })
  const changed = target !== null && changedBetween(latestValueOf($.model.detail), page)
  const rereadsActivity = changed && latestValueOf(activity) !== null && !activity.waiting
  const withActivity = rereadsActivity && target !== null ? startActivityRead(withOffer, target) : withOffer
  const withTimeline =
    changed && target !== null
      ? timelineReadAllowed({ view, conversation: $.model.conversation })
        ? rereadTimelineWhenShown(withActivity, target, { force: heldPage !== null })
        : withActivity.evolve({ timeline: initialTimelineState })
      : withActivity
  const filesBaseChanged = filesPageRelation === 'changed' && shownBefore !== null
  const rereadsFiles =
    !files.waiting &&
    (filesBaseChanged || (changed && files._tag !== 'Initial' && ((view === 'files' && shownFilesOf($.model) === null) || filesOutsideView($.model))))
  const read =
    rereadsFiles && target !== null ? withTimeline.evolve({ files: readingAnswer }).run(ReadPullRequestFiles.make({ pullRequest: target })) : withTimeline
  const titled =
    answer._tag !== 'Found'
      ? read
      : (() => {
          const nextTitleEdit = titleEditAfterDetailRead(read.model.titleEdit, read.model.detailReadSeq)
          const tabTitle = titleTabOf(answer.detail.number, shownTitleOf(nextTitleEdit, answer.detail.title))
          const withTitleEdit = nextTitleEdit === read.model.titleEdit ? read : read.evolve({ titleEdit: nextTitleEdit })
          return tabTitle === withTitleEdit.model.tabTitle
            ? withTitleEdit
            : withTitleEdit.evolve({ tabTitle }).emit(IslandEvents.TitleChanged({ title: tabTitle }))
        })()
  const settled = settleQuickApprovalIn(titled)
  const normal = changed && target !== null ? rereadCommitsList(settled, target, { force: true }) : settled
  const autoMerge = answer._tag === 'Found' ? normalizeAutoMergeAfterDetail($.model.autoMerge, answer.detail, answer.capabilities, previousArmedMethod) : null
  const withAutoMerge =
    autoMerge === null
      ? normal
      : normal.evolve({
          ...(autoMerge.state === normal.model.autoMerge ? null : { autoMerge: autoMerge.state }),
          ...(clearEnableAutoMergeConfirm(normal.model.actionsMenu.confirm, autoMerge.clearEnableConfirm) === normal.model.actionsMenu.confirm
            ? null
            : { actionsMenu: { ...normal.model.actionsMenu, confirm: null } }),
        })
  const settledOutcome = settleAutoMergeOutcomeAfterRead(
    withAutoMerge.model.action,
    answer._tag === 'Found' ? answer.detail : null,
    withAutoMerge.model.detailReadSeq,
    withAutoMerge.model.autoMergeOutcomeReadSeq,
  )
  const withAction = withAutoMerge.evolve({
    action: settledOutcome.action,
    autoMergeOutcomeReadSeq: settledOutcome.settledAtReadSeq,
  })
  const readNow = actionFactsOf(withAction.model)
  const entries = readNow === null ? [] : menuEntriesOf(withAction.model)
  const actionsMenu = reconcileActionsMenuState(withAction.model.actionsMenu, entries, {
    was: actionFactsOf($.model)?.facts.control === 'enable-auto-merge',
    now: readNow?.facts.control === 'enable-auto-merge',
  })
  const closesDeleteBranchDialog =
    readNow !== null && withAction.model.deleteBranchDialog !== null && !entries.some(row => row._tag === 'Entry' && row.id === DELETE_BRANCH_ENTRY_ID)
  const disarmedEnable = withAction.model.actionsMenu.confirm?.actionId === 'enable-auto-merge' && actionsMenu.confirm === null
  const autoMergeAfterReconcile = disarmedEnable ? clearAutoMergeArmedHead(withAction.model.autoMerge) : withAction.model.autoMerge
  const reconciled =
    actionsMenu === withAction.model.actionsMenu && autoMergeAfterReconcile === withAction.model.autoMerge && !closesDeleteBranchDialog
      ? withAction
      : withAction.evolve({
          ...(actionsMenu === withAction.model.actionsMenu ? null : { actionsMenu }),
          ...(autoMergeAfterReconcile === withAction.model.autoMerge ? null : { autoMerge: autoMergeAfterReconcile }),
          ...(closesDeleteBranchDialog ? { deleteBranchDialog: null } : null),
        })
  const arrived = advanceRemarkArrival(reconciled)
  if (!resolveDeleteBranchFocus) {
    return arrived
  }
  const resolved = arrived.evolve({ returnFocusAfterDeleteBranch: false })
  if (actionsMenuButtonShown(resolved.model) || target === null) {
    return resolved
  }
  return resolved.run(
    FocusTitleAreaIfFree.make({ panelKey: pullRequestTargetKey(target) }).pipe(
      Command.map(() => PullRequestDetailPanelMessage.CompletedFocusAfterDeleteBranch()),
    ),
  )
})

const checksRead = PullRequestDetailPanelDef.update('SucceededReadPullRequestChecks', ($, { page }) => {
  const { answer } = page
  const heard =
    answer._tag === 'Found' ? newestHeadAfter($.model, answer.checks.headSha, answer.fetchedAt) : { newestHead: $.model.newestHead, heldHead: $.model.heldHead }
  const released = answer._tag === 'Found' ? releaseArmedAutoMergeForHead($.model, answer.checks.headSha) : null
  const wasPrimaryEnable = actionFactsOf($.model)?.facts.control === 'enable-auto-merge'
  const settled = settleQuickApprovalIn($.evolve({ checks: answeredWith(page), ...heard, ...(released ?? null) }))
  const actionsMenu = reconcileActionsMenuState(settled.model.actionsMenu, menuEntriesOf(settled.model), {
    was: wasPrimaryEnable,
    now: actionFactsOf(settled.model)?.facts.control === 'enable-auto-merge',
  })
  const disarmedEnable = settled.model.actionsMenu.confirm?.actionId === 'enable-auto-merge' && actionsMenu.confirm === null
  const autoMerge = disarmedEnable ? clearAutoMergeArmedHead(settled.model.autoMerge) : settled.model.autoMerge
  return actionsMenu === settled.model.actionsMenu && autoMerge === settled.model.autoMerge
    ? settled
    : settled.evolve({
        ...(actionsMenu === settled.model.actionsMenu ? null : { actionsMenu }),
        ...(autoMerge === settled.model.autoMerge ? null : { autoMerge }),
      })
})

const restartFailedRemarkArrival = (step: PullRequestDetailPanelStep | PullRequestDetailPanelUpdate): PullRequestDetailPanelStep => {
  const arrival = step.model.remarkArrival
  return arrival._tag === 'Failed' ? step.evolve({ remarkArrival: { _tag: 'Searching', anchor: arrival.anchor, tried: [], reread: true } }) : step.evolve({})
}

const refreshRequested = PullRequestDetailPanelDef.update($ => {
  const { target } = $.model
  if ($.model.refreshing || target === null) {
    return $.model
  }
  const restarted = restartFailedRemarkArrival($)
  return settleQuickApprovalIn(
    restarted.evolve({ refreshing: true, detailReadAsked: true, refreshFailure: null }).run(RefreshPullRequest.make({ pullRequest: target })),
  )
})

const signalledRefetch = PullRequestDetailPanelDef.update('SignalledRefetch', ($, signal) => {
  const { target } = $.model
  return $.model.refreshing || target === null || !signalConcernsPullRequest(signal, target)
    ? $.model
    : seedViewedFolds(startViewedReadWhenShown(readPullRequestAgain($, target), target))
})

const windowFocused = PullRequestDetailPanelDef.update('FocusedWindow', $ => {
  const held = latestValueOf($.model.detail)
  return held !== null && !$.model.detail.waiting ? $.run(CheckPullRequestDetailAge.make({ receivedAtMillis: held.receivedAtMillis })) : $.model
})

const detailAgeChecked = PullRequestDetailPanelDef.update('CompletedCheckPullRequestDetailAge', ($, { stale }) => {
  const { target } = $.model
  return stale && target !== null ? readPullRequestAgain($, target) : $.model
})

const detailTimerTicked = PullRequestDetailPanelDef.update('TickedDetailTimer', $ => {
  const { target } = $.model
  return target === null || $.model.detail.waiting
    ? $.model
    : settleQuickApprovalIn(
        $.evolve({ detail: readingAnswer, detailReadSeq: $.model.detailReadSeq + 1 }).run(ReadPullRequestDetail.make({ pullRequest: target })),
      )
})

const checksTimerTicked = PullRequestDetailPanelDef.update('TickedChecksTimer', $ => {
  const { target } = $.model
  return target === null || $.model.checks.waiting ? $.model : $.evolve({ checks: readingAnswer }).run(ReadPullRequestChecks.make({ pullRequest: target }))
})

const enterView = (step: PullRequestDetailPanelStep | PullRequestDetailPanelUpdate, view: PullRequestPanelView): PullRequestDetailPanelStep => {
  const entered = step.evolve({ view, reactors: reactorsForViewSwitch(step.model.reactors) })
  return view === 'conversation' ? entered : entered.evolve({ remarkArrival: initialRemarkArrival })
}

const switchToView = (step: PullRequestDetailPanelStep | PullRequestDetailPanelUpdate, view: PullRequestPanelView): PullRequestDetailPanelStep => {
  const { target } = step.model
  const chosen = enterView(step, view).evolve({ diffOptionsOpen: false, review: cancelQuickApprovalArmed(step.model.review) })
  const settled = allChangesOnScreen(chosen.model) ? chosen.evolve({ review: review => settleReviewShownShas(review, true) }) : chosen
  const reading = target === null ? settled : readShownAgain(settled, target, true)
  const withTimeline = target === null ? reading : rereadTimelineWhenShown(reading, target, { force: false })
  return startViewedMoreIfNeeded(settleQuickApprovalIn(seedViewedFolds(startViewedReadWhenShown(withTimeline, target))), target)
}

const enterConversationForRemark = (step: PullRequestDetailPanelStep | PullRequestDetailPanelUpdate): PullRequestDetailPanelStep => {
  const { target } = step.model
  const chosen = enterView(step, 'conversation').evolve({
    diffOptionsOpen: false,
    review: cancelQuickApprovalArmed(step.model.review),
  })
  return target === null ? chosen : rereadTimelineWhenShown(chosen, target, { force: false })
}

const selectedView = PullRequestDetailPanelDef.update('SelectedView', ($, { view }) => (view === $.model.view ? $.model : switchToView($, view)))

const settleFilesRead = (next: PullRequestDetailPanelStep): PullRequestDetailPanelStep =>
  settleQuickApprovalIn(allChangesOnScreen(next.model) ? next.evolve({ review: review => settleReviewShownShas(review, true) }) : next)

const forgetShownDiff = (model: Pick<PullRequestDetailPanelModel, 'changedImages' | 'patchExpansion'>) => ({
  changedImages: forgetChangedImages(model.changedImages),
  patchExpansion: forgetPatchExpansion(model.patchExpansion),
  revealedWhitespace: [],
})

const updateFilesAnswer = (
  answer: RemoteAnswer<PullRequestFilesOutput, PullRequestFilesUnreadable>,
  update: (output: PullRequestFilesOutput) => PullRequestFilesOutput,
): RemoteAnswer<PullRequestFilesOutput, PullRequestFilesUnreadable> => {
  return Match.valueTags(answer, {
    Initial: answer => {
      return answer
    },
    Success: answer => {
      const value = update(answer.value)
      return value === answer.value ? answer : { ...answer, value }
    },
    Failure: answer => {
      const previous = answer.previous === null ? null : update(answer.previous)
      return previous === answer.previous ? answer : { ...answer, previous }
    },
  })
}

const filesAnswerWithMore = (
  answer: RemoteAnswer<PullRequestFilesOutput, PullRequestFilesUnreadable>,
  files: ReadonlyArray<PullRequestFile>,
  truncated: boolean,
  headSha: string | null,
  fetchedAt: DateTime.Utc,
): RemoteAnswer<PullRequestFilesOutput, PullRequestFilesUnreadable> =>
  updateFilesAnswer(answer, output => (output._tag === 'Found' ? { ...output, files: { ...output.files, files, truncated, headSha }, fetchedAt } : output))

const filesRead = PullRequestDetailPanelDef.update('SucceededReadPullRequestFiles', ($, { output }) => {
  const { model } = $
  const shown = shownFilesOf(model)
  const loadAnswer = model.loadingNewCommits && !model.refreshing
  const loadingNewCommits = loadAnswer ? false : model.loadingNewCommits
  if (output._tag === 'HeadMoved') {
    return settleFilesRead($.evolve(newestHeadAfter(model, output.headSha, output.fetchedAt)))
  }
  if (output._tag !== 'Found') {
    const message = readFailureMessage(output)
    const loadFailure = loadAnswer ? message : model.loadFailure
    return settleFilesRead(
      shown === null
        ? $.evolve({ files: answeredWith(output), loadingNewCommits, loadFailure })
        : $.evolve({
            files: answer => failedWith(answer, new PullRequestFilesUnreadable({ message })),
            loadingNewCommits,
            loadFailure,
          }),
    )
  }
  const detailHead = headShaOf(latestValueOf(model.detail))
  const headSha = output.files.headSha ?? detailHead
  const shownHead = shown?.files.headSha ?? null
  const loadFailure = headSha !== null && headSha !== shownHead ? null : model.loadFailure
  const { target } = model
  const readingDetail = (step: PullRequestDetailPanelStep) =>
    target === null || headSha === null || detailHead === null || headSha === detailHead || model.detail.waiting
      ? step
      : step.evolve({ detail: readingAnswer, detailReadSeq: step.model.detailReadSeq + 1 }).run(ReadPullRequestDetail.make({ pullRequest: target }))
  const heard = newestHeadAfter(model, output.files.headSha, output.fetchedAt)
  if (!loadAnswer && shown !== null && shown.files.headSha !== null && shown.files.headSha !== headSha) {
    return settleFilesRead(readingDetail($.evolve({ files: answeredWith(shown), ...heard })))
  }
  const loadedNewFiles = loadAnswer && hasCommit(headSha) && headSha !== shownHead
  const settledHead = loadedNewFiles ? { newestHead: { sha: headSha, readAtMillis: output.fetchedAt.epochMilliseconds }, heldHead: null } : heard
  const withoutRefusal = { ...model.review, tasks: model.review.tasks.filter(task => task.failure?._tag !== 'HeadMoved') }
  const review = !loadAnswer ? model.review : { ...withoutRefusal, shownShas: shownShasAfterLoad(model.review, headSha) }
  const baseBranch = baseBranchOf(model)
  const oldAllKey = target === null || shown === null ? null : allChangesDiffKeyOf(target, shown, model.filesBaseBranch)
  const nextAllKey = allChangesDiffKeyOf(target, { files: { headSha } }, baseBranch)
  let nextLoadedDiffs = target === null ? model.loadedDiffs : forgetAllChangesDiffsExcept(model.loadedDiffs, pullRequestTargetKey(target), nextAllKey)
  const firstReadOf = (files: ReadonlyArray<PullRequestFile>, key: string | null): ReadonlyArray<PullRequestFile> =>
    key === null ? files : filesWithoutLoadedPatches(files, model.loadedDiffs, key)
  const pageRelation: FilePageRelation =
    target !== null && shown !== null
      ? filePageRelationOf(
          {
            pullRequest: pullRequestTargetKey(target),
            baseBranch: model.filesBaseBranch,
            headSha: shown.files.headSha,
            commitSha: null,
            firstRead: firstReadOf(shown.files.files.slice(0, model.filesFirstReadCount), oldAllKey),
          },
          {
            pullRequest: pullRequestTargetKey(target),
            baseBranch,
            headSha,
            commitSha: null,
            firstRead: firstReadOf(output.files.files, nextAllKey),
          },
        )
      : 'changed'
  const keepLaterFiles = shown !== null && (pageRelation === 'same' || pageRelation === 'base-became-known')
  const replacedAllChanges = shown !== null && pageRelation === 'changed' && oldAllKey !== null && nextAllKey !== null && oldAllKey !== nextAllKey
  let filePages = model.filePages
  let incomingFiles = output.files.files
  let incomingTruncated = output.files.truncated
  if (shown !== null) {
    if (pageRelation === 'base-became-known') {
      if (oldAllKey !== null && nextAllKey !== null) {
        filePages = moveFilePageEntry(filePages, oldAllKey, nextAllKey)
      }
    } else if (pageRelation === 'changed') {
      if (oldAllKey !== null) {
        filePages = forgetFilePageEntry(filePages, oldAllKey)
      }
      if (nextAllKey !== null) {
        filePages = forgetFilePageEntry(filePages, nextAllKey)
      }
    }
    if (keepLaterFiles) {
      const extra = shown.files.files.slice(model.filesFirstReadCount)
      if (extra.length > 0) {
        incomingFiles = mergePullRequestFiles(output.files.files, extra)
      }
      incomingTruncated = shown.files.truncated
    }
  }
  const applied = nextAllKey === null ? { files: incomingFiles, state: nextLoadedDiffs } : withLoadedPatches(incomingFiles, nextLoadedDiffs, nextAllKey)
  nextLoadedDiffs = applied.state
  const effectiveFiles = applied.files
  const replacedShownDiff = replacedAllChanges && model.commits.chosen._tag === 'AllChanges'
  const answered = $.evolve({
    files: answeredWith({ ...output, files: { ...output.files, files: effectiveFiles, truncated: incomingTruncated, headSha } }),
    filesBaseBranch: baseBranch,
    filesFirstReadCount: output.files.files.length,
    filePages,
    fileTones: keepOnlyFileTones(model.fileTones, effectiveFiles),
    ...settledHead,
    loadingNewCommits,
    loadFailure,
    review,
    ...(replacedShownDiff ? forgetShownDiff(model) : null),
    loadedDiffs: nextLoadedDiffs,
  })
  const sources = toneSourcesOf(effectiveFiles)
  const finished = settleFilesRead(
    readingDetail(sources.length === 0 || nextAllKey === null ? answered : answered.run(HighlightPullRequestFiles.make({ sources, diffKey: nextAllKey }))),
  )
  const withFolds = seedViewedFolds(finished)
  const withCommits = loadedNewFiles && target !== null ? rereadCommitsList(withFolds, target, { freshForHead: headSha }) : withFolds
  const withMoreViewed = startViewedMoreIfNeeded(withCommits, target)
  const putAnotherHeadOnScreen = hasCommit(headSha) && (shown === null || shown.files.headSha !== headSha)
  if (target === null || !putAnotherHeadOnScreen || !allChangesOnScreen(withMoreViewed.model)) {
    return withMoreViewed
  }
  const after = readMarksAfterFiles(withMoreViewed.model.viewedFiles, headSha)
  const evolved = after.state === withMoreViewed.model.viewedFiles ? withMoreViewed : withMoreViewed.evolve({ viewedFiles: after.state })
  return after.read ? startPendingViewedRead(evolved, target) : evolved
})

const clickedLoadMoreFiles = PullRequestDetailPanelDef.update('ClickedLoadMoreFiles', ($, { commitSha }) => {
  const { model } = $
  const { target } = model
  if (target === null) {
    return $.evolve({})
  }
  const baseBranch = baseBranchOf(model)
  if (commitSha === null) {
    if (model.commits.chosen._tag !== 'AllChanges') {
      return $.evolve({})
    }
    const shown = shownFilesOf(model)
    if (shown === null || shown.files.headSha === null || !shown.files.truncated) {
      return $.evolve({})
    }
    if (model.files.waiting || model.filesBaseBranch !== baseBranch) {
      return $.evolve({})
    }
    const diffKey = allChangesDiffKeyOf(target, shown, baseBranch)
    if (diffKey === null) {
      return $.evolve({})
    }
    const entry = filePageEntryOf(model.filePages, diffKey)
    if (filePageLimitReached(shown.files.files.length, entry)) {
      return $.evolve({})
    }
    const started = startLoadMoreFilePage(model.filePages, diffKey)
    if (started.page === null) {
      return $.evolve({})
    }
    return $.evolve({ filePages: started.state }).run(
      ReadMorePullRequestFiles.make({ pullRequest: target, page: started.page, expectedHeadSha: shown.files.headSha }),
    )
  }
  const chosen = model.commits.chosen
  if (chosen._tag !== 'Found' || chosen.files.sha !== commitSha || !chosen.files.truncated) {
    return $.evolve({})
  }
  const diffKey = chosenCommitDiffKeyOf(target, model.commits, baseBranch)
  if (diffKey === null) {
    return $.evolve({})
  }
  const entry = filePageEntryOf(model.filePages, diffKey)
  if (filePageLimitReached(chosen.files.files.length, entry)) {
    return $.evolve({})
  }
  const started = startLoadMoreFilePage(model.filePages, diffKey)
  if (started.page === null) {
    return $.evolve({})
  }
  return $.evolve({ filePages: started.state }).run(ReadMorePullRequestCommitFiles.make({ pullRequest: target, sha: chosen.files.sha, page: started.page }))
})

const moreFilesRead = PullRequestDetailPanelDef.update('SucceededReadMorePullRequestFiles', ($, message) => {
  const { model } = $
  const { pullRequest, page, expectedHeadSha, output } = message
  const { target } = model
  if (target === null || !samePullRequestTarget(target, pullRequest)) {
    return $.evolve({})
  }
  const shown = shownFilesOf(model)
  const baseBranch = baseBranchOf(model)
  const diffKey = allChangesDiffKeyOf(target, shown, baseBranch)
  if (shown === null || diffKey === null) {
    return $.evolve({})
  }
  const entry = filePageEntryOf(model.filePages, diffKey)
  if (!entry.loading || entry.nextPage !== page) {
    return $.evolve({})
  }
  if (output._tag === 'HeadMoved') {
    return $.evolve({
      filePages: headMovedFilePage(model.filePages, diffKey, page),
      ...newestHeadAfter(model, output.headSha, output.fetchedAt),
    })
  }
  if (output._tag !== 'Found') {
    return $.evolve({ filePages: failMoreFilePage(model.filePages, diffKey, page, readFailureMessage(output)) })
  }
  if (output.files.headSha !== expectedHeadSha) {
    return $.evolve({
      filePages: headMovedFilePage(model.filePages, diffKey, page),
      ...newestHeadAfter(model, output.files.headSha ?? expectedHeadSha, output.fetchedAt),
    })
  }
  const existingPaths = new Set(shown.files.files.map(file => file.path))
  const merged = mergePullRequestFiles(shown.files.files, output.files.files)
  const applied = withLoadedPatches(merged, model.loadedDiffs, diffKey)
  const colourFiles = merged.flatMap((before, index) => {
    const after = applied.files[index] ?? before
    const added = !existingPaths.has(before.path)
    const filled = before.patch === null && after.patch !== null
    return added || filled ? [after] : []
  })
  let step: PullRequestDetailPanelStep = $.evolve({
    files: filesAnswerWithMore(model.files, applied.files, output.files.truncated, expectedHeadSha, output.fetchedAt),
    filePages: receiveMoreFilePage(model.filePages, diffKey, page),
    loadedDiffs: applied.state,
  })
  const sources = toneSourcesOf(colourFiles)
  if (sources.length > 0) {
    step = step.run(HighlightMorePullRequestFiles.make({ sources, commitSha: null, diffKey }))
  }
  return startViewedMoreIfNeeded(step, target)
})

const moreFilesFailed = PullRequestDetailPanelDef.update('FailedReadMorePullRequestFiles', ($, message) => {
  const { model } = $
  const { target } = model
  if (target === null || !samePullRequestTarget(target, message.pullRequest)) {
    return $.evolve({})
  }
  const shown = shownFilesOf(model)
  const diffKey = allChangesDiffKeyOf(target, shown, baseBranchOf(model))
  if (diffKey === null) {
    return $.evolve({})
  }
  const next = failMoreFilePage(model.filePages, diffKey, message.page, message.message)
  return next === model.filePages ? $.evolve({}) : $.evolve({ filePages: next })
})

const moreFilesHighlighted = PullRequestDetailPanelDef.update('CompletedMorePullRequestFiles', ($, { tones, commitSha, diffKey }) => {
  const { model } = $
  const baseBranch = baseBranchOf(model)
  if (commitSha === null) {
    const currentKey = allChangesDiffKeyOf(model.target, shownFilesOf(model), baseBranch)
    if (diffKey !== undefined && (currentKey === null || currentKey !== diffKey)) {
      return $.evolve({})
    }
    const files = shownFilesOf(model)?.files.files
    return $.evolve({
      fileTones: mergeFileTones(
        files === undefined ? model.fileTones : keepOnlyFileTones(model.fileTones, files),
        files === undefined ? tones : keepOnlyFileTones(tones, files),
      ),
    })
  }
  const chosen = model.commits.chosen
  if (chosen._tag !== 'Found' || chosen.files.sha !== commitSha) {
    return $.evolve({})
  }
  const currentKey = chosenCommitDiffKeyOf(model.target, model.commits, baseBranch)
  if (diffKey !== undefined && (currentKey === null || currentKey !== diffKey)) {
    return $.evolve({})
  }
  return $.evolve({
    commits: {
      ...model.commits,
      chosen: { ...chosen, tones: mergeFileTones(keepOnlyFileTones(chosen.tones, chosen.files.files), keepOnlyFileTones(tones, chosen.files.files)) },
    },
  })
})

const toggledAllFiles = PullRequestDetailPanelDef.update('ToggledAllFiles', ($, { open, paths }) => {
  const answer = latestValueOf($.model.files)
  if (answer?._tag !== 'Found') {
    return $.model
  }
  const chosen = paths ?? answer.files.files.map(file => file.path)
  if (chosen.length === 0) {
    return $.model
  }
  const folds = { ...$.model.fileFolds }
  for (const path of chosen) {
    folds[path] = open
  }
  return $.evolve({ fileFolds: folds })
})

const openedDiffOptions = PullRequestDetailPanelDef.update('OpenedDiffOptions', $ => ($.model.diffOptionsOpen ? $.model : $.evolve({ diffOptionsOpen: true })))

const closedDiffOptions = PullRequestDetailPanelDef.update('ClosedDiffOptions', $ => ($.model.diffOptionsOpen ? $.evolve({ diffOptionsOpen: false }) : $.model))

const sameDiffSettings = (left: DiffSettings, right: DiffSettings): boolean =>
  left.wrapLines === right.wrapLines &&
  left.hideTestFiles === right.hideTestFiles &&
  left.hideWhitespaceChanges === right.hideWhitespaceChanges &&
  left.showFileTree === right.showFileTree &&
  left.sideBySide === right.sideBySide

const applyChangedDiffSettings = ($: PullRequestDetailPanelUpdate, settings: DiffSettings) => {
  const previous = $.model.diffSettings
  if (sameDiffSettings(previous, settings)) {
    return $.evolve({})
  }
  return $.evolve({
    diffSettings: settings,
    ...(previous.hideTestFiles === settings.hideTestFiles ? null : { revealedFiles: [] }),
    ...(previous.hideWhitespaceChanges === settings.hideWhitespaceChanges ? null : { revealedWhitespace: [] }),
  }).run(KeepDiffSettings.make({ settings }))
}

const changedDiffSettings = PullRequestDetailPanelDef.update('ChangedDiffSettings', ($, { settings }) => applyChangedDiffSettings($, settings))

const receivedDiffSettings = PullRequestDetailPanelDef.update('ReceivedDiffSettings', ($, { settings }) => {
  const previous = $.model.diffSettings
  if (sameDiffSettings(previous, settings)) {
    return $.evolve({})
  }
  return $.evolve({
    diffSettings: settings,
    ...(previous.hideTestFiles === settings.hideTestFiles ? null : { revealedFiles: [] }),
    ...(previous.hideWhitespaceChanges === settings.hideWhitespaceChanges ? null : { revealedWhitespace: [] }),
  })
})

const fileTreeFilesOfModel = (
  model: Pick<PullRequestDetailPanelModel, 'activity' | 'commits' | 'files' | 'diffSettings' | 'revealedFiles' | 'chosenLines' | 'review'>,
): ReadonlyArray<PullRequestFile> | null => {
  const allChanges = model.commits.chosen._tag === 'AllChanges'
  const files = allChanges ? (shownFilesOf(model)?.files.files ?? null) : model.commits.chosen._tag === 'Found' ? model.commits.chosen.files.files : null
  if (files === null) {
    return null
  }
  const activity = displayPullRequestActivity(model.activity)
  return visibleDiffFilesOf({
    files,
    settings: model.diffSettings,
    allChanges,
    revealedFiles: model.revealedFiles,
    context: { review: model.review, chosenLines: model.chosenLines, shownDiff: shownDiffInModel(model) },
    threads: allChanges && activity._tag === 'Found' ? activity.activity.threads : [],
  })
}

const fileTreeOnScreenIn = (model: Pick<PullRequestDetailPanelModel, 'view' | 'fileTree' | 'diffSettings'>): boolean =>
  model.view === 'files' && fileTreeShownIn(model.fileTree, model.diffSettings)

const fileTreeCurrentRowKeyOf = (model: PullRequestDetailPanelModel): string | null => {
  const files = fileTreeFilesOfModel(model)
  if (files === null) {
    return null
  }
  const rows = fileTreeRowsFor(files, model.fileTree.folds)
  const activeKey = model.fileTree.activeKey
  return activeKey !== null && rows.some(row => row.key === activeKey) ? activeKey : (rows[0]?.key ?? null)
}

const afterFileTreeFilesChanged = (
  previous: PullRequestDetailPanelModel,
  result: PullRequestDetailPanelModel | PullRequestDetailPanelStep,
): PullRequestDetailPanelModel | PullRequestDetailPanelStep => {
  if (!('evolve' in result)) {
    return result
  }
  const { model } = result
  if (model.view !== 'files' || !fileTreeShownIn(model.fileTree, model.diffSettings)) {
    return result
  }
  const files = fileTreeFilesOfModel(model)
  if (files === null) {
    return result
  }
  const wasShown = fileTreeOnScreenIn(previous)
  const previousFiles = wasShown ? fileTreeFilesOfModel(previous) : null
  if (wasShown && previousFiles !== null && sameFileTreeFiles(previousFiles, files) && previous.fileTree === model.fileTree) {
    return result
  }
  const normalized = normalizedFileTree(
    model.fileTree,
    files,
    wasShown && previousFiles !== null ? { files: previousFiles, folds: previous.fileTree.folds } : undefined,
  )
  if (normalized.state === model.fileTree) {
    return result
  }
  const updated = result.evolve({ fileTree: normalized.state })
  return normalized.focusKey === null || !fileTreeShownIn(normalized.state, model.diffSettings)
    ? updated
    : updated.run(HtmlCommand.focus(FileTreeRowRef.at(normalized.focusKey), () => PullRequestDetailPanelMessage.CompletedFocusFileTree()))
}

const toggledFileTree = ($: PullRequestDetailPanelUpdate): PullRequestDetailPanelStep => {
  const { fileTree, diffSettings } = $.model
  if (!fileTree.compact) {
    const settings = { ...diffSettings, showFileTree: !diffSettings.showFileTree }
    const step = $.evolve({
      diffSettings: settings,
      fileTree: { ...fileTree, drawerOpen: false, focused: false },
    }).run(KeepDiffSettings.make({ settings }))
    const updated = afterFileTreeFilesChanged($.model, step)
    return 'run' in updated ? updated : step
  }
  const opening = !fileTree.drawerOpen
  const step = $.evolve({
    fileTree: {
      ...fileTree,
      drawerOpen: opening,
      focused: false,
    },
  })
  if (!opening) {
    return step
  }
  const updated = afterFileTreeFilesChanged($.model, step)
  const opened = 'run' in updated ? updated : step
  const key = fileTreeCurrentRowKeyOf(opened.model)
  return key === null
    ? opened
    : opened.run(
        HtmlCommand.scrollIntoView(FileTreeRowRef.at(key), () => PullRequestDetailPanelMessage.CompletedFocusFileTree(), {
          block: 'nearest',
          behavior: 'instant',
        }),
      )
}

const toggledFileTreeFolderHandler = (
  $: PullRequestDetailPanelUpdate,
  message: { readonly path: string; readonly open: boolean; readonly activeKey: string },
) => afterFileTreeFilesChanged($.model, $.evolve({ fileTree: toggledFileTreeFolder($.model.fileTree, message.path, message.open, message.activeKey) }))

const foldedAllFileTreeFoldersHandler = (
  $: PullRequestDetailPanelUpdate,
  message: { readonly open: boolean; readonly folders: ReadonlyArray<string>; readonly activeKey: string | null },
) =>
  afterFileTreeFilesChanged(
    $.model,
    $.evolve({
      fileTree: {
        ...foldedAllFileTreeFolders($.model.fileTree, message.open, message.folders, message.activeKey),
        focused: false,
      },
    }),
  )

const movedFileTreeFocus = ($: PullRequestDetailPanelUpdate, key: string): PullRequestDetailPanelStep => {
  const files = fileTreeFilesOfModel($.model)
  if (files === null || !fileTreeRowsFor(files, $.model.fileTree.folds).some(row => row.key === key)) {
    return $.evolve({})
  }
  return $.evolve({ fileTree: { ...$.model.fileTree, activeKey: key, focused: true } }).run(
    HtmlCommand.focus(FileTreeRowRef.at(key), () => PullRequestDetailPanelMessage.CompletedFocusFileTree()),
  )
}

const focusedFileTreeRow = ($: PullRequestDetailPanelUpdate, { key }: { readonly key: string }) => {
  const state = $.model.fileTree
  return state.activeKey === key && state.focused ? $.evolve({}) : $.evolve({ fileTree: { ...state, activeKey: key, focused: true } })
}

const blurredFileTreeRow = ($: PullRequestDetailPanelUpdate) =>
  $.model.fileTree.focused ? $.evolve({ fileTree: { ...$.model.fileTree, focused: false } }) : $.evolve({})

const choseFileInTree = ($: PullRequestDetailPanelUpdate, message: { readonly path: string; readonly key: string }): PullRequestDetailPanelStep => {
  const { model } = $
  const files = fileTreeFilesOfModel(model)
  if (files === null || !files.some(file => file.path === message.path)) {
    return $.evolve({})
  }
  let step: PullRequestDetailPanelStep = $.evolve({
    fileTree: {
      ...model.fileTree,
      activeKey: message.key,
      chosenPath: message.path,
      drawerOpen: false,
      focused: false,
    },
    ...(model.commits.chosen._tag === 'AllChanges' ? { fileFolds: { ...model.fileFolds, [message.path]: true } } : null),
  })
  if (model.commits.chosen._tag !== 'AllChanges') {
    step = applyCommitsMessage(step, CommitsMessage.ToggledCommitFile({ path: message.path, open: true }), model.target)
  }
  return step
    .run(
      HtmlCommand.scrollIntoView(FileHeadRef.at(message.path), () => PullRequestDetailPanelMessage.CompletedFocusFileTree(), {
        block: 'start',
      }),
    )
    .run(
      HtmlCommand.focus(FileHeadRef.at(message.path), () => PullRequestDetailPanelMessage.CompletedFocusFileHead(), {
        preventScroll: true,
      }),
    )
}

const closedFileTreeDrawer = ($: PullRequestDetailPanelUpdate, restoreFocus: boolean) => {
  const state = $.model.fileTree
  const step = state.drawerOpen || state.focused ? $.evolve({ fileTree: { ...state, drawerOpen: false, focused: false } }) : $.evolve({})
  return restoreFocus ? step.run(HtmlCommand.focus(FileTreeToggleRef, () => PullRequestDetailPanelMessage.CompletedFocusFileTree())) : step
}

const measuredFileTreeLayout = ($: PullRequestDetailPanelUpdate, compact: boolean, diffNarrow?: boolean): PullRequestDetailPanelStep => {
  const state = $.model.fileTree
  const nextNarrow = diffNarrow ?? $.model.diffAreaNarrow
  const narrowChanged = nextNarrow !== $.model.diffAreaNarrow
  const treeChanged = !(state.compact === compact && (compact || !state.drawerOpen))
  if (!treeChanged && !narrowChanged) {
    return $.evolve({})
  }
  const closingSheet = treeChanged && state.compact && state.drawerOpen && !compact
  const step = $.evolve({
    ...(narrowChanged ? { diffAreaNarrow: nextNarrow } : null),
    ...(treeChanged
      ? {
          fileTree: {
            ...state,
            compact,
            ...(compact ? null : { drawerOpen: false, focused: false }),
          },
        }
      : null),
  })
  const updated = treeChanged ? afterFileTreeFilesChanged($.model, step) : step
  const next = 'run' in updated ? updated : step
  return closingSheet ? next.run(HtmlCommand.focus(FileTreeToggleRef, () => PullRequestDetailPanelMessage.CompletedFocusFileTree())) : next
}

const showedFileTreeTestFiles = ($: PullRequestDetailPanelUpdate) =>
  afterFileTreeFilesChanged($.model, withHeldWhitespaceShown(applyChangedDiffSettings($, { ...$.model.diffSettings, hideTestFiles: false })))

const firstLineRefOfHunks = (hunks: ReadonlyArray<PatchHunk>, hunkIndex: number | null): DiffLineRef | null => {
  const chosen = hunkIndex === null ? hunks : hunks.slice(hunkIndex, hunkIndex + 1)
  for (const hunk of chosen) {
    for (const line of hunk.lines) {
      const ref = diffLineRefOf(line)
      if (ref !== null) {
        return ref
      }
    }
  }
  return null
}

const focusFileHead = (step: PullRequestDetailPanelStep, path: string): PullRequestDetailPanelStep =>
  step.run(HtmlCommand.focus(FileHeadRef.at(path), () => PullRequestDetailPanelMessage.CompletedFocusFileHead()))

const focusDiffLine = (step: PullRequestDetailPanelStep, path: string, ref: DiffLineRef): PullRequestDetailPanelStep => {
  const { model } = step
  const showReview = model.commits.chosen._tag === 'AllChanges'
  const activity = displayPullRequestActivity(model.activity)
  const commentable = showReview && activity._tag === 'Found' && activity.activity.permissions.verdicts.length > 0
  const detail = foundDetailOf(latestValueOf(model.detail))
  const handoffView = detail?.state === 'open' ? handoffViewOf(model.handoff, handoffTargetsOf(model.linkedThreads), model.threadStart.starting) : null
  const chooseLines = !commentable && handoffView !== null && shownCommitOf(shownDiffInModel(model)) !== null && (!showReview || activity._tag !== 'Loading')
  const key = diffLineKey(path, ref)
  if (commentable) {
    return step.run(HtmlCommand.focus(LineCommentButtonRef.at(key), ({ found }) => PullRequestDetailPanelMessage.CompletedFocusDiffLine({ path, found })))
  }
  if (chooseLines) {
    return step.run(HtmlCommand.focus(ChosenLineButtonRef.at(key), ({ found }) => PullRequestDetailPanelMessage.CompletedFocusDiffLine({ path, found })))
  }
  return focusFileHead(step, path)
}

const showedWhitespace = PullRequestDetailPanelDef.update('ShowedWhitespace', ($, { path, hunkIndex }) => {
  const key = hunkIndex === null ? whitespaceShownFileKey(path) : whitespaceShownHunkKey(path, hunkIndex)
  const shown = $.model.revealedWhitespace.includes(key)
  const step = shown ? $.evolve({}) : $.evolve({ revealedWhitespace: [...$.model.revealedWhitespace, key] })
  const file = chosenLinesFilesOf(step.model).find(each => each.path === path)
  if (file === undefined || file.patch === null) {
    return focusFileHead(step, path)
  }
  const ref = firstLineRefOfHunks(parsedHunksOf(file, file.patch), hunkIndex)
  return ref === null ? focusFileHead(step, path) : focusDiffLine(step, path, ref)
})

const completedFocusDiffLine = PullRequestDetailPanelDef.update('CompletedFocusDiffLine', ($, { path, found }) =>
  found ? $.model : focusFileHead($.evolve({}), path),
)

const completedFocusFileHead = PullRequestDetailPanelDef.update('CompletedFocusFileHead', $ => $.model)

const withHeldWhitespaceShown = (
  result: PullRequestDetailPanelModel | PullRequestDetailPanelStep,
): PullRequestDetailPanelModel | PullRequestDetailPanelStep => {
  if (!('model' in result)) {
    return result
  }
  const { model } = result
  if (!model.diffSettings.hideWhitespaceChanges) {
    return result
  }
  const allChanges = model.commits.chosen._tag === 'AllChanges'
  const activity = displayPullRequestActivity(model.activity)
  const threads = allChanges && activity._tag === 'Found' ? activity.activity.threads : []
  const selection = visibleChosenLinesOf(model.chosenLines, shownDiffInModel(model))
  const keys = heldWhitespaceKeysOf({
    files: chosenLinesFilesOf(model),
    boxes: allChanges
      ? [
          ...model.review.drafts.texts.flatMap(({ field }) => (field._tag === 'Line' ? [field.anchor] : [])),
          ...model.review.drafts.closedTexts.flatMap(({ field }) => (field._tag === 'Line' ? [field.anchor] : [])),
        ]
      : [],
    comments: allChanges ? model.review.drafts.comments.map(({ anchor }) => anchor) : [],
    threads,
    choosing: allChanges ? model.review.choosing : null,
    chosen: selection?.anchor ?? null,
  })
  const missing = keys.filter(key => !model.revealedWhitespace.includes(key))
  return missing.length === 0 ? result : result.evolve({ revealedWhitespace: [...model.revealedWhitespace, ...missing] })
}

const actionFactsOf = (model: PullRequestDetailPanelModel) => {
  const display = displayPullRequestDetail({ restored: true, openedPullRequest: model.target, result: model.detail })
  if (display._tag !== 'Found') {
    return null
  }
  const checks = displayPullRequestChecks(model.checks)
  const { found } = display
  const checksRollup = newestChecksRollupOf(found.detail, checks)
  return {
    found,
    checks,
    checksRollup,
    facts: detailActionFactsOf(found, checksRollup, linkedThreadsOf(model.linkedThreads), model.autoMerge),
  }
}

const menuEntriesOf = (model: PullRequestDetailPanelModel): ReturnType<typeof pullRequestActionsMenuEntries> => {
  const read = actionFactsOf(model)
  if (read === null) {
    return []
  }
  const { detail, capabilities, forgeName } = read.found
  return pullRequestActionsMenuEntries(detail, {
    capabilities,
    actionState: model.action,
    selectedMergeMethod: read.facts.autoMerge.selectedMethod ?? detail.merge.defaultMergeMethod ?? detail.merge.allowedMergeMethods[0] ?? 'merge',
    checksRollup: read.checksRollup,
    baseControl: read.facts.baseControl,
    forgeName,
  })
}

const sendAction = ($: PullRequestDetailPanelUpdate, action: PullRequestAction) => {
  const { target } = $.model
  return target === null ||
    actionFactsOf($.model) === null ||
    runningActionFor($.model.runningActions, target) !== null ||
    closeReopenIsRunning($.model.review.closeReopen)
    ? $.model
    : $.evolve({
        action: startedPullRequestAction(action),
        runningActions: rememberRunningAction($.model.runningActions, target, action),
      }).run(RunPullRequestAction.make({ pullRequest: target, action }))
}

const pressedEnableAutoMerge = ($: PullRequestDetailPanelUpdate) => {
  const read = actionFactsOf($.model)
  const { target } = $.model
  if (read === null || target === null || runningActionFor($.model.runningActions, target) !== null || closeReopenIsRunning($.model.review.closeReopen)) {
    return $.model
  }
  if (read.facts.control !== 'enable-auto-merge') {
    return $.model
  }
  const { detail } = read.found
  const method = read.facts.autoMerge.enableMethod
  if (method === null || detail.headSha === '') {
    return $.model
  }
  const scopeKey = pullRequestTargetKey(target)
  if (!isInlineConfirmArmed($.model.actionsMenu.confirm, scopeKey, 'enable-auto-merge')) {
    return $.evolve({
      actionsMenu: { ...$.model.actionsMenu, open: false, confirm: armInlineConfirm(scopeKey, 'enable-auto-merge') },
      autoMerge: { ...$.model.autoMerge, armedHeadSha: detail.headSha, confirmMethod: method },
    })
  }
  if (!pressInlineConfirm($.model.actionsMenu.confirm, scopeKey, 'enable-auto-merge').confirms) {
    return $.model
  }
  const { armedHeadSha, confirmMethod } = $.model.autoMerge
  if (armedHeadSha === null || confirmMethod === null || armedHeadSha !== detail.headSha || confirmMethod !== method) {
    return $.evolve({
      actionsMenu: { ...$.model.actionsMenu, confirm: null },
      autoMerge: clearAutoMergeArmedHead($.model.autoMerge),
    })
  }
  const action = PullRequestAction.cases['enable-auto-merge'].make({ method: confirmMethod, expectedHeadSha: armedHeadSha })
  return $.evolve({
    actionsMenu: { ...$.model.actionsMenu, confirm: null },
    autoMerge: clearAutoMergeArmedHead($.model.autoMerge),
    action: startedPullRequestAction(action),
    runningActions: rememberRunningAction($.model.runningActions, target, action),
  }).run(RunPullRequestAction.make({ pullRequest: target, action }))
}

const clickedReadyForReview = PullRequestDetailPanelDef.update('ClickedReadyForReview', $ => {
  const read = actionFactsOf($.model)
  return read !== null && read.facts.control === 'ready' ? sendAction($, PullRequestAction.cases.ready.make({})) : $.model
})

const clickedMerge = PullRequestDetailPanelDef.update('ClickedMerge', $ => {
  const read = actionFactsOf($.model)
  const { target } = $.model
  if (
    read === null ||
    target === null ||
    runningActionFor($.model.runningActions, target) !== null ||
    closeReopenIsRunning($.model.review.closeReopen) ||
    read.facts.control !== 'merge'
  ) {
    return $.model
  }
  const { detail } = read.found
  const dialog = openedMergeDialog({
    pullRequest: target,
    number: detail.number,
    title: detail.title,
    baseBranch: detail.baseBranch,
    headBranch: headBranchLabelOf(detail),
    headSha: detail.headSha,
    methods: read.facts.permitted.mergeMethods,
    defaultMethod: read.facts.autoMerge.selectedMethod,
  })
  return dialog === null ? $.model : $.evolve({ mergeDialog: dialog, action: idlePullRequestActionState, review: cancelQuickApprovalArmed($.model.review) })
})

const selectedMergeMethod = PullRequestDetailPanelDef.update('SelectedMergeMethod', ($, { method }) => {
  const dialog = $.model.mergeDialog
  return dialog === null || dialog.submitting || !dialog.methods.includes(method) ? $.model : $.evolve({ mergeDialog: { ...dialog, method } })
})

const submittedMergeForm = PullRequestDetailPanelDef.update('SubmittedMergeForm', $ => {
  const dialog = $.model.mergeDialog
  const { target } = $.model
  if (
    dialog === null ||
    target === null ||
    dialog.submitting ||
    runningActionFor($.model.runningActions, target) !== null ||
    closeReopenIsRunning($.model.review.closeReopen)
  ) {
    return $.model
  }
  const action = mergeActionOfDialog(dialog)
  return $.evolve({
    mergeDialog: { ...dialog, submitting: true },
    action: startedPullRequestAction(action),
    runningActions: rememberRunningAction($.model.runningActions, target, action),
  }).run(RunPullRequestAction.make({ pullRequest: target, action }))
})

const readAfter = (step: PullRequestDetailPanelStep, target: PullRequestTarget | null) => (target === null ? step : readPullRequestAgain(step, target))

const readAfterRefresh = (step: PullRequestDetailPanelStep, target: PullRequestTarget | null): PullRequestDetailPanelStep => {
  const read = readAfter(step, target)
  if (target === null) {
    return read
  }
  return rereadFailedCommitFiles(rereadCommitsList(read, target), target)
}

const tracksAction = (state: PullRequestActionState, sent: PullRequestAction): boolean =>
  state.running !== null && state.lastAction !== null && samePullRequestAction(state.lastAction, sent)

const succeededRunAction = PullRequestDetailPanelDef.update('SucceededRunPullRequestAction', ($, { pullRequest, action: sentAction, output }) => {
  const { action, newestHead: known, target } = $.model
  const moved = output._tag === 'HeadMoved' && hasCommit(output.headSha)
  if (sentAction._tag === 'close' || sentAction._tag === 'reopen') {
    const heard = $.evolve({
      newestHead: output._tag === 'HeadMoved' ? movedHeadOf(known, output.headSha) : known,
      heldHead: moved ? null : $.model.heldHead,
    })
    const pending = $.model.review.closeReopen
    const answers = pending?._tag === 'Acting' && pending.action === sentAction._tag && samePullRequestTarget(pending.pullRequest, pullRequest)
    if (!answers) {
      return readAfter(heard, target)
    }
    const settled = reviewAfter(
      $.model.review,
      ReviewMessage.SettledCloseReopen({ action: sentAction._tag, failure: failureMessageOfPullRequestActionOutput(output) }),
      reviewFactsOf($.model),
    )
    return readAfter(heard.evolve({ action: idlePullRequestActionState, mergeDialog: null, review: settled.review }), target)
  }
  const remaining = forgetRunningAction($.model.runningActions, pullRequest, sentAction)
  if (target === null || !samePullRequestTarget(pullRequest, target)) {
    return remaining === $.model.runningActions ? $.evolve({}) : $.evolve({ runningActions: remaining })
  }
  const heard = $.evolve({
    newestHead: output._tag === 'HeadMoved' ? movedHeadOf(known, output.headSha) : known,
    heldHead: moved ? null : $.model.heldHead,
    runningActions: remaining,
  })
  if (!tracksAction(action, sentAction)) {
    return readAfter(heard, target)
  }
  const acceptedAtReadSeq = heard.model.detailReadSeq
  const settled = readAfter(heard.evolve({ action: settledPullRequestAction(action, sentAction, output), mergeDialog: null }), target)
  const autoMergeSettled = output._tag === 'Done' && (sentAction._tag === 'enable-auto-merge' || sentAction._tag === 'disable-auto-merge')
  return settled.evolve({ autoMergeOutcomeReadSeq: autoMergeSettled ? acceptedAtReadSeq : null })
})

const clickedRetryAction = PullRequestDetailPanelDef.update('ClickedRetryPullRequestAction', $ => {
  const sent = $.model.action.lastAction
  return sent === null ? $.model : sendAction($, sent)
})

const clickedReviewNewCommits = PullRequestDetailPanelDef.update('ClickedReviewNewCommits', $ => {
  const { target } = $.model
  return target === null
    ? $.model
    : readPullRequestAgain(
        $.evolve({
          action: idlePullRequestActionState,
          loadingNewCommits: shownFilesOf($.model) !== null,
          loadFailure: null,
          detailReadAsked: true,
        }),
        target,
      )
})

const handedOff = ($: PullRequestDetailPanelUpdate, kind: 'fix' | 'resolve') => {
  const read = actionFactsOf($.model)
  const handoff = read?.facts.handoff ?? null
  if (read === null || handoff === null || read.facts.control !== kind) {
    return $.model
  }
  const { detail } = read.found
  const pullRequest = { number: detail.number, title: detail.title, url: detail.url, headBranch: detail.headBranch, baseBranch: detail.baseBranch }
  const prompt =
    kind === 'fix'
      ? fixChecksPrompt(pullRequest, read.checks._tag === 'Found' ? failingChecksOf(read.checks.checks.checks) : [])
      : resolveConflictsPrompt(pullRequest)
  return $.evolve({ action: { ...idlePullRequestActionState, outcome: { _tag: 'HandedOff', threadTitle: handoff.title } } }).emit(
    ...threadHandoffEvents({ threadId: handoff.threadId, threadTitle: handoff.title, prompt }),
  )
}

const newCommitsOf = (model: PullRequestDetailPanelModel): ReviewFacts['newCommits'] => {
  const shownHead = shownFilesOf(model)?.files.headSha ?? null
  if (shownHead === null) {
    return 'none'
  }
  if (model.loadingNewCommits) {
    return 'loading'
  }
  return model.newestHead !== null && model.newestHead.sha !== shownHead ? 'waiting' : 'none'
}

const reviewFactsOf = (model: PullRequestDetailPanelModel): ReviewFacts => {
  const activity = displayPullRequestActivity(model.activity)
  const shown = shownFilesOf(model)
  const newCommits = newCommitsOf(model)
  const unread = model.files._tag === 'Initial' || model.files.waiting
  const diffOnScreen = allChangesOnScreen(model)
  const latestDetail = latestValueOf(model.detail)
  const detailHeadSha = headShaOf(latestDetail)
  const newestHeadSha = model.newestHead?.sha ?? null
  const shownHeadSha = diffOnScreen && shown !== null ? shown.files.headSha : detailHeadSha
  const allKey = allChangesDiffKeyOf(model.target, shown, baseBranchOf(model))
  const allEntry = filePageEntryOf(model.filePages, allKey ?? '')
  return {
    headSha: shown?.files.headSha ?? null,
    shownHeadSha,
    newestHeadSha,
    detailHeadSha,
    detailReading: model.detailReadAsked,
    pullRequestOpen: foundDetailOf(latestDetail)?.state === 'open',
    dialogOpen:
      model.review.dialog !== null ||
      model.mergeDialog !== null ||
      model.deleteBranchDialog !== null ||
      model.handoff.chooser !== null ||
      model.commits.dialogOpen,
    loadingNewCommits: model.loadingNewCommits,
    viewerApproved: activity._tag === 'Found' && viewerApprovalOf(activity.activity, newestHeadSha) !== null,
    diffOnScreen,
    verdicts: activity._tag === 'Found' ? activity.activity.permissions.verdicts : [],
    diff:
      newCommits === 'loading' || (shown === null && unread)
        ? { _tag: 'Reading' }
        : shown === null
          ? { _tag: 'Unreadable' }
          : { _tag: 'Read', files: shown.files.files },
    filesTruncated: shown?.files.truncated ?? false,
    filesAtLimit: shown !== null && filePageLimitReached(shown.files.files.length, allEntry),
    newCommits,
  }
}

interface HandoffPrompt {
  readonly prompt: string
  readonly unread: boolean
  readonly cut: boolean
  readonly remarks?: number
}

const remarksOf = (resolved: HandoffPrompt): { readonly remarks?: number } => (resolved.remarks === undefined ? {} : { remarks: resolved.remarks })

const handoffPromptOf = (model: PullRequestDetailPanelModel, subject: HandoffSubject): HandoffPrompt | null => {
  return Match.valueTags(subject, {
    Finding: subject => {
      const read = actionFactsOf(model)
      const activity = displayPullRequestActivity(model.activity)
      const finding = activity._tag === 'Found' ? findingOf(activity.activity, model.review, subject.subjectId) : null
      if (read === null || read.found.detail.state !== 'open' || finding === null) {
        return null
      }
      const message = fixFindingMessage(read.found.detail, finding)
      return { prompt: message.text, unread: finding.unread, cut: message.cut }
    },
    Discussion: subject => {
      const read = actionFactsOf(model)
      const activity = displayPullRequestActivity(model.activity)
      const finding = activity._tag === 'Found' ? findingOf(activity.activity, model.review, subject.subjectId) : null
      if (read === null || read.found.detail.state !== 'open' || finding === null) {
        return null
      }
      const message = discussionContext(read.found.detail, finding)
      return { prompt: message.text, unread: finding.unread, cut: message.cut }
    },
    OpenRemarks: () => {
      const read = actionFactsOf(model)
      const activity = displayPullRequestActivity(model.activity)
      if (read === null || read.found.detail.state !== 'open' || activity._tag !== 'Found') {
        return null
      }
      const open = openFindingsOf(activity.activity, model.review)
      if (open.findings.length === 0) {
        return null
      }
      const message = fixAllFindingsPrompt(read.found.detail, open.findings, { missing: open.missing })
      return {
        prompt: message.text,
        unread: open.missing || open.findings.some(finding => finding.unread),
        cut: message.cut,
        remarks: open.findings.length,
      }
    },
    Lines: subject => {
      const read = actionFactsOf(model)
      if (read === null || read.found.detail.state !== 'open') {
        return null
      }
      const message = chosenLinesContext(read.found.detail, subject)
      return { prompt: message.text, unread: false, cut: message.cut }
    },
  })
}

const NO_THREAD_LINKED_PROBLEM = 'No thread is linked to this pull request any more. Press again to start one.'
const OTHER_DIALOG_OPEN_PROBLEM = 'Nothing was added, because another dialog was open. Press the button again.'
const NO_OPEN_REMARK_LEFT_PROBLEM = 'No open remark is left on this pull request.'
const NO_OPEN_REMARK_LEFT_AMONG_READ_PROBLEM =
  'No open remark is left among those read from the forge. Some were not read: look for them on the pull request’s page.'

const noOpenRemarkProblemOf = (model: PullRequestDetailPanelModel, subject: HandoffSubject): HandoffProblem | null => {
  if (subject._tag !== 'OpenRemarks') {
    return null
  }
  const activity = displayPullRequestActivity(model.activity)
  const open = activity._tag === 'Found' ? openFindingsOf(activity.activity, model.review) : null
  if (open !== null && open.findings.length > 0) {
    return null
  }
  return {
    subject,
    kind: { _tag: 'NoOpenRemark' },
    message: open?.missing === true ? NO_OPEN_REMARK_LEFT_AMONG_READ_PROBLEM : NO_OPEN_REMARK_LEFT_PROBLEM,
  }
}

const handoffPressed = ($: PullRequestDetailPanelUpdate, subject: HandoffSubject): PullRequestDetailPanelStep => {
  const { target, handoff } = $.model
  const read = actionFactsOf($.model)
  if (
    target === null ||
    read === null ||
    read.found.detail.state !== 'open' ||
    handoff.running !== null ||
    handoff.chooser !== null ||
    $.model.threadStart.starting
  ) {
    return $.evolve({})
  }
  const pressed = handoffPressedOf(handoffTargetsOf($.model.linkedThreads))
  return $.evolve({
    handoff: { running: { _tag: 'Reading', subject, pressed }, problem: null, chooser: null },
    review: review => ({ ...review, handedOff: null }),
  }).run(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
}

const linkedThreadsRead = ($: PullRequestDetailPanelUpdate, output: PullRequestLinkedThreadsOutput): PullRequestDetailPanelStep => {
  const { model } = $
  const { target, handoff } = model
  const running = handoff.running
  if (running !== null && running._tag === 'Reading') {
    const answered = $.evolve({ linkedThreads: answeredWith(output), handoff: { ...handoff, running: null } })
    const resolved = handoffPromptOf(model, running.subject)
    if (resolved === null) {
      if (running.subject._tag === 'OpenRemarks') {
        const problem = noOpenRemarkProblemOf(model, running.subject)
        if (problem !== null) {
          return answered.evolve({ handoff: { ...handoff, running: null, problem } })
        }
      }
      return answered
    }
    if (model.mergeDialog !== null || model.deleteBranchDialog !== null || model.review.dialog !== null || model.commits.dialogOpen) {
      return answered.evolve({
        handoff: {
          ...handoff,
          running: null,
          problem: { subject: running.subject, kind: { _tag: 'OtherDialogOpen' }, message: OTHER_DIALOG_OPEN_PROBLEM },
        },
      })
    }
    const targets = handoffTargetsOfThreads(output.threads)
    const pressed = running.pressed
    if (pressed._tag === 'Chosen') {
      const chosen = output.threads.find(thread => thread.threadId === pressed.threadId)
      if (chosen !== undefined) {
        return answered
          .evolve({
            handoff: { ...handoff, running: null, chooser: null, problem: null },
            review: review => ({
              ...review,
              handedOff: {
                subject: running.subject,
                threadTitle: chosen.title,
                unread: resolved.unread,
                cut: resolved.cut,
                ...remarksOf(resolved),
              },
            }),
          })
          .emit(...threadHandoffEvents({ threadId: chosen.threadId, threadTitle: chosen.title, prompt: resolved.prompt }))
      }
      return answered.evolve({
        handoff: {
          ...handoff,
          running: null,
          chooser: null,
          problem: {
            subject: running.subject,
            kind: { _tag: 'ChosenGone', threadId: pressed.threadId },
            message: chosenThreadGoneMessageOf(pressed.title),
          },
        },
      })
    }
    return Match.valueTags(targets, {
      None: () => {
        if (pressed._tag === 'NewThread') {
          if (target === null) {
            return answered
          }
          return answered
            .evolve({
              handoff: {
                ...handoff,
                running: {
                  _tag: 'Starting',
                  subject: running.subject,
                  prompt: resolved.prompt,
                  unread: resolved.unread,
                  cut: resolved.cut,
                  ...remarksOf(resolved),
                },
              },
            })
            .run(StartPullRequestThread.make({ pullRequest: target, prompt: resolved.prompt }))
        }
        return answered.evolve({
          handoff: {
            ...handoff,
            running: null,
            problem: { subject: running.subject, kind: { _tag: 'NoThreadLinked' }, message: NO_THREAD_LINKED_PROBLEM },
          },
        })
      },
      One: targets => {
        const { thread } = targets
        return answered
          .evolve({
            handoff: { ...handoff, running: null },
            review: review => ({
              ...review,
              handedOff: {
                subject: running.subject,
                threadTitle: thread.title,
                unread: resolved.unread,
                cut: resolved.cut,
                ...remarksOf(resolved),
              },
            }),
          })
          .emit(...threadHandoffEvents({ threadId: thread.threadId, threadTitle: thread.title, prompt: resolved.prompt }))
      },
      Several: targets => {
        return answered.evolve({ handoff: { ...handoff, running: null, chooser: { subject: running.subject, threads: targets.threads } } })
      },
    })
  }
  const targets = handoffTargetsOfThreads(output.threads)
  return $.evolve({
    linkedThreads: answeredWith(output),
    handoff: { ...handoff, problem: handoffProblemAfterLinksRead(handoff.problem, targets) },
  })
}

const linkedThreadsReadFailed = ($: PullRequestDetailPanelUpdate, failure: PullRequestLinkedThreadsUnreadable): PullRequestDetailPanelStep => {
  const { handoff } = $.model
  const running = handoff.running
  if (running !== null && running._tag === 'Reading') {
    return $.evolve({
      linkedThreads: answer => failedWith(answer, failure),
      handoff: {
        ...handoff,
        running: null,
        problem: { subject: running.subject, kind: { _tag: 'LinksUnread' }, message: `The linked threads could not be read: ${failure.message}` },
      },
    })
  }
  return $.evolve({ linkedThreads: answer => failedWith(answer, failure) })
}

const handoffThreadPicked = ($: PullRequestDetailPanelUpdate, threadId: string): PullRequestDetailPanelStep => {
  const { model } = $
  const { target, handoff } = model
  const chooser = handoff.chooser
  if (chooser === null) {
    return $.evolve({})
  }
  const thread = chooser.threads.find(each => each.threadId === threadId)
  if (thread === undefined) {
    return $.evolve({})
  }
  const resolved = handoffPromptOf(model, chooser.subject)
  if (target === null || resolved === null) {
    return $.evolve({
      handoff: {
        ...handoff,
        chooser: null,
        problem: target === null ? null : noOpenRemarkProblemOf(model, chooser.subject),
      },
    })
  }
  return $.evolve({
    handoff: {
      running: { _tag: 'Reading', subject: chooser.subject, pressed: { _tag: 'Chosen', threadId: thread.threadId, title: thread.title } },
      chooser: null,
      problem: null,
    },
  }).run(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
}

const gotHandoffMessage = ($: PullRequestDetailPanelUpdate, message: HandoffMessage): PullRequestDetailPanelStep => {
  return Match.valueTags(message, {
    Pressed: message => {
      return handoffPressed($, message.subject)
    },
    PickedThread: message => {
      return handoffThreadPicked($, message.threadId)
    },
    CancelledChooser: () => {
      return $.model.handoff.chooser === null ? $.evolve({}) : $.evolve({ handoff: { ...$.model.handoff, chooser: null } })
    },
  })
}

const settleQuickApprovalIn = (step: PullRequestDetailPanelStep): PullRequestDetailPanelStep => {
  const review = step.model.review
  const settled = settleQuickApproval(review, reviewFactsOf(step.model))
  return settled === review ? step : step.evolve({ review: settled })
}

const focusDone = () => reviewing(ReviewMessage.CompletedFocusField())

const chosenLinesStepped = ($: PullRequestDetailPanelUpdate, message: ChosenLinesMessage): PullRequestDetailPanelStep => {
  const transition = chosenLinesTransition($.model.chosenLines, message, {
    shownDiff: shownDiffInModel($.model),
    files: chosenLinesFilesOf($.model),
    hideWhitespaceChanges: $.model.diffSettings.hideWhitespaceChanges,
    revealedWhitespace: $.model.revealedWhitespace,
  })
  let next: PullRequestDetailPanelStep = $.evolve({ chosenLines: transition.state })
  if ((message._tag === 'LineAbove' || message._tag === 'LineBelow') && transition.state.selection !== null) {
    next = revealAnchorLines(next, transition.state.selection.anchor)
  }
  const focus = transition.focus
  if (focus === null) {
    return next
  }
  return Match.valueTags(focus, {
    ChooseLine: focus => {
      return next.run(
        HtmlCommand.focus(ChosenLineButtonRef.at(chosenLineButtonKey(focus.path, focus.ref)), ({ found }) =>
          PullRequestDetailPanelMessage.CompletedFocusDiffLine({ path: focus.path, found }),
        ),
      )
    },
    Action: () => {
      return next.run(HtmlCommand.focus(ChosenLinesActionRef.at(CHOSEN_LINES_BAR_KEY), focusDone))
    },
    Above: () => {
      return next.run(HtmlCommand.focus(ChosenLinesAboveRef.at(CHOSEN_LINES_BAR_KEY), focusDone))
    },
    Below: () => {
      return next.run(HtmlCommand.focus(ChosenLinesBelowRef.at(CHOSEN_LINES_BAR_KEY), focusDone))
    },
  })
}

const applyCommitsMessage = (
  source: PullRequestDetailPanelUpdate | PullRequestDetailPanelStep,
  message: CommitsMessage,
  target: PullRequestTarget | null,
): PullRequestDetailPanelStep => {
  const before = source.model.commits
  const transition = commitsTransition(before, message, target)
  if (transition.state === before) {
    return source.evolve({})
  }
  const opened = !before.dialogOpen && transition.state.dialogOpen
  const returnedToAll = before.chosen._tag !== 'AllChanges' && transition.state.chosen._tag === 'AllChanges'
  const chosenChanged = transition.state.chosen !== before.chosen
  const baseBranch = baseBranchOf(source.model)
  if (message._tag === 'HighlightedCommitFiles' && message.diffKey !== undefined) {
    const key = target !== null && transition.state.chosen._tag === 'Found' ? chosenCommitDiffKeyOf(target, transition.state, baseBranch) : null
    if (key === null || key !== message.diffKey) {
      return source.evolve({})
    }
  }
  const diffKeyChanged =
    changedImagesKeyOf(target, shownDiffInModel(source.model), baseBranch) !==
    changedImagesKeyOf(target, shownDiffOf(transition.state.chosen, shownFilesOf(source.model)?.files.headSha ?? null), baseBranch)
  const nextChosenSha =
    transition.state.chosen._tag === 'AllChanges'
      ? null
      : transition.state.chosen._tag === 'Found'
        ? transition.state.chosen.files.sha
        : transition.state.chosen.sha
  let loadedDiffs =
    target !== null && nextChosenSha !== null
      ? keepOnlyChosenCommitLoadedDiffs(source.model.loadedDiffs, pullRequestTargetKey(target), nextChosenSha)
      : source.model.loadedDiffs
  let filePages = source.model.filePages
  if (before.chosen._tag === 'Found' && target !== null) {
    const beforeKey = chosenCommitDiffKeyOf(target, before, baseBranch)
    if (transition.state.chosen._tag === 'Found') {
      const afterChosen = transition.state.chosen
      const afterKey = chosenCommitDiffKeyOf(target, transition.state, baseBranch)
      const relation = filePageRelationOf(
        {
          pullRequest: pullRequestTargetKey(target),
          baseBranch,
          headSha: null,
          commitSha: before.chosen.files.sha,
          firstRead: before.chosen.files.files,
        },
        {
          pullRequest: pullRequestTargetKey(target),
          baseBranch,
          headSha: null,
          commitSha: afterChosen.files.sha,
          firstRead: afterChosen.files.files,
        },
      )
      if (relation === 'changed') {
        if (beforeKey !== null) {
          filePages = forgetFilePageEntry(filePages, beforeKey)
        }
        if (afterKey !== null) {
          filePages = forgetFilePageEntry(filePages, afterKey)
        }
      }
    } else if (beforeKey !== null) {
      filePages = forgetFilePageEntry(filePages, beforeKey)
    }
  }
  let commits = transition.state
  const tonesForHighlight = before.chosen._tag === 'Found' ? before.chosen.tones : {}
  if (
    message._tag === 'LoadedCommitFiles' &&
    message.output._tag === 'Found' &&
    commits.chosen._tag === 'Found' &&
    commits.chosen.files.sha === message.sha &&
    target !== null
  ) {
    const chosen = commits.chosen
    const commitKey = chosenCommitDiffKeyOf(target, commits, baseBranch)
    if (commitKey !== null) {
      const applied = withLoadedPatches(chosen.files.files, loadedDiffs, commitKey)
      loadedDiffs = applied.state
      const openedPaths = chosen.files.files.flatMap((file, index) =>
        file.patch === null && (applied.files[index]?.patch ?? null) !== null ? [file.path] : [],
      )
      if (applied.files !== chosen.files.files) {
        commits = {
          ...commits,
          chosen: {
            ...chosen,
            files: { ...chosen.files, files: applied.files },
            folds: {
              ...chosen.folds,
              ...Object.fromEntries(openedPaths.filter(path => !Object.hasOwn(chosen.folds, path)).map(path => [path, true])),
            },
          },
        }
      }
    }
  } else if (message._tag === 'HighlightedCommitFiles' && commits.chosen._tag === 'Found') {
    commits = highlightedCommitFiles(
      { ...source.model.commits, chosen: { ...commits.chosen, tones: keepOnlyFileTones(tonesForHighlight, commits.chosen.files.files) } },
      target,
      baseBranch,
      loadedDiffs,
      keepOnlyFileTones(commits.chosen.tones, commits.chosen.files.files),
    )
  }
  const updated = source.evolve({
    commits,
    filePages,
    loadedDiffs,
    ...(diffKeyChanged ? forgetShownDiff(source.model) : null),
    ...(opened || returnedToAll ? { review: cancelQuickApprovalArmed(source.model.review) } : null),
  })
  const settledReview = chosenChanged ? updated.evolve({ review: review => settleReviewShownShas(review, allChangesOnScreen(updated.model)) }) : updated
  const settled = settleQuickApprovalIn(settledReview)
  if (target === null) {
    return settled
  }
  let next = settled
  for (const effect of transition.effects) {
    Match.valueTags(effect, {
      ReadCommits: () => {
        next = next.run(ReadPullRequestCommits.make({ pullRequest: target }))
      },
      ReadCommitFiles: effect => {
        next = next.run(ReadPullRequestCommitFiles.make({ pullRequest: target, sha: effect.sha }))
      },
      HighlightCommitFiles: effect => {
        const chosen = next.model.commits.chosen
        const files = chosen._tag === 'Found' && chosen.files.sha === effect.sha ? chosen.files.files : effect.files
        const sources = toneSourcesOf(files)
        const diffKey = chosenCommitDiffKeyOf(target, next.model.commits, baseBranch)
        if (sources.length > 0 && diffKey !== null) {
          next = next.run(HighlightPullRequestCommitFiles.make({ sha: effect.sha, sources, diffKey }))
        }
      },
    })
  }
  const withViewed = returnedToAll ? startViewedReadWhenShown(next, target) : next
  return startViewedMoreIfNeeded(seedViewedFolds(withViewed), target)
}

const applyMoreCommitFilesMessage = (
  $: PullRequestDetailPanelUpdate,
  message: Extract<CommitsMessage, { readonly _tag: 'LoadedMoreCommitFiles' | 'FailedReadMoreCommitFiles' }>,
  target: PullRequestTarget | null,
): PullRequestDetailPanelStep => {
  const { model } = $
  if (target === null || !samePullRequestTarget(target, message.pullRequest)) {
    return $.evolve({})
  }
  const chosen = model.commits.chosen
  if (chosen._tag !== 'Found' || chosen.files.sha !== message.sha) {
    return $.evolve({})
  }
  const diffKey = chosenCommitDiffKeyOf(target, model.commits, baseBranchOf(model))
  if (diffKey === null) {
    return $.evolve({})
  }
  const entry = filePageEntryOf(model.filePages, diffKey)
  if (!entry.loading || entry.nextPage !== message.page) {
    return $.evolve({})
  }
  if (message._tag === 'FailedReadMoreCommitFiles') {
    const next = failMoreFilePage(model.filePages, diffKey, message.page, message.message)
    return next === model.filePages ? $.evolve({}) : $.evolve({ filePages: next })
  }
  if (message.output._tag !== 'Found') {
    const problem = message.output._tag === 'CommitNotFound' ? message.output.message : readFailureMessage(message.output)
    return $.evolve({ filePages: failMoreFilePage(model.filePages, diffKey, message.page, problem) })
  }
  if (message.output.commitFiles.sha !== message.sha) {
    return $.evolve({
      filePages: failMoreFilePage(model.filePages, diffKey, message.page, `The answer did not name commit ${message.sha.slice(0, 7)}.`),
    })
  }
  const existingPaths = new Set(chosen.files.files.map(file => file.path))
  const merged = mergePullRequestFiles(chosen.files.files, message.output.commitFiles.files)
  const applied = withLoadedPatches(merged, model.loadedDiffs, diffKey)
  const colourFiles = merged.flatMap((before, index) => {
    const after = applied.files[index] ?? before
    const added = !existingPaths.has(before.path)
    const filled = before.patch === null && after.patch !== null
    return added || filled ? [after] : []
  })
  let step: PullRequestDetailPanelStep = $.evolve({
    commits: {
      ...model.commits,
      chosen: {
        ...chosen,
        files: {
          ...chosen.files,
          files: applied.files,
          parentSha: message.output.commitFiles.parentSha,
          isMerge: message.output.commitFiles.isMerge,
          truncated: message.output.commitFiles.truncated,
        },
      },
    },
    filePages: receiveMoreFilePage(model.filePages, diffKey, message.page),
    loadedDiffs: applied.state,
  })
  const sources = toneSourcesOf(colourFiles)
  if (sources.length > 0) {
    step = step.run(HighlightMorePullRequestFiles.make({ sources, commitSha: message.sha, diffKey }))
  }
  return step
}

const gotCommitsMessage = ($: PullRequestDetailPanelUpdate, message: CommitsMessage): PullRequestDetailPanelStep =>
  message._tag === 'LoadedMoreCommitFiles' || message._tag === 'FailedReadMoreCommitFiles'
    ? applyMoreCommitFilesMessage($, message, $.model.target)
    : applyCommitsMessage($, message, $.model.target)

const timelineAnswerSeen = (state: PullRequestTimelineState): boolean => state.read._tag === 'Found' || state.read._tag === 'Failed'

const succeededTimeline = (
  $: PullRequestDetailPanelUpdate,
  message: {
    readonly pullRequest: PullRequestTarget
    readonly before: string | null
    readonly page: PullRequestTimelinePage
  },
) => {
  const { target } = $.model
  if (target === null || !samePullRequestTarget(target, message.pullRequest)) {
    return $.model
  }
  const timeline = receiveTimelinePage($.model.timeline, message.before, message.page.answer)
  if (timeline === $.model.timeline) {
    return $.model
  }
  const next = nextTimelinePageRequest(timeline)
  const answered = timelineAnswerSeen(timeline) && !$.model.timelineAnswered
  const stepped =
    next === null
      ? $.evolve({ timeline, ...(answered ? { timelineAnswered: true } : null) })
      : $.evolve({ timeline, ...(answered ? { timelineAnswered: true } : null) }).run(
          ReadPullRequestTimeline.make({ pullRequest: target, before: next.before }),
        )
  return advanceRemarkArrival(stepped)
}

const failedTimeline = (
  $: PullRequestDetailPanelUpdate,
  message: { readonly pullRequest: PullRequestTarget; readonly before: string | null; readonly failure: { readonly message: string } },
) => {
  const { target } = $.model
  if (target === null || !samePullRequestTarget(target, message.pullRequest)) {
    return $.model
  }
  const timeline = receiveTimelineFailure($.model.timeline, message.before, message.failure.message)
  if (timeline === $.model.timeline) {
    return $.model
  }
  const answered = timelineAnswerSeen(timeline) && !$.model.timelineAnswered
  return advanceRemarkArrival($.evolve({ timeline, ...(answered ? { timelineAnswered: true } : null) }))
}

const clickedLoadEarlierEvents = ($: PullRequestDetailPanelUpdate) => {
  const { target } = $.model
  if (target === null) {
    return $.model
  }
  const started = startLoadEarlier($.model.timeline)
  if (started !== null) {
    return $.evolve({ timeline: started.state }).run(ReadPullRequestTimeline.make({ pullRequest: target, before: started.before }))
  }
  const counted = startLoadEarlierDuringRead($.model.timeline)
  return counted === null ? $.model : $.evolve({ timeline: counted })
}

const clickedRetryTimeline = ($: PullRequestDetailPanelUpdate) => {
  const { target } = $.model
  if (target === null) {
    return $.model
  }
  if ($.model.timeline.read._tag === 'Failed') {
    const started = startTimelineRead($.model.timeline, true)
    return started.started ? $.evolve({ timeline: started.state }).run(ReadPullRequestTimeline.make({ pullRequest: target, before: null })) : $.model
  }
  const started = startRetryEarlier($.model.timeline)
  return started === null ? $.model : $.evolve({ timeline: started.state }).run(ReadPullRequestTimeline.make({ pullRequest: target, before: started.before }))
}

const clickedTimelineCommit = ($: PullRequestDetailPanelUpdate, sha: string) => {
  const { target } = $.model
  if (target === null) {
    return $.model
  }
  const picked = applyCommitsMessage($, CommitsMessage.PickedCommit({ sha }), target)
  return picked.model.view === 'files' ? picked : switchToView(picked, 'files')
}

const receivedConversationMessage = ($: PullRequestDetailPanelUpdate, message: ConversationMessage) => {
  if (message._tag === 'ClickedLoadMoreConversation') {
    return clickedConversationLoadMore($)
  }
  if (message._tag === 'CompletedRemarkMark') {
    const arrival = $.model.remarkArrival
    return arrival._tag === 'Arrived' && arrival.markSeq === message.markSeq ? $.evolve({ remarkArrival: initialRemarkArrival }) : $.model
  }
  const before = $.model.conversation
  const next = conversationTransition(before, message)
  if (next === before) {
    return $.model
  }
  const updated = $.evolve({ conversation: next })
  const saved =
    message._tag === 'ToggledConversationFilter'
      ? updated.run(ChangeConversationChoice.make({ change: { _tag: 'Filter', filter: message.filter, checked: message.checked } }))
      : message._tag === 'SwitchedConversationOrder'
        ? updated.run(ChangeConversationChoice.make({ change: { _tag: 'Order', order: next.choice.order } }))
        : updated
  const { target } = $.model
  if (target === null) {
    return saved
  }
  const stepped =
    next.restored && next.choice.filters.events !== true && $.model.view === 'conversation' && $.model.timeline.read._tag === 'Unread'
      ? rereadTimelineWhenShown(saved, target, { force: false })
      : saved
  return stepped.model.remarkArrival._tag === 'Searching' ? advanceRemarkArrival(stepped) : stepped
}

const rowsThroughAnchor = (file: PullRequestFile | null, anchor: ReviewAnchor): number | null => {
  if (file === null || file.patch === null) {
    return null
  }
  return hunkLinesThroughAnchorOf(parsedHunksOf(file, file.patch), anchor)
}

const revealAnchorLines = (step: PullRequestDetailPanelStep, anchor: ReviewAnchor): PullRequestDetailPanelStep => {
  const rows = rowsThroughAnchor(patchFileOfModel(step.model, anchor.path), anchor)
  const diffKey = loadedDiffKeyOf(step.model)
  if (rows === null || diffKey === null) {
    return step
  }
  const loadedDiffs = revealDiffLinesThrough(step.model.loadedDiffs, diffKey, anchor.path, rows)
  return loadedDiffs === step.model.loadedDiffs ? step : step.evolve({ loadedDiffs })
}

const answeredAsk = (step: PullRequestDetailPanelStep, ask: ReviewAsk, pullRequest: PullRequestTarget): PullRequestDetailPanelStep => {
  return Match.valueTags(ask, {
    Write: ask => {
      return step.run(WritePullRequestReview.make({ pullRequest, write: ask.write }))
    },
    RunCloseReopenAction: ask => {
      if (!samePullRequestTarget(ask.pullRequest, pullRequest)) {
        const abandoned = reviewAfter(step.model.review, ReviewMessage.AbandonedCloseReopen(), reviewFactsOf(step.model))
        return step.evolve({ review: abandoned.review })
      }
      if (step.model.action.running !== null) {
        const settled = reviewAfter(
          step.model.review,
          ReviewMessage.SettledCloseReopen({ action: ask.action, failure: 'another action was running.' }),
          reviewFactsOf(step.model),
        )
        return step.evolve({ review: settled.review })
      }
      const action = closeReopenPullRequestAction(ask.action)
      return step.evolve({ action: { ...idlePullRequestActionState, lastAction: action } }).run(RunPullRequestAction.make({ pullRequest, action }))
    },
    ReadThreadComments: ask => {
      return step.run(ReadReviewThreadComments.make({ pullRequest, threadId: ask.threadId, cursor: ask.cursor }))
    },
    FindReviewers: ask => {
      return step.run(FindPullRequestReviewers.make({ pullRequest, query: ask.query }))
    },
    WaitWritingCompletion: ask => {
      return step.run(WaitWritingCompletion.make({ fieldKey: ask.fieldKey, request: ask.request }))
    },
    FindWritingCompletion: ask => {
      return step.run(FindWritingCompletion.make({ pullRequest, fieldKey: ask.fieldKey, request: ask.request }))
    },
    ReadWritingCaret: ask => {
      return step.run(ReadWritingCaret.make({ fieldKey: ask.fieldKey, localPeople: [...ask.localPeople] }))
    },
    InsertWritingCompletion: ask => {
      return step.run(
        InsertWritingCompletion.make({
          fieldKey: ask.fieldKey,
          start: ask.start,
          end: ask.end,
          replacement: ask.replacement,
          expected: ask.expected,
          ...(ask.composing === true ? { composing: true } : null),
        }),
      )
    },
    FocusField: ask => {
      const revealed = ask.field._tag === 'Line' ? revealAnchorLines(step, ask.field.anchor) : step
      return revealed.run(HtmlCommand.focus(ReviewFieldRef.at(reviewFieldKey(ask.field)), () => reviewing(ReviewMessage.CompletedFocusField())))
    },
    FocusWritingTab: ask => {
      return step.run(HtmlCommand.focus(writingTabRefAt(ask.field, ask.mode), () => reviewing(ReviewMessage.CompletedFocusField())))
    },
    FocusLineButton: ask => {
      const revealed = ask.field._tag === 'Line' ? revealAnchorLines(step, ask.field.anchor) : step
      return revealed.run(
        HtmlCommand.focus((ask.direction === 'above' ? LineAboveRef : LineBelowRef).at(reviewFieldKey(ask.field)), () =>
          reviewing(ReviewMessage.CompletedFocusField()),
        ),
      )
    },
    FocusAfterDiscard: ask => {
      if (ask.field._tag === 'Line') {
        const revealed = revealAnchorLines(step, ask.field.anchor)
        const ref = LineCommentButtonRef.at(diffLineKey(ask.field.anchor.path, ask.field.anchor.end))
        return revealed.run(HtmlCommand.focus(ref, ({ found }) => reviewing(ReviewMessage.CompletedFocusAfterDiscard({ found }))))
      }
      if (ask.field._tag === 'Reply') {
        return step.run(
          HtmlCommand.focus(ThreadReplyButtonRef.at(ask.field.threadId), ({ found }) => reviewing(ReviewMessage.CompletedFocusAfterDiscard({ found }))),
        )
      }
      if (ask.field._tag === 'Edit') {
        return step.run(
          HtmlCommand.focus(ConversationCommentRef.at(ask.field.commentId), ({ found }) => reviewing(ReviewMessage.CompletedFocusAfterDiscard({ found }))),
        )
      }
      return step.run(HtmlCommand.focus(ViewButtonRef.at(step.model.view), () => reviewing(ReviewMessage.CompletedFocusField())))
    },
    FocusViewButton: () => {
      return step.run(HtmlCommand.focus(ViewButtonRef.at(step.model.view), () => reviewing(ReviewMessage.CompletedFocusField())))
    },
    ShowFile: ask => {
      const entered = step.model.view !== 'files' || step.model.commits.chosen._tag !== 'AllChanges'
      const fromCommit = step.model.commits.chosen._tag !== 'AllChanges'
      const shown = enterView(step, 'files').evolve({
        commits: commits => showAllChanges(commits),
        ...(fromCommit ? forgetShownDiff(step.model) : null),
        fileFolds: folds => ({ ...folds, [ask.path]: true }),
        fileTree: {
          ...step.model.fileTree,
          activeKey: fileTreeFileKeyOf(ask.path),
          chosenPath: ask.path,
        },
        revealedFiles: paths => (paths.includes(ask.path) ? paths : [...paths, ask.path]),
        diffOptionsOpen: false,
      })
      const settled = allChangesOnScreen(shown.model) ? shown.evolve({ review: review => settleReviewShownShas(review, true) }) : shown
      return seedViewedFolds(entered ? startViewedReadWhenShown(settled, pullRequest) : settled)
    },
    ReadDiff: () => {
      return step.model.files.waiting || shownFilesOf(step.model) !== null
        ? step
        : step.evolve({ files: readingAnswer }).run(ReadPullRequestFiles.make({ pullRequest }))
    },
    ShowFiles: () => {
      const entered = step.model.view !== 'files' || step.model.commits.chosen._tag !== 'AllChanges'
      const fromCommit = step.model.commits.chosen._tag !== 'AllChanges'
      const shown = enterView(step, 'files').evolve({
        commits: commits => showAllChanges(commits),
        ...(fromCommit ? forgetShownDiff(step.model) : null),
      })
      const settled = allChangesOnScreen(shown.model) ? shown.evolve({ review: review => settleReviewShownShas(review, true) }) : shown
      return seedViewedFolds(entered ? startViewedReadWhenShown(settled, pullRequest) : settled)
    },
    LoadNewCommits: () => {
      const loading = step.evolve({ loadingNewCommits: true, detailReadAsked: true, loadFailure: null })
      return step.model.refreshing ? loading : loading.evolve({ refreshing: true, refreshFailure: null }).run(RefreshPullRequest.make({ pullRequest }))
    },
    ReadAgain: () => {
      return readPullRequestAgain(step, pullRequest)
    },
    FocusQuickApproval: () => {
      return step.model.review.acceptedReview?.verdict !== 'approve' ||
        step.model.review.dialog !== null ||
        step.model.mergeDialog !== null ||
        step.model.deleteBranchDialog !== null ||
        step.model.handoff.chooser !== null ||
        step.model.commits.dialogOpen
        ? step
        : step.run(FocusQuickApprovalIfFree.make().pipe(Command.map(() => reviewing(ReviewMessage.CompletedFocusField()))))
    },
  })
}

const reviewStepped = (step: PullRequestDetailPanelStep, { review, asks }: ReviewStep, pullRequest: PullRequestTarget): PullRequestDetailPanelStep => {
  let next = step.evolve({ review })
  for (const ask of asks) {
    next = answeredAsk(next, ask, pullRequest)
  }
  return next
}

const touchedRemarkIdsOfWrite = (write: PullRequestReviewWrite): ReadonlyArray<string> => {
  return Match.valueTags(write, {
    SetThreadResolved: write => {
      return [write.threadId]
    },
    Reply: write => {
      return [write.threadId]
    },
    EditComment: write => {
      return [write.commentId]
    },
    SetReaction: write => {
      return write.subjectId === null ? [] : [write.subjectId]
    },
    Comment: () => {
      return []
    },
    SetReviewerRequested: () => {
      return []
    },
    SubmitReview: () => {
      return []
    },
  })
}

const touchedRemarkIdsOf = (message: ReviewMessage, review: PullRequestReviewState): ReadonlyArray<string> => {
  if (message._tag === 'ClickedMoreThreadComments') {
    return [message.threadId]
  }
  if (message._tag === 'ToldWhetherSent') {
    if (!message.sent) {
      return []
    }
    const write = unansweredWriteOf(review, message.taskKey)
    return write === null ? [] : touchedRemarkIdsOfWrite(write)
  }
  if (message._tag !== 'SucceededWriteReview' || (message.output._tag !== 'Done' && message.output._tag !== 'HeldInPendingReview')) {
    return []
  }
  return touchedRemarkIdsOfWrite(message.write)
}

const changedImageMessageReceived = ($: PullRequestDetailPanelUpdate, message: ChangedImageMessage): PullRequestDetailPanelStep => {
  const { model } = $
  const handlePressedShowImageOrTryAgain = (value: Extract<ChangedImageMessage, { readonly _tag: 'PressedShowImage' | 'PressedTryAgain' }>) => {
    const { pullRequest, shownDiff, path, previousPath, status, diffKey } = value
    return $.evolve({ changedImages: startChangedImageRead(model.changedImages, diffKey, path) })
      .run(ReadPullRequestChangedImage.make({ pullRequest, shownDiff, path, previousPath, status, diffKey }))
      .run(HtmlCommand.focus(ChangedImageAreaRef.at(path), () => gotChangedImageMessage(ChangedImageMessage.CompletedFocus({ path }))))
  }
  return Match.valueTags(message, {
    PressedShowImage: handlePressedShowImageOrTryAgain,
    PressedTryAgain: handlePressedShowImageOrTryAgain,
    Loaded: message => {
      const next = receiveChangedImageOutput(model.changedImages, message.diffKey, message.path, message.output)
      return next === model.changedImages ? $.evolve({}) : $.evolve({ changedImages: next })
    },
    Failed: message => {
      const next = receiveChangedImageFailure(model.changedImages, message.diffKey, message.path, message.message)
      return next === model.changedImages ? $.evolve({}) : $.evolve({ changedImages: next })
    },
    ImageDrawn: message => {
      const next = receiveChangedImageDrawn(model.changedImages, message.diffKey, message.path, message.side, message.drawn)
      return next === model.changedImages ? $.evolve({}) : $.evolve({ changedImages: next })
    },
    CompletedFocus: () => {
      return $.evolve({})
    },
  })
}

const patchFileOfModel = (model: Pick<PullRequestDetailPanelModel, 'commits' | 'files'>, path: string): PullRequestFile | null =>
  chosenLinesFilesOf(model).find(file => file.path === path) ?? null

const patchHunksOfFile = (file: PullRequestFile | null) => (file?.patch ? parsedHunksOf(file, file.patch) : [])

const patchExpansionFocusDone = () => gotPatchExpansionMessage(PatchExpansionMessage.Focused())

const focusPatchExpansion = (step: PullRequestDetailPanelStep, target: PatchExpansionFocusTarget | null): PullRequestDetailPanelStep => {
  if (target === null) {
    return step
  }
  return Match.valueTags(target, {
    Row: target => {
      return step.run(HtmlCommand.focus(patchGapRowRefAt(target.path, target.gapIndex), patchExpansionFocusDone))
    },
    Button: target => {
      return step.run(HtmlCommand.focus(patchGapButtonRefAt(target.path, target.gapIndex, target.press), patchExpansionFocusDone))
    },
    Opened: target => {
      return step.run(HtmlCommand.focus(patchOpenedLinesRefAt(target.path, target.gapIndex, target.side), patchExpansionFocusDone))
    },
  })
}

const loadedDiffKeyOf = (model: Pick<PullRequestDetailPanelModel, 'target' | 'commits' | 'files' | 'detail'>): string | null =>
  model.target === null ? null : changedImagesKeyOf(model.target, shownDiffInModel(model), baseBranchOf(model))

const loadedDiffAnswersOf = (model: PullRequestDetailPanelModel) => ({
  target: model.target,
  baseBranch: baseBranchOf(model),
  files: model.files,
  fileFolds: model.fileFolds,
  fileTones: model.fileTones,
  commits: model.commits,
})

const loadedDiffMessageReceived = ($: PullRequestDetailPanelUpdate, message: LoadedDiffMessage): PullRequestDetailPanelStep => {
  const { model } = $
  const handlePressedLoadDiffOrPressedTryAgain = (value: Extract<typeof message, { readonly _tag: 'PressedLoadDiff' | 'PressedTryAgain' }>) => {
    const { pullRequest, shownDiff, path, previousPath, status, additions, deletions, diffKey } = value
    const outcome = pressLoadedDiff(model.loadedDiffs, diffKey, path)
    if (!outcome.read) {
      return $.evolve({})
    }
    const step = $.evolve({ loadedDiffs: outcome.state }).run(
      ReadPullRequestFileDiff.make({ pullRequest, shownDiff, path, previousPath, status, additions, deletions, diffKey }),
    )
    return focusFileHead(step, path)
  }
  return Match.valueTags(message, {
    PressedLoadDiff: handlePressedLoadDiffOrPressedTryAgain,
    PressedTryAgain: handlePressedLoadDiffOrPressedTryAgain,
    ShowMoreLines: message => {
      const next = showMoreDiffLines(model.loadedDiffs, message.diffKey, message.path)
      if (next === model.loadedDiffs) {
        return $.evolve({})
      }
      const step = $.evolve({ loadedDiffs: next })
      const file = patchFileOfModel(model, message.path)
      if (file === null || file.patch === null) {
        return step
      }
      const total = hunkLineCountOf(parsedHunksOf(file, file.patch))
      return total <= revealLimitOf(next, message.diffKey, message.path) ? focusFileHead(step, message.path) : step
    },
    ShowNextLines: message => {
      const next = revealDiffLinesThrough(model.loadedDiffs, message.diffKey, message.path, message.through)
      if (next === model.loadedDiffs) {
        return $.evolve({})
      }
      const step = $.evolve({ loadedDiffs: next })
      if (message.spotKey === null) {
        return step
      }
      return step.run(HtmlCommand.focus(DiffSpotUnderRef.at(message.spotKey), () => gotLoadedDiffMessage(LoadedDiffMessage.Focused())))
    },
    Loaded: message => {
      const listed = listedFileForDiffKey(loadedDiffAnswersOf(model), message.diffKey, message.path)
      if (listed === null || !patchMatchesFile(message.patch, listed)) {
        const forgotten = forgetLoadedDiffFile(model.loadedDiffs, message.diffKey, message.path)
        return forgotten === model.loadedDiffs ? $.evolve({}) : $.evolve({ loadedDiffs: forgotten })
      }
      const next = receiveLoadedDiff(model.loadedDiffs, message.diffKey, message.path, message.patch)
      if (next === model.loadedDiffs) {
        return $.evolve({})
      }
      const answers = updateLoadedDiffAnswer(loadedDiffAnswersOf(model), message.diffKey, {
        patch: { path: message.path, patch: message.patch },
      })
      const step = $.evolve({
        loadedDiffs: next,
        files: answers.files,
        fileFolds: answers.fileFolds,
        fileTones: answers.fileTones,
        commits: answers.commits,
      })
      if (answers.files === model.files && answers.commits === model.commits) {
        return step
      }
      const sources = toneSourcesOfPatch(message.path, message.patch)
      return sources.length === 0 ? step : step.run(HighlightLoadedDiff.make({ diffKey: message.diffKey, path: message.path, sources }))
    },
    Unavailable: message => {
      const next = receiveLoadedDiffUnavailable(model.loadedDiffs, message.diffKey, message.path, message.reason)
      return next === model.loadedDiffs ? $.evolve({}) : $.evolve({ loadedDiffs: next })
    },
    Failed: message => {
      const next = failLoadedDiff(model.loadedDiffs, message.diffKey, message.path, message.message)
      return next === model.loadedDiffs ? $.evolve({}) : $.evolve({ loadedDiffs: next })
    },
    Highlighted: message => {
      const answers = updateLoadedDiffAnswer(loadedDiffAnswersOf(model), message.diffKey, { tones: message.tones })
      return $.evolve({
        files: answers.files,
        fileFolds: answers.fileFolds,
        fileTones: answers.fileTones,
        commits: answers.commits,
      })
    },
    Focused: () => {
      return $.evolve({})
    },
  })
}

const patchExpansionMessageReceived = ($: PullRequestDetailPanelUpdate, message: PatchExpansionMessage): PullRequestDetailPanelStep => {
  const { model } = $
  return Match.valueTags(message, {
    PressedGap: message => {
      const { pullRequest, shownDiff, path, diffKey, gapIndex, press } = message
      const before = patchExpansionFileOf(model.patchExpansion, diffKey, path)
      const outcome = pressPatchGap(model.patchExpansion, diffKey, path, gapIndex, press)
      let step: PullRequestDetailPanelStep = $.evolve({ patchExpansion: outcome.state })
      if (outcome.read) {
        step = step.run(ReadPullRequestFileText.make({ pullRequest, shownDiff, path, diffKey }))
        return focusPatchExpansion(step, { _tag: 'Row', path, gapIndex })
      }
      if (before._tag === 'Ready') {
        const after = patchExpansionFileOf(outcome.state, diffKey, path)
        if (after._tag === 'Ready') {
          const file = patchFileOfModel(model, path)
          return focusPatchExpansion(
            step,
            patchFocusAfterGapPress({
              hunks: patchHunksOfFile(file),
              ...(file === null ? null : { status: file.status }),
              text: after.text,
              openings: after.openings,
              path,
              gapIndex,
              press,
            }),
          )
        }
      }
      return focusPatchExpansion(step, { _tag: 'Row', path, gapIndex })
    },
    PressedTryAgain: message => {
      const { pullRequest, shownDiff, path, diffKey, gapIndex } = message
      const outcome = retryPatchExpansion(model.patchExpansion, diffKey, path, gapIndex)
      if (!outcome.read) {
        return $.evolve({})
      }
      const step = $.evolve({ patchExpansion: outcome.state }).run(ReadPullRequestFileText.make({ pullRequest, shownDiff, path, diffKey }))
      return focusPatchExpansion(step, { _tag: 'Row', path, gapIndex })
    },
    Loaded: message => {
      const { diffKey, path, output } = message
      const before = patchExpansionFileOf(model.patchExpansion, diffKey, path)
      const file = patchFileOfModel(model, path)
      const hunks = patchHunksOfFile(file)
      const next = receivePatchExpansionOutput(model.patchExpansion, diffKey, path, output, hunks)
      if (next === model.patchExpansion) {
        return $.evolve({})
      }
      let step: PullRequestDetailPanelStep = $.evolve({ patchExpansion: next })
      const last = before._tag === 'Loading' ? before.pending.at(-1) : undefined
      const entry = patchExpansionFileOf(next, diffKey, path)
      if (entry._tag === 'Ready') {
        step = step.run(HighlightPatchText.make({ diffKey, path, source: patchTextToneSourceOf(path, entry.text) }))
        if (last === undefined) {
          return step
        }
        if (!patchFocusAllowed(path, last.gapIndex)) {
          return step
        }
        return focusPatchExpansion(
          step,
          patchFocusAfterLoad({
            hunks,
            ...(file === null ? null : { status: file.status }),
            text: entry.text,
            openings: entry.openings,
            path,
            gapIndex: last.gapIndex,
          }),
        )
      }
      return last === undefined || !patchFocusAllowed(path, last.gapIndex) ? step : focusPatchExpansion(step, { _tag: 'Row', path, gapIndex: last.gapIndex })
    },
    Failed: message => {
      const { diffKey, path } = message
      const before = patchExpansionFileOf(model.patchExpansion, diffKey, path)
      const next = failPatchExpansion(model.patchExpansion, diffKey, path)
      if (next === model.patchExpansion) {
        return $.evolve({})
      }
      const step = $.evolve({ patchExpansion: next })
      const last = before._tag === 'Loading' ? before.pending.at(-1) : undefined
      return last === undefined || !patchFocusAllowed(path, last.gapIndex) ? step : focusPatchExpansion(step, { _tag: 'Row', path, gapIndex: last.gapIndex })
    },
    Highlighted: message => {
      const next = receivePatchExpansionTones(model.patchExpansion, message.diffKey, message.path, message.tones)
      return next === model.patchExpansion ? $.evolve({}) : $.evolve({ patchExpansion: next })
    },
    Focused: () => {
      return $.evolve({})
    },
  })
}

type RemarkAdvanceEvent =
  | { readonly _tag: 'Other' }
  | { readonly _tag: 'ActivitySucceeded' }
  | { readonly _tag: 'ActivityFailed'; readonly message: string }
  | {
      readonly _tag: 'ThreadRead'
      readonly message: Extract<ReviewMessage, { readonly _tag: 'SucceededReadThreadComments' | 'FailedReadThreadComments' }>
    }

const arrivalNotice = (
  step: PullRequestDetailPanelStep,
  arrival: Extract<RemarkArrival, { readonly _tag: 'NotFound' | 'Failed' | 'NoText' }>,
): PullRequestDetailPanelStep => {
  const withNotice = step.evolve({ remarkArrival: arrival })
  if (!remarkFocusIsFree()) {
    return withNotice
  }
  const behavior = prefersReducedMotion() ? ('auto' as const) : ('smooth' as const)
  return withNotice.run(
    HtmlCommand.scrollIntoView(ConversationArrivalNoticeRef, () => gotConversationMessage(ConversationMessage.CompletedFocusLoadedRemark()), {
      behavior,
      block: 'start',
    }),
  )
}

const focusArrivedRemark = (step: PullRequestDetailPanelStep, target: RemarkArrivalTarget, anchor: string): PullRequestDetailPanelStep => {
  const markSeq = step.model.remarkMarkSeq + 1
  const conversation = conversationTransition(step.model.conversation, ConversationMessage.RevealedRemarkId({ remarkId: remarkTargetEntryId(target) }))
  const review =
    target._tag === 'ThreadComment' && step.model.review.threadFolds[target.threadId] !== true
      ? { ...step.model.review, threadFolds: { ...step.model.review.threadFolds, [target.threadId]: true } }
      : step.model.review
  const scrolled = remarkFocusIsFree()
  const arrived = step.evolve({
    conversation,
    review,
    remarkMarkSeq: markSeq,
    remarkArrival: { _tag: 'Arrived', anchor, target, markSeq, scrolled },
  })
  if (!scrolled) {
    return arrived
  }
  const behavior = prefersReducedMotion() ? ('auto' as const) : ('smooth' as const)
  if (target._tag === 'Entry') {
    const ref = ConversationRemarkRef.at(target.entryId)
    return arrived.run(
      HtmlCommand.focus(ref, () => gotConversationMessage(ConversationMessage.CompletedFocusLoadedRemark()), { preventScroll: true }),
      HtmlCommand.scrollIntoView(ref, () => gotConversationMessage(ConversationMessage.CompletedFocusLoadedRemark()), {
        behavior,
        block: 'start',
      }),
    )
  }
  const ref = ConversationCommentRef.at(target.commentId)
  return arrived.run(
    HtmlCommand.focus(ref, () => gotConversationMessage(ConversationMessage.CompletedFocusLoadedRemark()), { preventScroll: true }),
    HtmlCommand.scrollIntoView(ref, () => gotConversationMessage(ConversationMessage.CompletedFocusLoadedRemark()), {
      behavior,
      block: 'start',
    }),
  )
}

const advanceRemarkArrival = (step: PullRequestDetailPanelStep, event: RemarkAdvanceEvent = { _tag: 'Other' }): PullRequestDetailPanelStep => {
  const current = step.model.remarkArrival
  if (current._tag !== 'Searching') {
    return step
  }
  let searching = current
  if (event._tag === 'ActivitySucceeded' && searching.pendingFailure !== undefined) {
    const { pendingFailure: _pending, ...rest } = searching
    searching = rest
    step = step.evolve({ remarkArrival: searching })
  }
  if (event._tag === 'ActivityFailed') {
    searching = { ...searching, pendingFailure: event.message }
    step = step.evolve({ remarkArrival: searching })
  }
  const { target } = step.model
  if (target === null) {
    return step
  }
  if (event._tag === 'ThreadRead' && remarkAnchorKind(searching.anchor) === 'line') {
    const message = event.message
    const failure = message._tag === 'FailedReadThreadComments' ? message.message : message.output._tag === 'Found' ? null : readFailureMessage(message.output)
    const activity = displayPullRequestActivity(step.model.activity)
    const thread = activity._tag === 'Found' ? activity.activity.threads.find(each => each.id === message.threadId) : undefined
    const nextCursor = thread === undefined ? null : threadCommentsOf(thread, step.model.review).nextCommentsCursor
    if (failure !== null) {
      if (thread !== undefined && nextCursor === message.cursor) {
        const key = threadCursorKey(message.threadId, message.cursor)
        const { threadId: _readingThread, ...rest } = searching
        searching = {
          ...rest,
          tried: searching.tried.includes(key) ? searching.tried : [...searching.tried, key],
          threadFailure: searching.threadFailure ?? { threadId: message.threadId, message: failure },
        }
        step = step.evolve({ remarkArrival: searching })
      }
    } else if (searching.threadId === message.threadId) {
      const { threadId: _readingThread, ...rest } = searching
      searching = rest
      step = step.evolve({ remarkArrival: searching })
    }
  }
  const detail = displayPullRequestDetail({ restored: step.model.restored, openedPullRequest: target, result: step.model.detail })
  const drawn = detail._tag === 'Found' && step.model.view === 'conversation'
  if (!drawn) {
    return step
  }
  if (!step.model.conversation.restored) {
    return step
  }
  if (step.model.conversation.choice.filters.events !== true && !step.model.timelineAnswered) {
    if (step.model.timeline.read._tag === 'Unread' && timelineReadAllowed(step.model)) {
      return rereadTimelineWhenShown(step, target, { force: false })
    }
    return step
  }
  const display = displayPullRequestActivity(step.model.activity)
  if (display._tag === 'Loading') {
    return step
  }
  if (display._tag === 'Failed') {
    if (step.model.activity.waiting) {
      return step
    }
    if (step.model.conversationLoad._tag === 'Loading') {
      return searching.reread === true ? step : step.evolve({ remarkArrival: { ...searching, reread: true } })
    }
    if (searching.pendingFailure !== undefined) {
      return arrivalNotice(step, { _tag: 'Failed', anchor: searching.anchor, message: searching.pendingFailure })
    }
    if (searching.reread !== true) {
      return startActivityRead(step.evolve({ remarkArrival: { ...searching, reread: true } }), target, { depth: step.model.activityDepth })
    }
    return arrivalNotice(step, { _tag: 'Failed', anchor: searching.anchor, message: display.message })
  }
  const action = nextRemarkSearchAction({
    activity: display.activity,
    review: step.model.review,
    anchor: searching.anchor,
    depth: step.model.activityDepth,
    activityLoading: step.model.conversationLoad._tag === 'Loading',
    tried: searching.tried,
    threadFailure: searching.threadFailure,
  })
  if (action._tag === 'Found') {
    return focusArrivedRemark(step, action.target, searching.anchor)
  }
  if (action._tag === 'NoText') {
    return arrivalNotice(step, { _tag: 'NoText', anchor: searching.anchor })
  }
  if (searching.pendingFailure !== undefined) {
    return step.model.conversationLoad._tag === 'Loading'
      ? step
      : arrivalNotice(step, { _tag: 'Failed', anchor: searching.anchor, message: searching.pendingFailure })
  }
  if (step.model.activity.waiting) {
    return step
  }
  return Match.valueTags(action, {
    ReadDeeper: () => {
      const depth = step.model.activityDepth + 1
      const loading = step.evolve({ conversationLoad: { _tag: 'Loading', depth }, remarkArrival: searching })
      return startActivityRead(loading, target, { depth, markWaiting: false })
    },
    ReadThread: action => {
      const tried = [...searching.tried, threadCursorKey(action.threadId, action.cursor)]
      const withState = step.evolve({
        remarkArrival: { ...searching, threadId: action.threadId, tried },
      })
      const reviewed = reviewAfter(
        withState.model.review,
        ReviewMessage.ClickedMoreThreadComments({ threadId: action.threadId, cursor: action.cursor }),
        reviewFactsOf(withState.model),
      )
      return reviewStepped(withState, reviewed, target)
    },
    Wait: () => {
      return step
    },
    NotFound: () => {
      if (searching.reread !== true) {
        const rereading = step.evolve({ remarkArrival: { ...searching, reread: true } })
        return step.model.conversationLoad._tag === 'Loading' ? rereading : startActivityRead(rereading, target, { depth: step.model.activityDepth })
      }
      return step.model.conversationLoad._tag === 'Loading' ? step : arrivalNotice(step, { _tag: 'NotFound', anchor: searching.anchor })
    },
    Failed: action => {
      return arrivalNotice(step, { _tag: 'Failed', anchor: searching.anchor, message: action.message })
    },
  })
}

const clickedRemarkLink = ($: PullRequestDetailPanelUpdate, address: string): PullRequestDetailPanelStep => {
  const { target } = $.model
  if (target === null) {
    return $.evolve({})
  }
  const link = parsePullRequestRemarkLink(address)
  if (link === null) {
    return $.evolve({})
  }
  if (!samePullRequestTarget(link.target, target)) {
    const cleared = $.model.remarkArrival._tag === 'Searching' ? $.evolve({ remarkArrival: initialRemarkArrival }) : $.evolve({})
    return cleared.emit(
      IslandEvents.OpenPanel({
        kind: PULL_REQUEST_PANEL_KIND,
        params: writePullRequestPanelParams(link.target, link.remark),
        beside: true,
        besideSameKind: true,
      }),
    )
  }
  if (link.remark === null) {
    return $.evolve({})
  }
  const entered = $.model.view === 'conversation' ? $.evolve({}) : enterConversationForRemark($)
  return advanceRemarkArrival(
    entered.evolve({
      remarkArrival: { _tag: 'Searching', anchor: link.remark, tried: [] },
    }),
  )
}

const descriptionAfterRead = (
  result: PullRequestDetailPanelModel | PullRequestDetailPanelStep,
  page: PullRequestDetailPage,
): PullRequestDetailPanelModel | PullRequestDetailPanelStep => {
  if (page.answer._tag !== 'Found') {
    return result
  }
  const model = 'evolve' in result ? result.model : result
  const { target } = model
  if (target === null) {
    return result
  }
  const key = pullRequestTargetKey(target)
  const description = descriptionAfterDetailRead(model.description, key, model.detailReadSeq, page.answer.detail.body)
  if (description === model.description) {
    return result
  }
  return 'evolve' in result ? result.evolve({ description }) : { ...result, description }
}

const descriptionWriteCommand = (pullRequest: PullRequestTarget, write: { readonly id: number; readonly body: string; readonly expectedBody: string }) =>
  EditPullRequestDescription.make({
    pullRequest,
    writeId: write.id,
    body: write.body,
    expectedBody: write.expectedBody,
  })

const focusDescriptionField = (step: PullRequestDetailPanelStep, key: string): PullRequestDetailPanelStep =>
  step.run(HtmlCommand.focus(ReviewFieldRef.at(descriptionFieldKey(key)), () => gotDescriptionMessage(DescriptionMessage.CompletedFocus())))

const focusDescriptionWriting = (
  step: PullRequestDetailPanelStep,
  key: string,
  focus: 'field' | { readonly tab: 'write' | 'preview' } | null,
): PullRequestDetailPanelStep => {
  if (focus === null) {
    return step
  }
  if (focus === 'field') {
    return focusDescriptionField(step, key)
  }
  return step.run(HtmlCommand.focus(writingTabRefAt(descriptionFieldOf(key), focus.tab), () => gotDescriptionMessage(DescriptionMessage.CompletedFocus())))
}

const focusDescriptionPencil = (step: PullRequestDetailPanelStep, panelKey: string): PullRequestDetailPanelStep =>
  step.run(FocusDescriptionEditIfFree.make({ panelKey }).pipe(Command.map(() => gotDescriptionMessage(DescriptionMessage.CompletedFocus()))))

const runDescriptionAsks = (step: PullRequestDetailPanelStep, target: PullRequestTarget, asks: ReadonlyArray<WritingAsk>): PullRequestDetailPanelStep => {
  let next = step
  for (const ask of asks) {
    Match.valueTags(ask, {
      WaitWritingCompletion: ask => {
        next = next.run(WaitWritingCompletion.make({ fieldKey: ask.fieldKey, request: ask.request }))
      },
      FindWritingCompletion: ask => {
        next = next.run(FindWritingCompletion.make({ pullRequest: target, fieldKey: ask.fieldKey, request: ask.request }))
      },
      ReadWritingCaret: ask => {
        next = next.run(ReadWritingCaret.make({ fieldKey: ask.fieldKey, localPeople: [...ask.localPeople] }))
      },
      InsertWritingCompletion: ask => {
        next = next.run(
          InsertWritingCompletion.make({
            fieldKey: ask.fieldKey,
            start: ask.start,
            end: ask.end,
            replacement: ask.replacement,
            expected: ask.expected,
            ...(ask.composing === true ? { composing: true } : null),
          }),
        )
      },
    })
  }
  return next
}

const descriptionReviewMessageReceived = ($: PullRequestDetailPanelUpdate, message: ReviewMessage): PullRequestDetailPanelStep | null => {
  const key = descriptionKeyOfReviewMessage(message)
  if (key === null) {
    return null
  }
  const { target } = $.model
  if (target === null || pullRequestTargetKey(target) !== key) {
    return $.evolve({})
  }
  const beforeEditor = descriptionEditorOf($.model.description, key) !== null
  const result = descriptionWritingMessage($.model.description, key, message)
  let step: PullRequestDetailPanelStep = $.evolve({ description: result.state })
  if (result.start !== null) {
    step = step.run(descriptionWriteCommand(target, result.start))
  }
  step = runDescriptionAsks(step, target, result.asks)
  step = focusDescriptionWriting(step, key, result.focus)
  if (beforeEditor && descriptionEditorOf(result.state, key) === null) {
    step = focusDescriptionPencil(step, key)
  }
  return step
}

const descriptionMessageReceived = ($: PullRequestDetailPanelUpdate, message: DescriptionMessage): PullRequestDetailPanelStep => {
  const { target } = $.model
  if (message._tag === 'SucceededEdit' || message._tag === 'FailedEdit') {
    const key = pullRequestTargetKey(message.pullRequest)
    const beforeEditor = descriptionEditorOf($.model.description, key) !== null
    const wasWaiting = descriptionWaitingOf($.model.description, key)
    const next = settleDescriptionEdit($.model.description, message, $.model.detailReadSeq)
    if (next.state === $.model.description && next.start === null) {
      return $.evolve({})
    }
    let step: PullRequestDetailPanelStep = $.evolve({ description: next.state })
    if (next.start !== null) {
      step = step.run(descriptionWriteCommand(message.pullRequest, next.start))
    }
    if (beforeEditor && descriptionEditorOf(next.state, key) === null && target !== null && pullRequestTargetKey(target) === key) {
      step = focusDescriptionPencil(step, key)
    }
    if (wasWaiting && !descriptionWaitingOf(next.state, key) && target !== null && pullRequestTargetKey(target) === key) {
      step = step.evolve({ detail: readingAnswer, detailReadSeq: step.model.detailReadSeq + 1 }).run(ReadPullRequestDetail.make({ pullRequest: target }))
    }
    return step
  }
  if (message._tag === 'CompletedFocus') {
    return $.evolve({})
  }
  if (target === null || !samePullRequestTarget(target, message.pullRequest)) {
    return $.evolve({})
  }
  const key = pullRequestTargetKey(target)
  const detail = foundDetailOf(latestValueOf($.model.detail))
  return Match.valueTags(message, {
    ClickedEdit: () => {
      if (detail === null || !detail.viewerMayEdit) {
        return $.evolve({})
      }
      const body = descriptionBodyOf(detail.body, $.model.description, key)
      const expectedBody = descriptionHostBodyOf(detail.body, $.model.description, key)
      const next = openDescriptionEditor($.model.description, key, body, expectedBody)
      if (next === $.model.description) {
        return $.evolve({})
      }
      return focusDescriptionField($.evolve({ description: next }), key)
    },
    Submitted: () => {
      const beforeEditor = descriptionEditorOf($.model.description, key) !== null
      const next = submitDescriptionEdit($.model.description, key)
      if (next.state === $.model.description && next.start === null) {
        return $.evolve({})
      }
      let step: PullRequestDetailPanelStep = $.evolve({ description: next.state })
      if (next.start !== null) {
        step = step.run(descriptionWriteCommand(target, next.start))
      }
      if (beforeEditor && descriptionEditorOf(next.state, key) === null) {
        step = focusDescriptionPencil(step, key)
      }
      return step
    },
    Cancelled: () => {
      const beforeEditor = descriptionEditorOf($.model.description, key) !== null
      const next = cancelDescriptionEdit($.model.description, key)
      if (next === $.model.description) {
        return $.evolve({})
      }
      const step: PullRequestDetailPanelStep = $.evolve({ description: next })
      return beforeEditor && descriptionEditorOf(next, key) === null ? focusDescriptionPencil(step, key) : step
    },
    ClickedTask: message => {
      if (detail === null || !detail.viewerMayEdit) {
        return $.evolve({})
      }
      const next = clickedDescriptionTask($.model.description, key, detail.body, true, message.markerOffset, message.checked)
      if (next.state === $.model.description && next.start === null) {
        return $.evolve({})
      }
      const step: PullRequestDetailPanelStep = $.evolve({ description: next.state })
      return next.start === null ? step : step.run(descriptionWriteCommand(target, next.start))
    },
  })
}

const gotReviewMessage = PullRequestDetailPanelDef.update('GotReviewMessage', ($, { message }) => {
  const { target } = $.model
  if (target === null || (message._tag === 'RestoredDrafts' && !answerConcernsTarget(target, message.pullRequest))) {
    return $.model
  }
  if (message._tag === 'ClickedCloseReopen' && $.model.action.running !== null) {
    return $.model
  }
  const known = $.model.newestHead
  const facts = reviewFactsOf($.model)
  const refusal = message._tag === 'SucceededWriteReview' && message.output._tag === 'HeadMoved' && hasCommit(message.output.headSha) ? message.output : null
  const moved = refusal !== null && !refusalNamesLoadedCommit(refusal, loadedHeadShaOf(facts)) ? refusal.headSha : null
  const newestHead = moved !== null ? movedHeadOf(known, moved) : known
  const heldHead = moved ?? $.model.heldHead
  const touched = touchedRemarkIdsOf(message, $.model.review)
  const reactors = message._tag === 'PickedReaction' ? reactorsAfter($.model.reactors, ReactorMessage.PressedReaction(), {}).state : $.model.reactors
  const stepped = settleQuickApprovalIn(reviewStepped($.evolve({ newestHead, heldHead, reactors }), reviewAfter($.model.review, message, facts), target))
  const signaturesChanged = stepped.model.activity !== $.model.activity || stepped.model.review.laterComments !== $.model.review.laterComments
  const settled = signaturesChanged
    ? stepped.evolve({
        reactors: reactorsAfter(stepped.model.reactors, ReactorMessage.ReactionsChanged(), reactorSignaturesOf(stepped.model)).state,
      })
    : stepped
  const withTouched = touched.reduce(
    (step, remarkId) => step.evolve({ conversation: conversationTransition(step.model.conversation, ConversationMessage.TouchedRemark({ remarkId })) }),
    settled,
  )
  if (message._tag === 'SucceededReadThreadComments' || message._tag === 'FailedReadThreadComments') {
    return advanceRemarkArrival(withTouched, { _tag: 'ThreadRead', message })
  }
  return withTouched
})

const clickedConversationLoadMore = ($: PullRequestDetailPanelUpdate): PullRequestDetailPanelStep => {
  const { target, activity, activityDepth, conversationLoad } = $.model
  const page = latestValueOf(activity)
  if (
    target === null ||
    conversationLoad._tag === 'Loading' ||
    page?.answer._tag !== 'Found' ||
    !conversationCanLoadMore(page.answer.activity, activityDepth)
  ) {
    return $.evolve({})
  }
  const depth = activityDepth + 1
  const loading = $.evolve({ conversationLoad: { _tag: 'Loading', depth } })
  const ready = conversationLoad._tag === 'Failed' ? restartFailedRemarkArrival(loading) : loading
  return startActivityRead(ready, target, { depth, markWaiting: false })
}

const activityDeeperFailed = (
  $: PullRequestDetailPanelUpdate,
  target: PullRequestTarget | null,
  wantedDepth: number,
  message: string,
): PullRequestDetailPanelStep => {
  const lostReread = $.model.activity.waiting
  const failed = settleQuickApprovalIn($.evolve({ conversationLoad: { _tag: 'Failed', depth: wantedDepth, message } }))
  return lostReread && target !== null ? startActivityRead(failed, target) : failed
}

const reactorSignaturesOfActivity = (activity: PullRequestActivity, review: PullRequestReviewState): Readonly<Record<string, string>> =>
  reactionSignaturesOf(
    activity,
    activity.threads.flatMap(thread => threadCommentsOf(thread, review).comments),
  )

const reactorSignaturesOf = (model: Pick<PullRequestDetailPanelModel, 'activity' | 'review'>): Readonly<Record<string, string>> => {
  const page = latestValueOf(model.activity)
  return page?.answer._tag === 'Found' ? reactorSignaturesOfActivity(page.answer.activity, model.review) : {}
}

const labelsMessageReceived = PullRequestDetailPanelDef.update('GotLabelsMessage', ($, { message }: { readonly message: LabelMessage }) => {
  const { target } = $.model
  const detail = foundDetailOf(latestValueOf($.model.detail))
  const writeAnswer = message._tag === 'SucceededChangeLabels' || message._tag === 'FailedChangeLabels'
  if (target === null || (detail === null && !writeAnswer)) {
    return $.model
  }
  const stepped = labelsAfter($.model.labels, message, { pullRequest: target, labels: detail?.labels ?? [] })
  let next: PullRequestDetailPanelStep = $.evolve({ labels: stepped.state })
  if (stepped.readCandidates) {
    next = next.run(ReadPullRequestLabelCandidates.make({ pullRequest: target }))
  }
  if (stepped.change !== null && stepped.writeId !== null) {
    next = next.run(ChangePullRequestLabels.make({ pullRequest: target, writeId: stepped.writeId, ...stepped.change }))
  }
  if (
    (message._tag === 'SucceededChangeLabels' || message._tag === 'FailedChangeLabels') &&
    target !== null &&
    samePullRequestTarget(message.pullRequest, target)
  ) {
    next = readPullRequestAgain(next, target)
  }
  return next
})

const reactorMessageReceived = PullRequestDetailPanelDef.update('GotReactorMessage', ($, { message }) => {
  const { target } = $.model
  if (target === null) {
    return $.model
  }
  const stepped = reactorsAfter($.model.reactors, message, reactorSignaturesOf($.model), target)
  let next: PullRequestDetailPanelStep = $.evolve({ reactors: stepped.state })
  for (const read of stepped.reads) {
    next = next.run(ReadPullRequestReactors.make({ pullRequest: target, subjectId: read.subjectId, signature: read.signature }))
  }
  return next
})

const titleEditMessageReceived = PullRequestDetailPanelDef.update('GotTitleEditMessage', ($, { message }) => {
  const { target } = $.model
  const found = foundDetailOf(latestValueOf($.model.detail))
  const panelKey = target === null ? null : pullRequestTargetKey(target)
  const focusPencil = (step: PullRequestDetailPanelStep) =>
    panelKey === null ? step : step.run(HtmlCommand.focus(TitleEditButtonRef.at(panelKey), () => gotTitleEditMessage(TitleEditMessage.FocusSettled())))
  const focusInput = (step: PullRequestDetailPanelStep) =>
    panelKey === null ? step : step.run(HtmlCommand.focus(TitleEditInputRef.at(panelKey), () => gotTitleEditMessage(TitleEditMessage.FocusSettled())))
  const settledStep = (request: { readonly pullRequest: PullRequestTarget; readonly expectedTitle: string }, settlement: TitleSaveSettlement) => {
    if (target === null || !samePullRequestTarget(target, request.pullRequest) || settlement.outcome === 'stale') {
      return $.model
    }
    const shown = shownTitleOf(settlement.state, found?.title ?? request.expectedTitle)
    const tabTitle = titleTabOf(found?.number ?? request.pullRequest.number, shown)
    const step = $.evolve({ titleEdit: settlement.state })
    const settled =
      settlement.outcome === 'saved'
        ? step.evolve({ detail: readingAnswer, detailReadSeq: step.model.detailReadSeq + 1 }).run(ReadPullRequestDetail.make({ pullRequest: target }))
        : settlement.outcome === 'failed' || settlement.outcome === 'changed'
          ? step.run(
              FocusTitleInputIfFree.make({ panelKey: pullRequestTargetKey(target) }).pipe(
                Command.map(() => gotTitleEditMessage(TitleEditMessage.FocusSettled())),
              ),
            )
          : step
    return tabTitle === $.model.tabTitle ? settled : settled.evolve({ tabTitle }).emit(IslandEvents.TitleChanged({ title: tabTitle }))
  }
  return Match.valueTags(message, {
    ClickedEdit: () => {
      if (target === null || found === null || !found.viewerMayEdit || $.model.titleEdit.editor !== null) {
        return $.model
      }
      const title = shownTitleOf($.model.titleEdit, found.title)
      return focusInput($.evolve({ titleEdit: beginTitleEdit($.model.titleEdit, title) }))
    },
    TypedTitle: message => {
      return $.evolve({ titleEdit: typeTitle($.model.titleEdit, message.text) })
    },
    ClickedCancel: () => {
      if ($.model.titleEdit.editor === null) {
        return $.model
      }
      return focusPencil($.evolve({ titleEdit: cancelTitleEdit($.model.titleEdit) }))
    },
    ClickedSave: () => {
      if (target === null) {
        return $.model
      }
      const saved = titleSaveOf($.model.titleEdit, target)
      if (saved.request === null) {
        return saved.state === $.model.titleEdit ? $.model : focusPencil($.evolve({ titleEdit: saved.state }))
      }
      const tabTitle = titleTabOf(found?.number ?? target.number, saved.request.title)
      const step = $.evolve({ titleEdit: saved.state }).run(EditPullRequestTitle.make({ ...saved.request }))
      const focused = focusPencil(step)
      return tabTitle === $.model.tabTitle ? focused : focused.evolve({ tabTitle }).emit(IslandEvents.TitleChanged({ title: tabTitle }))
    },
    SucceededSave: message => {
      return settledStep(message.request, settleTitleSaveOutput($.model.titleEdit, message.request, message.output, $.model.detailReadSeq))
    },
    FailedSave: message => {
      return settledStep(message.request, settleTitleSaveFailure($.model.titleEdit, message.request, message.message))
    },
    FocusSettled: () => {
      return $.model
    },
  })
})

const runActionFromMenu = ($: PullRequestDetailPanelUpdate, actionsMenu: PullRequestActionsMenuState, action: PullRequestAction) => {
  const { target } = $.model
  const { armedHeadSha, confirmMethod } = $.model.autoMerge
  const autoMerge = clearAutoMergeArmedHead($.model.autoMerge)
  if (target === null || runningActionFor($.model.runningActions, target) !== null || closeReopenIsRunning($.model.review.closeReopen)) {
    return $.evolve({ actionsMenu, autoMerge })
  }
  const read = actionFactsOf($.model)
  if (read === null) {
    return $.evolve({ actionsMenu, autoMerge })
  }
  if (action._tag === 'enable-auto-merge' && (armedHeadSha === null || confirmMethod === null)) {
    return $.evolve({ actionsMenu, autoMerge })
  }
  const pinned =
    action._tag === 'enable-auto-merge' && armedHeadSha !== null && confirmMethod !== null
      ? PullRequestAction.cases['enable-auto-merge'].make({ method: confirmMethod, expectedHeadSha: armedHeadSha })
      : action
  if (!menuEntriesOf($.model).some(row => row._tag === 'Entry' && row.choice._tag === 'Run' && samePullRequestAction(row.choice.action, pinned))) {
    return $.evolve({ actionsMenu, autoMerge })
  }
  return $.evolve({
    actionsMenu,
    autoMerge,
    action: startedPullRequestAction(pinned),
    runningActions: rememberRunningAction($.model.runningActions, target, pinned),
  }).run(RunPullRequestAction.make({ pullRequest: target, action: pinned }))
}

const openMergeWindowFromMenu = ($: PullRequestDetailPanelUpdate, actionsMenu: PullRequestActionsMenuState) => {
  const read = actionFactsOf($.model)
  const { target } = $.model
  const autoMerge = clearAutoMergeArmedHead($.model.autoMerge)
  if (read === null || target === null || runningActionFor($.model.runningActions, target) !== null || closeReopenIsRunning($.model.review.closeReopen)) {
    return $.evolve({ actionsMenu, autoMerge })
  }
  const { detail } = read.found
  const methods = read.facts.permitted.mergeMethods
  const method = resolveAutoMergeMethod(methods, detail.merge.defaultMergeMethod, $.model.autoMerge.selectedMethod, detail.autoMerge?.method ?? null)
  if (
    !read.facts.permitted.actions.includes('merge') ||
    detail.state !== 'open' ||
    detail.isDraft ||
    isConflicting(detail) ||
    detail.headSha === '' ||
    method === null
  ) {
    return $.evolve({ actionsMenu, autoMerge })
  }
  const dialog = openedMergeDialog({
    pullRequest: target,
    number: detail.number,
    title: detail.title,
    baseBranch: detail.baseBranch,
    headBranch: headBranchLabelOf(detail),
    headSha: detail.headSha,
    methods,
    defaultMethod: method,
  })
  return dialog === null
    ? $.evolve({ actionsMenu, autoMerge })
    : $.evolve({
        actionsMenu,
        autoMerge,
        mergeDialog: dialog,
        action: idlePullRequestActionState,
        review: cancelQuickApprovalArmed($.model.review),
      })
}

const askDeleteBranchFromMenu = ($: PullRequestDetailPanelUpdate, actionsMenu: PullRequestActionsMenuState) => {
  const read = actionFactsOf($.model)
  const { target } = $.model
  const autoMerge = clearAutoMergeArmedHead($.model.autoMerge)
  if (
    read === null ||
    target === null ||
    runningActionFor($.model.runningActions, target) !== null ||
    closeReopenIsRunning($.model.review.closeReopen) ||
    !menuEntriesOf($.model).some(row => row._tag === 'Entry' && row.id === DELETE_BRANCH_ENTRY_ID)
  ) {
    return $.evolve({ actionsMenu, autoMerge })
  }
  const dialog = openedDeleteBranchDialog(read.found.detail, target)
  return dialog === null
    ? $.evolve({ actionsMenu, autoMerge })
    : $.evolve({
        actionsMenu,
        autoMerge,
        deleteBranchDialog: dialog,
        returnFocusAfterDeleteBranch: false,
        review: cancelQuickApprovalArmed($.model.review),
      })
}

const clearFailedEnableOutcome = (action: PullRequestActionState): PullRequestActionState =>
  action.outcome?._tag === 'Failed' && action.lastAction?._tag === 'enable-auto-merge' ? { ...action, outcome: null } : action

const selectMergeMethodFromMenu = ($: PullRequestDetailPanelUpdate, actionsMenu: PullRequestActionsMenuState, method: MergeMethod) => {
  const read = actionFactsOf($.model)
  const { target } = $.model
  const autoMerge = clearAutoMergeArmedHead($.model.autoMerge)
  if (read === null || target === null || runningActionFor($.model.runningActions, target) !== null || !read.facts.permitted.mergeMethods.includes(method)) {
    return $.evolve({ actionsMenu, autoMerge })
  }
  const action = method !== read.facts.autoMerge.enableMethod ? clearFailedEnableOutcome($.model.action) : $.model.action
  return $.evolve({
    actionsMenu,
    autoMerge: { ...autoMerge, selectedMethod: method },
    ...(action === $.model.action ? null : { action }),
  })
}

const handleMenuChoice = ($: PullRequestDetailPanelUpdate, actionsMenu: PullRequestActionsMenuState, choice: PullRequestActionsMenuChoice) => {
  return Match.valueTags(choice, {
    Run: choice => {
      return runActionFromMenu($, actionsMenu, choice.action)
    },
    OpenMergeWindow: () => {
      return openMergeWindowFromMenu($, actionsMenu)
    },
    AskDeleteBranch: () => {
      return askDeleteBranchFromMenu($, actionsMenu)
    },
    SelectMergeMethod: choice => {
      return selectMergeMethodFromMenu($, actionsMenu, choice.method)
    },
  })
}

const gotPullRequestActionsMenu = PullRequestDetailPanelDef.update('GotPullRequestActionsMenuMessage', ($, { message }) => {
  const { target, actionsMenu } = $.model
  if (target === null) {
    return $.model
  }
  const transition = pullRequestActionsMenuTransition(actionsMenu, pullRequestTargetKey(target), message)
  const detailPage = latestValueOf($.model.detail)
  const detail = foundDetailOf(detailPage)
  const armedMethod =
    detailPage?.answer._tag === 'Found'
      ? autoMergeMethodInForce(detailPage.answer.detail, detailPage.answer.capabilities, $.model.autoMerge.selectedMethod)
      : null
  const autoMerge =
    message._tag === 'Armed'
      ? autoMergeAfterConfirm($.model.autoMerge, message.actionId, detail?.headSha ?? '', armedMethod)
      : transition.chosen === null && transition.state.confirm === null
        ? clearAutoMergeArmedHead($.model.autoMerge)
        : $.model.autoMerge
  if (transition.chosen === null) {
    if (transition.state === actionsMenu && autoMerge === $.model.autoMerge) {
      return $.model
    }
    return $.evolve({ actionsMenu: transition.state, autoMerge })
  }
  return handleMenuChoice($, transition.state, transition.chosen)
})

const deleteBranchMessageReceived = PullRequestDetailPanelDef.update('GotDeleteBranchMessage', ($, { message }) => {
  const dialog = $.model.deleteBranchDialog
  const { target } = $.model
  if (dialog === null) {
    return $.model
  }
  return Match.valueTags(message, {
    Cancelled: () => {
      return $.evolve({ deleteBranchDialog: null, returnFocusAfterDeleteBranch: false })
    },
    Confirmed: () => {
      if (
        target === null ||
        !samePullRequestTarget(target, dialog.pullRequest) ||
        runningActionFor($.model.runningActions, target) !== null ||
        closeReopenIsRunning($.model.review.closeReopen)
      ) {
        return $.model
      }
      const action = deleteBranchActionOfDialog(dialog)
      return $.evolve({
        deleteBranchDialog: null,
        returnFocusAfterDeleteBranch: true,
        action: startedPullRequestAction(action),
        runningActions: rememberRunningAction($.model.runningActions, target, action),
      }).run(RunPullRequestAction.make({ pullRequest: dialog.pullRequest, action }))
    },
  })
})

const autoMergeMessageReceived = PullRequestDetailPanelDef.update('GotAutoMergeMessage', ($, { message }) => {
  return Match.valueTags(message, {
    SelectedMethod: message => {
      const read = actionFactsOf($.model)
      if (read === null || !read.facts.permitted.mergeMethods.includes(message.method)) {
        return $.model
      }
      const selected = { ...$.model.autoMerge, selectedMethod: message.method }
      const method = autoMergeMethodInForce(read.found.detail, read.found.capabilities, message.method)
      if (method === read.facts.autoMerge.enableMethod) {
        return $.evolve({ autoMerge: selected })
      }
      const confirm = clearEnableAutoMergeConfirm($.model.actionsMenu.confirm, true)
      const action = clearFailedEnableOutcome($.model.action)
      return $.evolve({
        autoMerge: clearAutoMergeArmedHead(selected),
        action,
        ...(confirm === $.model.actionsMenu.confirm ? null : { actionsMenu: { ...$.model.actionsMenu, confirm } }),
      })
    },
    PressedEnableAutoMerge: () => {
      return pressedEnableAutoMerge($)
    },
    Disarmed: () => {
      return $.evolve({
        autoMerge: clearAutoMergeArmedHead($.model.autoMerge),
        actionsMenu: $.model.actionsMenu.confirm === null ? $.model.actionsMenu : { ...$.model.actionsMenu, confirm: null },
      })
    },
  })
})
const finishActivityArrival = (step: PullRequestDetailPanelStep): PullRequestDetailPanelStep => advanceRemarkArrival(step, { _tag: 'ActivitySucceeded' })
const activityRead = PullRequestDetailPanelDef.update('SucceededReadPullRequestActivity', ($, { page, depth }) => {
  const wantedDepth = depth ?? 1
  if (wantedDepth < $.model.activityDepth) {
    return $.model
  }
  const { target, review } = $.model
  const { answer } = page
  const deeper = wantedDepth > $.model.activityDepth
  if (answer._tag !== 'Found') {
    const message = readFailureMessage(answer)
    const normal = deeper
      ? activityDeeperFailed($, target, wantedDepth, message)
      : settleQuickApprovalIn(
          latestValueOf($.model.activity)?.answer._tag === 'Found'
            ? $.evolve({
                activity: current => failedWith(current, new PullRequestActivityUnreadable({ message })),
              })
            : $.evolve({ activity: answeredWith(page) }),
        )
    return advanceRemarkArrival(normal, { _tag: 'ActivityFailed', message })
  }
  const oldPage = latestValueOf($.model.activity)
  const oldActivity = oldPage?.answer._tag === 'Found' ? oldPage.answer.activity : null
  const heard = newestHeadAfter($.model, answer.activity.headSha, answer.fetchedAt)
  const kept = answer.activity.reviewsTruncated ? review : clearAcceptedReview(review)
  const cleared = { ...kept, approvalSettledElsewhere: false }
  const afterRead = afterActivityRead(cleared, answer.activity)
  const reactors = reactorsAfter($.model.reactors, ReactorMessage.ReactionsChanged(), reactorSignaturesOfActivity(answer.activity, afterRead.review)).state
  const answered = $.evolve({
    activity: answeredWith(page),
    ...heard,
    review: cleared,
    reactors,
    ...(deeper ? { activityDepth: wantedDepth, conversationLoad: initialConversationLoadState } : null),
  })
  const settled = settleQuickApprovalIn(target === null ? answered : reviewStepped(answered, afterRead, target))
  const searchingArrival = settled.model.remarkArrival._tag === 'Searching'
  if (!deeper || target === null || oldActivity === null) {
    return finishActivityArrival(settled)
  }
  if (!conversationCanLoadMore(oldActivity, $.model.activityDepth)) {
    return finishActivityArrival(settled)
  }
  const panelKey = pullRequestTargetKey(target)
  if (conversationCanLoadMore(answer.activity, wantedDepth)) {
    return finishActivityArrival(
      !searchingArrival && panelLoadMoreHasFocus(panelKey)
        ? settled.run(
            HtmlCommand.focus(ConversationLoadMoreButtonRef, () => gotConversationMessage(ConversationMessage.CompletedFocusLoadedRemark()), {
              preventScroll: true,
            }),
          )
        : settled,
    )
  }
  const detail = foundDetailOf(latestValueOf(settled.model.detail))
  const handoffView =
    detail !== null && detail.state === 'open'
      ? handoffViewOf(settled.model.handoff, handoffTargetsOf(settled.model.linkedThreads), settled.model.threadStart.starting)
      : null
  const focus = conversationFocusAfterLoad({
    oldActivity,
    newActivity: answer.activity,
    order: settled.model.conversation.choice.order,
    filters: settled.model.conversation.choice.filters,
    showAll: settled.model.conversation.showAll,
    revealed: settled.model.conversation.revealed,
    touchedHere: settled.model.conversation.touchedHere,
    review: settled.model.review,
    handoffView,
  })
  if (searchingArrival || focus === null || !loadedRemarkFocusIsFree(panelKey)) {
    return finishActivityArrival(settled)
  }
  const ref = focus._tag === 'Remark' ? ConversationRemarkRef.at(focus.id) : ConversationHiddenLineRef
  return finishActivityArrival(settled.run(HtmlCommand.focus(ref, () => gotConversationMessage(ConversationMessage.CompletedFocusLoadedRemark()))))
})

const clickedStartThread = PullRequestDetailPanelDef.update('ClickedStartThread', $ => {
  const read = actionFactsOf($.model)
  const { target } = $.model
  return read === null || target === null || $.model.threadStart.starting || $.model.handoff.running !== null || read.found.detail.state !== 'open'
    ? $.model
    : $.evolve({ threadStart: { starting: true, problem: null } }).run(StartPullRequestThread.make({ pullRequest: target }))
})

const threadStartProblemOf = (output: Exclude<StartPullRequestThreadOutput, { readonly _tag: 'Started' }>): string => {
  return Match.valueTags(output, {
    SignInRequired: output => {
      return `${output.message} ${output.hint}`
    },
    ForgeRequestFailed: output => {
      return `${output.forgeName} could not be read: ${output.message}`
    },
    NoCheckout: output => {
      return output.message
    },
    StartFailed: output => {
      return output.message
    },
    NotFound: output => {
      return output.message
    },
    UnsupportedHost: output => {
      return output.message
    },
  })
}

const threadLinkFailureProblem = (linkFailure: string): string => `The thread started, but is not linked to this pull request: ${linkFailure}`

const succeededStartThread = PullRequestDetailPanelDef.update('SucceededStartPullRequestThread', ($, { pullRequest, prompt, output }) => {
  const { model } = $
  if (!answerConcernsTarget(model.target, pullRequest)) {
    if (output._tag !== 'Started') {
      return $.model
    }
    return $.evolve({}).emit(
      ...(prompt === undefined
        ? [IslandEvents.RunCommand({ command: THREAD_OPEN_PAGE_COMMAND, input: { threadId: output.threadId, title: output.title } })]
        : threadHandoffEvents({ threadId: output.threadId, threadTitle: output.title, prompt })),
    )
  }
  const running = model.handoff.running
  if (running !== null && running._tag === 'Starting') {
    const nextHandoff = { ...model.handoff, running: null, problem: null }
    if (output._tag !== 'Started') {
      return $.evolve({
        handoff: { ...nextHandoff, problem: { subject: running.subject, kind: { _tag: 'StartFailed' }, message: threadStartProblemOf(output) } },
      })
    }
    const started = $.evolve({
      handoff: nextHandoff,
      threadStart: { starting: false, problem: output.linkFailure === null ? null : threadLinkFailureProblem(output.linkFailure) },
      review: review => ({
        ...review,
        handedOff: { subject: running.subject, threadTitle: output.title, unread: running.unread, cut: running.cut, ...remarksOf(running) },
      }),
    })
    const { target } = model
    const reread = target === null ? started : started.evolve({ linkedThreads: readingAnswer }).run(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
    return reread.emit(...threadHandoffEvents({ threadId: output.threadId, threadTitle: output.title, prompt: running.prompt }))
  }
  if (output._tag !== 'Started') {
    return $.evolve({ threadStart: { starting: false, problem: threadStartProblemOf(output) } })
  }
  const started = $.evolve({
    threadStart: {
      starting: false,
      problem: output.linkFailure === null ? null : threadLinkFailureProblem(output.linkFailure),
    },
  })
  const { target } = model
  const reread = target === null ? started : started.evolve({ linkedThreads: readingAnswer }).run(ReadPullRequestLinkedThreads.make({ pullRequest: target }))
  return reread.emit(
    ...(prompt === undefined
      ? [IslandEvents.RunCommand({ command: THREAD_OPEN_PAGE_COMMAND, input: { threadId: output.threadId, title: output.title } })]
      : threadHandoffEvents({ threadId: output.threadId, threadTitle: output.title, prompt })),
  )
})

const failedStartThread = PullRequestDetailPanelDef.update('FailedStartPullRequestThread', ($, { pullRequest, message }) => {
  const { model } = $
  if (!answerConcernsTarget(model.target, pullRequest)) {
    return $.model
  }
  const running = model.handoff.running
  if (running !== null && running._tag === 'Starting') {
    return $.evolve({
      handoff: { ...model.handoff, running: null, problem: { subject: running.subject, kind: { _tag: 'StartFailed' }, message } },
    })
  }
  return $.evolve({ threadStart: { starting: false, problem: message } })
})

const afterDelay = <Msg>(millis: number, message: Msg) =>
  Stream.callback<Msg>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => setTimeout(() => Queue.offerUnsafe(queue, message), millis)),
      timer => Effect.sync(() => clearTimeout(timer)),
    ),
  )

const PullRequestDetailPanelNoDeps = PullRequestDetailPanelDef.make({
  init: $ =>
    $.set({
      restored: false,
      target: null,
      tabTitle: null,
      titleEdit: initialTitleEditState,
      view: 'summary',
      commits: initialCommitsState,
      filePages: initialFilePagesState,
      conversation: initialConversationState,
      conversationLoad: initialConversationLoadState,
      remarkArrival: initialRemarkArrival,
      remarkMarkSeq: 0,
      activityDepth: 1,
      chosenLines: initialChosenLinesState,
      fileFolds: {},
      fileTree: initialFileTreeState,
      fileTones: {},
      diffSettings: defaultDiffSettings,
      diffAreaNarrow: false,
      diffOptionsOpen: false,
      revealedFiles: [],
      revealedWhitespace: [],
      viewedFiles: initialViewedFilesState,
      changedImages: initialChangedImagesState,
      patchExpansion: initialPatchExpansionState,
      loadedDiffs: initialLoadedDiffsState,
      refreshing: false,
      detailReadSeq: 0,
      detailReadAsked: false,
      refreshFailure: null,
      loadFailure: null,
      linkCopy: 'idle',
      action: idlePullRequestActionState,
      runningActions: initialRunningPullRequestActions,
      actionsMenu: initialPullRequestActionsMenuState,
      autoMerge: initialAutoMergeState,
      autoMergeOutcomeReadSeq: null,
      mergeDialog: null,
      deleteBranchDialog: null,
      returnFocusAfterDeleteBranch: false,
      threadStart: idleThreadStart,
      detail: notAskedAnswer,
      checks: notAskedAnswer,
      files: notAskedAnswer,
      filesBaseBranch: null,
      filesFirstReadCount: 0,
      loadingNewCommits: false,
      newestHead: null,
      heldHead: null,
      activity: notAskedAnswer,
      timeline: initialTimelineState,
      reactors: initialReactorsState,
      labels: initialLabelsState,
      timelineAnswered: false,
      review: initialReviewState,
      description: initialDescriptionEditState,
      linkedThreads: notAskedAnswer,
      handoff: idleHandoffState,
    }).run(ReadPullRequestPanelParams.make()),
  subscriptions: $ => {
    const { target, review } = $.model
    if (target === null) {
      return []
    }
    const key = pullRequestTargetKey(target)
    const checksEveryMillis = pullRequestChecksReadAgainMillis(latestValueOf($.model.checks))
    const armedOn = review.approvalArmedOn
    const choosingLines = review.choosingLines
    const confirm = $.model.actionsMenu.confirm
    const activeConfirm = inlineConfirmForScope(confirm, key)
    const confirmSubscriptions = inlineConfirmSubscriptions(confirm, key, {
      confirmable: active =>
        gotPullRequestActionsMenuMessage(PullRequestActionsMenuMessage.Confirmable({ scopeKey: active.scopeKey, actionId: active.actionId })),
      expired: active => gotPullRequestActionsMenuMessage(PullRequestActionsMenuMessage.Expired({ scopeKey: active.scopeKey, actionId: active.actionId })),
      disarmed: () => gotPullRequestActionsMenuMessage(PullRequestActionsMenuMessage.Disarmed()),
    })
    const quickApprovalSubscriptions =
      armedOn === null
        ? []
        : [
            ...(review.approvalConfirmable
              ? []
              : [
                  Subscription.make(QUICK_APPROVAL_GUARD_SUBSCRIPTION, [key, armedOn], () =>
                    afterDelay(CONFIRM_GUARD_MILLIS, reviewing(ReviewMessage.QuickApprovalCanConfirm({ commit: armedOn }))),
                  ),
                ]),
            Subscription.make(QUICK_APPROVAL_EXPIRED_SUBSCRIPTION, [key, armedOn], () =>
              afterDelay(QUICK_APPROVAL_CONFIRM_MILLIS, reviewing(ReviewMessage.QuickApprovalExpired({ commit: armedOn }))),
            ),
          ]
    const escapeSubscriptions =
      activeConfirm !== null || $.model.deleteBranchDialog !== null || (armedOn === null && choosingLines === null)
        ? []
        : [
            HtmlSubscription.onDocument('keydown', ({ key: pressed, defaultPrevented }) => {
              if (pressed !== 'Escape' || defaultPrevented) {
                return undefined
              }
              return armedOn !== null ? reviewing(ReviewMessage.CancelledQuickApproval()) : reviewing(ReviewMessage.CancelledChooseLines())
            }),
          ]
    return [
      Subscription.make('refetch-signals', refetchSignals),
      Subscription.make(
        'diff-settings-changes',
        diffSettingsChanges.pipe(Stream.map(settings => PullRequestDetailPanelMessage.ReceivedDiffSettings({ settings }))),
      ),
      HtmlSubscription.onWindow('focus', () => PullRequestDetailPanelMessage.FocusedWindow()),
      ...(activeConfirm === null ? [] : [HtmlSubscription.onWindow('blur', () => gotPullRequestActionsMenuMessage(PullRequestActionsMenuMessage.Disarmed()))]),
      readAgainEvery('pull-request-detail-timer', key, DETAIL_READ_AGAIN_EVERY_MILLIS, () => PullRequestDetailPanelMessage.TickedDetailTimer()),
      readAgainEvery('pull-request-checks-timer', [key, checksEveryMillis], checksEveryMillis, () => PullRequestDetailPanelMessage.TickedChecksTimer()),
      Subscription.make('conversation-choice', key, () =>
        Stream.unwrap(
          readConversationChoice.pipe(Effect.map(choice => Stream.make(gotConversationMessage(ConversationMessage.LoadedConversationChoice({ choice }))))),
        ),
      ),
      ...escapeSubscriptions,
      ...reactorSubscriptions($.model.reactors, gotReactorMessage, target),
      ...quickApprovalSubscriptions,
      ...confirmSubscriptions,
      ...drawnImageUrlsOf($.model.changedImages).map(url => Subscription.make('changed-image-url', url, () => changedImageUrlLifetime(url))),
      ...(review.choosing === null ? [] : [lineDragSubscription(review.choosing)]),
      ...(review.restored
        ? [
            Subscription.make('review-drafts-changes', key, () =>
              reviewDraftsChanges(target).pipe(Stream.map(change => reviewing(ReviewMessage.ChangedKeptDrafts({ change })))),
            ),
            Subscription.make(
              'keep-review-drafts',
              [
                key,
                JSON.stringify(review.drafts),
                ...unansweredMissingFromKept(review.drafts, review.kept),
                ...missingDraftsFromKept(review.drafts, review.kept),
              ],
              () =>
                Stream.unwrap(
                  keepReviewDrafts(target, { before: review.kept, after: review.drafts }).pipe(
                    Effect.match({
                      onSuccess: kept => Stream.make(reviewing(ReviewMessage.SucceededKeepDrafts(kept))),
                      onFailure: () => Stream.make(reviewing(ReviewMessage.FailedKeepDrafts())),
                    }),
                  ),
                ),
            ),
          ]
        : []),
    ]
  },
  update: {
    CompletedReadPullRequestPanelParams: readParamsCompleted,
    SucceededReadPullRequestDetail: ($, message) =>
      answerConcernsTarget($.model.target, message.pullRequest)
        ? descriptionAfterRead(afterFileTreeFilesChanged($.model, detailRead($, message)), message.page)
        : $.model,
    FailedReadPullRequestDetail: ($, message) => {
      if (!answerConcernsTarget($.model.target, message.pullRequest)) {
        return $.model
      }
      const { failure } = message
      const loadedWithoutDiff = $.model.loadingNewCommits && !$.model.refreshing && shownFilesOf($.model) === null
      const normal = settleQuickApprovalIn(
        $.evolve({
          detail: answer => failedWith(answer, failure),
          detailReadAsked: $.model.refreshing && $.model.detailReadAsked,
          ...(loadedWithoutDiff ? { loadingNewCommits: false, loadFailure: failure.message } : null),
        }),
      ).evolve({
        review: review => {
          const closeReopen = closeReopenAfterRead(review.closeReopen, undefined)
          return closeReopen === review.closeReopen ? review : { ...review, closeReopen }
        },
      })
      const settledOutcome = settleAutoMergeOutcomeAfterRead(normal.model.action, null, normal.model.detailReadSeq, normal.model.autoMergeOutcomeReadSeq, false)
      return advanceRemarkArrival(normal.evolve({ action: settledOutcome.action, autoMergeOutcomeReadSeq: settledOutcome.settledAtReadSeq }))
    },
    SucceededReadPullRequestChecks: ($, message) => (answerConcernsTarget($.model.target, message.pullRequest) ? checksRead($, message) : $.model),
    FailedReadPullRequestChecks: ($, message) =>
      answerConcernsTarget($.model.target, message.pullRequest)
        ? settleQuickApprovalIn($.evolve({ checks: answer => failedWith(answer, message.failure) }))
        : $.model,
    SucceededReadPullRequestLinkedThreads: ($, message) =>
      answerConcernsTarget($.model.target, message.pullRequest) ? settleQuickApprovalIn(linkedThreadsRead($, message.output)) : $.model,
    FailedReadPullRequestLinkedThreads: ($, message) =>
      answerConcernsTarget($.model.target, message.pullRequest) ? linkedThreadsReadFailed($, message.failure) : $.model,
    SelectedView: ($, message) => afterFileTreeFilesChanged($.model, selectedView($, message)),
    SucceededReadPullRequestFiles: ($, message) =>
      answerConcernsTarget($.model.target, message.pullRequest) ? afterFileTreeFilesChanged($.model, withHeldWhitespaceShown(filesRead($, message))) : $.model,
    ClickedLoadMoreFiles: clickedLoadMoreFiles,
    SucceededReadMorePullRequestFiles: ($, message) => afterFileTreeFilesChanged($.model, moreFilesRead($, message)),
    FailedReadMorePullRequestFiles: moreFilesFailed,
    CompletedMorePullRequestFiles: moreFilesHighlighted,
    SucceededReadPullRequestActivity: ($, message) =>
      answerConcernsTarget($.model.target, message.pullRequest)
        ? afterFileTreeFilesChanged($.model, withHeldWhitespaceShown(activityRead($, message)))
        : $.model,
    FailedReadPullRequestActivity: ($, message) => {
      if (!answerConcernsTarget($.model.target, message.pullRequest)) {
        return $.model
      }
      const { failure, depth } = message
      const wantedDepth = depth ?? 1
      if (wantedDepth < $.model.activityDepth) {
        return $.model
      }
      const normal =
        wantedDepth > $.model.activityDepth
          ? activityDeeperFailed($, $.model.target, wantedDepth, failure.message)
          : settleQuickApprovalIn($.evolve({ activity: answer => failedWith(answer, failure) }))
      return advanceRemarkArrival(normal, { _tag: 'ActivityFailed', message: failure.message })
    },
    GotLabelsMessage: labelsMessageReceived,
    GotReviewMessage: ($, message) => {
      const description = descriptionReviewMessageReceived($, message.message)
      return description ?? afterFileTreeFilesChanged($.model, withHeldWhitespaceShown(gotReviewMessage($, message)))
    },
    GotDescriptionMessage: ($, { message }) => descriptionMessageReceived($, message),
    GotReactorMessage: reactorMessageReceived,
    GotAutoMergeMessage: autoMergeMessageReceived,
    GotTitleEditMessage: titleEditMessageReceived,
    GotPullRequestActionsMenuMessage: gotPullRequestActionsMenu,
    GotDeleteBranchMessage: deleteBranchMessageReceived,
    GotHandoffMessage: ($, { message }) => gotHandoffMessage($, message),
    GotChosenLinesMessage: ($, message) => afterFileTreeFilesChanged($.model, withHeldWhitespaceShown(chosenLinesStepped($, message.message))),
    GotCommitsMessage: ($, message) => afterFileTreeFilesChanged($.model, withHeldWhitespaceShown(gotCommitsMessage($, message.message))),
    GotConversationMessage: ($, { message }) => receivedConversationMessage($, message),
    ClickedRemarkLink: ($, { address }) => clickedRemarkLink($, address),
    DismissedRemarkArrival: $ => {
      const arrival = $.model.remarkArrival
      return arrival._tag === 'NotFound' || arrival._tag === 'Failed' || arrival._tag === 'NoText' ? $.evolve({ remarkArrival: initialRemarkArrival }) : $.model
    },
    GotViewedFilesMessage: ($, { message }) => viewedFilesMessageReceived($, message),
    GotChangedImageMessage: ($, { message }) => changedImageMessageReceived($, message),
    GotPatchExpansionMessage: ($, { message }) => patchExpansionMessageReceived($, message),
    GotLoadedDiffMessage: ($, { message }) => afterFileTreeFilesChanged($.model, loadedDiffMessageReceived($, message)),
    CompletedHighlightPullRequestFiles: ($, { tones, diffKey }) => {
      const shown = shownFilesOf($.model)
      const baseBranch = baseBranchOf($.model)
      const currentKey = allChangesDiffKeyOf($.model.target, shown, baseBranch)
      if (diffKey !== undefined && (currentKey === null || currentKey !== diffKey)) {
        return $.evolve({})
      }
      const existing = shown === null ? $.model.fileTones : keepOnlyFileTones($.model.fileTones, shown.files.files)
      const incoming = shown === null ? tones : keepOnlyFileTones(tones, shown.files.files)
      return $.evolve({
        fileTones: highlightedAllChangesTones($.model.target, shown, baseBranch, $.model.loadedDiffs, existing, incoming),
      })
    },
    FailedReadPullRequestFiles: ($, message) =>
      answerConcernsTarget($.model.target, message.pullRequest)
        ? settleQuickApprovalIn(
            $.model.loadingNewCommits && !$.model.refreshing
              ? $.evolve({
                  files: answer => failedWith(answer, message.failure),
                  loadingNewCommits: false,
                  loadFailure: message.failure.message,
                })
              : $.evolve({ files: answer => failedWith(answer, message.failure) }),
          )
        : $.model,
    ToggledFile: ($, { path, open }) => $.evolve({ fileFolds: folds => ({ ...folds, [path]: open }) }),
    ToggledAllFiles: toggledAllFiles,
    OpenedDiffOptions: openedDiffOptions,
    ClosedDiffOptions: closedDiffOptions,
    ChangedDiffSettings: ($, message) => afterFileTreeFilesChanged($.model, withHeldWhitespaceShown(changedDiffSettings($, message))),
    ReceivedDiffSettings: ($, message) => afterFileTreeFilesChanged($.model, withHeldWhitespaceShown(receivedDiffSettings($, message))),
    ShowedWhitespace: showedWhitespace,
    CompletedFocusDiffLine: completedFocusDiffLine,
    CompletedFocusFileHead: completedFocusFileHead,
    ToggledFileTree: toggledFileTree,
    ToggledFileTreeFolder: toggledFileTreeFolderHandler,
    FoldedAllFileTreeFolders: foldedAllFileTreeFoldersHandler,
    MovedFileTreeFocus: ($, { key }) => movedFileTreeFocus($, key),
    FocusedFileTreeRow: focusedFileTreeRow,
    BlurredFileTreeRow: blurredFileTreeRow,
    ChoseFileInTree: ($, message) => choseFileInTree($, message),
    ClosedFileTreeDrawer: ($, { restoreFocus }) => closedFileTreeDrawer($, restoreFocus),
    MeasuredFileTreeLayout: ($, { compact, diffNarrow }) => measuredFileTreeLayout($, compact, diffNarrow),
    ShowedFileTreeTestFiles: showedFileTreeTestFiles,
    CompletedFocusFileTree: $ => $.evolve({}),
    CompletedFocusAfterDeleteBranch: $ => $.evolve({}),
    TickedDetailTimer: detailTimerTicked,
    TickedChecksTimer: checksTimerTicked,
    ClickedRefresh: refreshRequested,
    ClickedRetry: refreshRequested,
    SucceededRefreshPullRequest: $ => {
      const target = $.model.target
      const reading = seedViewedFolds(readAfterRefresh($.evolve({ refreshing: false, heldHead: null }), target))
      return reading.model.loadingNewCommits ? reading : startViewedReadWhenShown(reading, target)
    },
    FailedRefreshPullRequest: ($, { message }) => {
      const target = $.model.target
      const reading = seedViewedFolds(
        readAfterRefresh(
          $.evolve({
            refreshing: false,
            refreshFailure: message,
            loadingNewCommits: false,
            loadFailure: $.model.loadingNewCommits ? message : $.model.loadFailure,
          }),
          target,
        ),
      )
      return startViewedReadWhenShown(reading, target)
    },
    ClickedCopyLink: ($, { url }) => $.evolve({ linkCopy: 'idle' }).run(CopyPullRequestLink.make({ url })),
    SucceededCopyPullRequestLink: $ => $.evolve({ linkCopy: 'copied' }),
    FailedCopyPullRequestLink: $ => $.evolve({ linkCopy: 'failed' }),
    SignalledRefetch: signalledRefetch,
    FocusedWindow: windowFocused,
    CompletedCheckPullRequestDetailAge: detailAgeChecked,
    ClickedReadyForReview: clickedReadyForReview,
    ClickedMerge: clickedMerge,
    RequestedCloseMergeDialog: closedMergeDialog,
    SelectedMergeMethod: selectedMergeMethod,
    SubmittedMergeForm: submittedMergeForm,
    SucceededRunPullRequestAction: succeededRunAction,
    FailedRunPullRequestAction: ($, { pullRequest, action: sentAction, message }) => {
      const { target } = $.model
      if (sentAction._tag === 'close' || sentAction._tag === 'reopen') {
        const pending = $.model.review.closeReopen
        const answers = pending?._tag === 'Acting' && pending.action === sentAction._tag && samePullRequestTarget(pending.pullRequest, pullRequest)
        if (!answers) {
          return readAfter($.evolve({}), target)
        }
        const settled = reviewAfter($.model.review, ReviewMessage.SettledCloseReopen({ action: sentAction._tag, failure: message }), reviewFactsOf($.model))
        return readAfter($.evolve({ action: idlePullRequestActionState, mergeDialog: null, review: settled.review }), target)
      }
      const remaining = forgetRunningAction($.model.runningActions, pullRequest, sentAction)
      if (target === null || !samePullRequestTarget(pullRequest, target)) {
        return remaining === $.model.runningActions ? $.evolve({}) : $.evolve({ runningActions: remaining })
      }
      if (!tracksAction($.model.action, sentAction)) {
        return readAfter($.evolve({ runningActions: remaining }), target)
      }
      return readAfter(
        $.evolve({
          runningActions: remaining,
          action: failedPullRequestAction($.model.action, message, true),
          autoMergeOutcomeReadSeq: null,
          mergeDialog: null,
        }),
        target,
      )
    },
    ClickedRetryPullRequestAction: clickedRetryAction,
    ClickedReviewNewCommits: clickedReviewNewCommits,
    ClickedFixChecks: $ => handedOff($, 'fix'),
    ClickedResolveConflicts: $ => handedOff($, 'resolve'),
    ClickedStartThread: clickedStartThread,
    SucceededStartPullRequestThread: succeededStartThread,
    FailedStartPullRequestThread: failedStartThread,
    SucceededReadPullRequestTimeline: succeededTimeline,
    FailedReadPullRequestTimeline: failedTimeline,
    ClickedLoadEarlierEvents: clickedLoadEarlierEvents,
    ClickedRetryTimeline: clickedRetryTimeline,
    ClickedTimelineCommit: ($, { sha }) => afterFileTreeFilesChanged($.model, clickedTimelineCommit($, sha)),
  },
  view: (h, model) => {
    const baseBranch = baseBranchOf(model)
    const shownFiles = shownFilesOf(model)
    const allKey = allChangesDiffKeyOf(model.target, shownFiles, baseBranch)
    const allEntry = filePageEntryOf(model.filePages, allKey ?? '')
    const chosenCommit = model.commits.chosen
    const commitKey = chosenCommit._tag === 'Found' ? chosenCommitDiffKeyOf(model.target, model.commits, baseBranch) : null
    const commitEntry = commitKey === null ? null : filePageEntryOf(model.filePages, commitKey)
    const filesTotalFiles =
      shownFiles !== null && model.filesBaseBranch === baseBranch ? (foundDetailOf(latestValueOf(model.detail))?.changeSize?.changedFiles ?? null) : null
    const allChangesLoadMore: FilesLoadMore = {
      loading: allEntry.loading,
      failure: allEntry.failure,
      limitReached: filePageLimitReached(shownFiles?.files.files.length ?? 0, allEntry),
      disabled: model.files.waiting || (shownFiles !== null && model.filesBaseBranch !== baseBranch),
      onClick: PullRequestDetailPanelMessage.ClickedLoadMoreFiles({ commitSha: null }),
    }
    const commitLoadMore: FilesLoadMore | null =
      chosenCommit._tag === 'Found' && commitEntry !== null
        ? {
            loading: commitEntry.loading,
            failure: commitEntry.failure,
            limitReached: filePageLimitReached(chosenCommit.files.files.length, commitEntry),
            disabled: false,
            onClick: PullRequestDetailPanelMessage.ClickedLoadMoreFiles({ commitSha: chosenCommit.files.sha }),
          }
        : null
    const root = h.main
      .class(panelClasses.pageLane)
      .attr('data-pr-cockpit', 'pull-request')
      .children(
        PullRequestDetailContent(h, {
          display: displayPullRequestDetail({ restored: model.restored, openedPullRequest: model.target, result: model.detail }),
          allChangesLoadMore,
          commitLoadMore,
          view: model.view,
          commits: model.commits,
          conversation: model.conversation,
          conversationLoad: model.conversationLoad,
          remarkArrival: model.remarkArrival,
          activityDepth: model.activityDepth,
          titleEdit: model.titleEdit,
          chosenLines: model.chosenLines,
          checks: displayPullRequestChecks(model.checks),
          files: displayPullRequestFiles(model.files),
          fileFolds: model.fileFolds,
          fileTree: model.fileTree,
          fileTones: model.fileTones,
          diffSettings: model.diffSettings,
          diffAreaNarrow: model.diffAreaNarrow,
          diffOptionsOpen: model.diffOptionsOpen,
          revealedFiles: model.revealedFiles,
          revealedWhitespace: model.revealedWhitespace,
          viewedFiles: model.viewedFiles,
          changedImages: model.changedImages,
          patchExpansion: model.patchExpansion,
          loadedDiffs: model.loadedDiffs,
          filesTotalFiles,
          activity: displayPullRequestActivity(model.activity),
          timeline: model.timeline,
          reactors: model.reactors,
          review: model.review,
          reviewFacts: reviewFactsOf(model),
          labels: model.labels,
          newestHeadSha: model.newestHead?.sha ?? null,
          linkedThreads: linkedThreadsOf(model.linkedThreads),
          refreshing: model.refreshing,
          refreshFailure: model.refreshFailure,
          loadFailure: model.loadFailure,
          linkCopy: model.linkCopy,
          action: model.action,
          actionsMenu: model.actionsMenu,
          autoMerge: model.autoMerge,
          mergeDialog: model.mergeDialog,
          deleteBranchDialog: model.deleteBranchDialog,
          threadStart: model.threadStart,
          handoffTargets: handoffTargetsOf(model.linkedThreads),
          handoffState: model.handoff,
          description: model.description,
        }),
      )
    const treeOpen = !model.fileTree.compact && model.diffSettings.showFileTree
    return typeof ResizeObserver !== 'undefined' && typeof document !== 'undefined'
      ? root.onMount(
          FileTreeLayoutProbe({ treeOpen }).pipe(
            Mount.map(({ compact, diffNarrow }) => PullRequestDetailPanelMessage.MeasuredFileTreeLayout({ compact, diffNarrow })),
          ),
        )
      : root
  },
})

export const PullRequestDetailPanel = PullRequestDetailPanelNoDeps.pipe(
  Component.provide(
    [
      ReadPullRequestPanelParams.layer,
      RefreshPullRequest.layer,
      ReadPullRequestDetail.layer,
      ReadPullRequestChecks.layer,
      ReadPullRequestFiles.layer,
      ReadMorePullRequestFiles.layer,
      HighlightMorePullRequestFiles.layer,
      ReadPullRequestViewedFiles.layer,
      WritePullRequestFileViewed.layer,
      ReadPullRequestCommits.layer,
      ReadPullRequestCommitFiles.layer,
      ReadMorePullRequestCommitFiles.layer,
      ReadPullRequestActivity.layer,
      ReadPullRequestReactors.layer,
      ReadPullRequestChangedImage.layer,
      ReadPullRequestTimeline.layer,
      ReadPullRequestFileText.layer,
      HighlightPatchText.layer,
      ReadPullRequestFileDiff.layer,
      HighlightLoadedDiff.layer,
      RestoreReviewDrafts.layer,
      ChangeConversationChoice.layer,
      WritePullRequestReview.layer,
      ReadPullRequestLabelCandidates.layer,
      ChangePullRequestLabels.layer,
      ReadReviewThreadComments.layer,
      FindPullRequestReviewers.layer,
      WaitWritingCompletion.layer,
      FindWritingCompletion.layer,
      ReadWritingCaret.layer,
      InsertWritingCompletion.layer,
      HighlightPullRequestFiles.layer,
      HighlightPullRequestCommitFiles.layer,
      ReadPullRequestLinkedThreads.layer,
      CheckPullRequestDetailAge.layer,
      CopyPullRequestLink.layer,
      RunPullRequestAction.layer,
      StartPullRequestThread.layer,
      KeepDiffSettings.layer,
      EditPullRequestTitle.layer,
      EditPullRequestDescription.layer,
    ],
    { local: true },
  ),
)

export default { component: PullRequestDetailPanel, events: IslandEvents } satisfies IslandModule
