import type { Exposure, ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { prCockpitForgesList } from './contracts/forges-list-contract.ts'
import { prCockpitProjectsList } from './contracts/projects-list-contract.ts'
import { prCockpitPullRequestsRunAction } from './contracts/pull-request-action-contract.ts'
import { prCockpitPullRequestsActivity, prCockpitPullRequestsThreadComments } from './contracts/pull-request-activity-contract.ts'
import { prCockpitPullRequestsChecks } from './contracts/pull-request-checks-contract.ts'
import { prCockpitPullRequestsCommitFiles, prCockpitPullRequestsCommits } from './contracts/pull-request-commits-contract.ts'
import { prCockpitPullRequestsDetail } from './contracts/pull-request-detail-contract.ts'
import { prCockpitPullRequestsFiles } from './contracts/pull-request-files-contract.ts'
import { prCockpitPullRequestsTimeline } from './contracts/pull-request-timeline-contract.ts'
import { prCockpitPullRequestsFilterOptions } from './contracts/pull-request-filter-options-contract.ts'
import { prCockpitPullRequestsChangedImage, prCockpitPullRequestsImage } from './contracts/pull-request-image-contract.ts'
import { prCockpitPullRequestsFileText } from './contracts/pull-request-file-text-contract.ts'
import { prCockpitPullRequestsFileDiff } from './contracts/pull-request-file-diff-contract.ts'
import { prCockpitPullRequestsChangeLabels, prCockpitPullRequestsLabelCandidates } from './contracts/pull-request-label-contracts.ts'
import { prCockpitPullRequestsLinkedThreads } from './contracts/pull-request-linked-threads-contract.ts'
import { prCockpitPullRequestsList } from './contracts/pull-request-list-contract.ts'
import { prCockpitPullRequestsInvalidate, prCockpitPullRequestsRefetchSignals } from './contracts/pull-request-refresh-contracts.ts'
import { prCockpitPullRequestsReactors } from './contracts/pull-request-reactors-contract.ts'
import { prCockpitPullRequestsReviewerCandidates, prCockpitPullRequestsWriteReview } from './contracts/pull-request-review-contracts.ts'
import { prCockpitPullRequestsWritingCompletion } from './contracts/writing-completion-contract.ts'
import { prCockpitPullRequestsStartThread } from './contracts/pull-request-start-thread-contract.ts'
import { prCockpitPullRequestsEditText } from './contracts/pull-request-text-edit-contract.ts'
import { prCockpitPullRequestsSetFileViewed, prCockpitPullRequestsViewedFiles } from './contracts/pull-request-viewed-files-contract.ts'
import { prCockpitReviewRequestCount } from './contracts/review-request-count-contract.ts'
import {
  prCockpitThreadsLinkPullRequest,
  prCockpitThreadsPullRequestBadges,
  prCockpitThreadsPullRequests,
  prCockpitThreadsUnlinkPullRequest,
} from './contracts/thread-pull-requests-contracts.ts'

export const prCockpitViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: prCockpitPullRequestsList.id, reason: 'The PR Cockpit list panel reads it; agents have their own forge tools.' },
  { _tag: 'View', operation: prCockpitPullRequestsFilterOptions.id, reason: 'The PR Cockpit list panel’s author and label pickers search with it.' },
  { _tag: 'View', operation: prCockpitReviewRequestCount.id, reason: 'The PR Cockpit badge reads it.' },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsDetail.id,
    reason: 'The PR Cockpit Pull request panel reads it; agents have their own forge tools.',
  },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsLabelCandidates.id,
    reason: 'The PR Cockpit Pull request panel’s label picker lists the repository’s labels with it.',
  },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsChangeLabels.id,
    reason: 'The PR Cockpit Pull request panel’s label picker, pressed by a person; never an agent tool, so no agent changes labels through it.',
  },
  { _tag: 'View', operation: prCockpitPullRequestsChecks.id, reason: 'The PR Cockpit Pull request panel lists the checks it reads.' },
  { _tag: 'View', operation: prCockpitPullRequestsFiles.id, reason: 'The PR Cockpit Pull request panel draws the changes it reads.' },
  { _tag: 'View', operation: prCockpitPullRequestsCommits.id, reason: 'The PR Cockpit Pull request panel lists the commits it reads.' },
  { _tag: 'View', operation: prCockpitPullRequestsTimeline.id, reason: 'The PR Cockpit Discussion panel lists the commits and events it reads.' },
  { _tag: 'View', operation: prCockpitPullRequestsCommitFiles.id, reason: 'The PR Cockpit Pull request panel draws the files of one commit it reads.' },
  { _tag: 'View', operation: prCockpitPullRequestsViewedFiles.id, reason: 'The PR Cockpit Files changed list reads which files are marked as viewed.' },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsSetFileViewed.id,
    reason: 'The PR Cockpit Files changed list’s viewed mark, pressed by a person; never an agent tool, so no agent marks files as viewed through it.',
  },
  { _tag: 'View', operation: prCockpitPullRequestsActivity.id, reason: 'The PR Cockpit Pull request panel shows the review discussion it reads.' },
  { _tag: 'View', operation: prCockpitPullRequestsThreadComments.id, reason: 'The PR Cockpit Pull request panel’s Load more comments button.' },
  { _tag: 'View', operation: prCockpitPullRequestsReactors.id, reason: 'The PR Cockpit Pull request panel’s who-reacted bubbles.' },
  { _tag: 'View', operation: prCockpitPullRequestsImage.id, reason: 'The PR Cockpit Pull request panel shows the images of the texts it draws.' },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsChangedImage.id,
    reason: 'The PR Cockpit Files changed list shows the before and after images of an image file a pull request changes.',
  },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsFileText.id,
    reason: 'The PR Cockpit Files changed list reads the text of a changed file to show the unchanged lines around its hunks.',
  },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsFileDiff.id,
    reason: 'The PR Cockpit Files changed list loads the diff of a file that was too large to show.',
  },
  { _tag: 'View', operation: prCockpitPullRequestsReviewerCandidates.id, reason: 'The PR Cockpit Pull request panel’s reviewer picker searches with it.' },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsWritingCompletion.id,
    reason: 'The PR Cockpit writing fields complete @people and #issues with it.',
  },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsWriteReview.id,
    reason: 'The PR Cockpit comment, thread and review buttons, pressed by a person; never an agent tool, so no agent comments or approves through it.',
  },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsRunAction.id,
    reason: 'The PR Cockpit Ready for review and Merge buttons, pressed by a person; never an agent tool, so no agent merges through it.',
  },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsEditText.id,
    reason: 'The PR Cockpit title and description edit forms, pressed by a person; never an agent tool, so no agent edits a title or description through it.',
  },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsLinkedThreads.id,
    reason: 'The PR Cockpit Pull request panel names the thread its Fix checks and Resolve conflicts hand over to.',
  },
  {
    _tag: 'View',
    operation: prCockpitPullRequestsStartThread.id,
    reason: 'The PR Cockpit Pull request panel’s Start thread button, pressed by a person; agents start threads with workspaces.startThread.',
  },
  { _tag: 'View', operation: prCockpitForgesList.id, reason: 'PR Cockpit panels base their controls and their sign-in state on it.' },
  { _tag: 'View', operation: prCockpitProjectsList.id, reason: 'The PR Cockpit list panel’s project picker lists them.' },
  { _tag: 'View', operation: prCockpitPullRequestsInvalidate.id, reason: 'The PR Cockpit refresh buttons.' },
  { _tag: 'View', operation: prCockpitPullRequestsRefetchSignals.id, reason: 'Open PR Cockpit panels follow it to read the list again.' },
  { _tag: 'View', operation: prCockpitThreadsPullRequests.id, reason: 'The PR Cockpit Linked pull requests panel lists a thread’s links.' },
  { _tag: 'View', operation: prCockpitThreadsLinkPullRequest.id, reason: 'The PR Cockpit Linked pull requests panel’s Link pull request dialog.' },
  { _tag: 'View', operation: prCockpitThreadsUnlinkPullRequest.id, reason: 'The PR Cockpit Linked pull requests panel’s Remove from thread.' },
  {
    _tag: 'View',
    operation: prCockpitThreadsPullRequestBadges.id,
    reason: 'The PR Cockpit row badges, thread header and thread panel follow it; agents have their own forge tools.',
  },
]

const forgeSeamReason = 'forge seam: called in-process by PR Cockpit core, never served to agents, CLI, MCP or browser clients'

export const prCockpitForgeExposures: ReadonlyArray<Exposure> = [
  { _tag: 'Internal', operation: 'prCockpit.forge.hosts', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.viewer', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.lookUpRepository', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.listPullRequests', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestFilterOptions', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestDetail', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.labelCandidates', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.changeLabels', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestChecks', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestFiles', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestCommits', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestTimeline', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestCommitFiles', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestViewedFiles', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.setPullRequestFileViewed', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestForBranch', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestTargetFromUrl', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.runAction', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestActivity', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.reviewThreadComments', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestReactors', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestImage', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestChangedImage', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestFileText', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.pullRequestFileDiff', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.reviewerCandidates', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.writingCompletion', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.runReviewWrite', reason: forgeSeamReason },
  { _tag: 'Internal', operation: 'prCockpit.forge.editPullRequestText', reason: forgeSeamReason },
]
