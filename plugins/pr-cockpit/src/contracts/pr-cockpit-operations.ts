import { prCockpitForgesList } from './forges-list-contract.ts'
import { prCockpitProjectsList } from './projects-list-contract.ts'
import { prCockpitPullRequestsRunAction } from './pull-request-action-contract.ts'
import { prCockpitPullRequestsActivity, prCockpitPullRequestsThreadComments } from './pull-request-activity-contract.ts'
import { prCockpitPullRequestsChecks } from './pull-request-checks-contract.ts'
import { prCockpitPullRequestsCommitFiles, prCockpitPullRequestsCommits } from './pull-request-commits-contract.ts'
import { prCockpitPullRequestsDetail } from './pull-request-detail-contract.ts'
import { prCockpitPullRequestsFiles } from './pull-request-files-contract.ts'
import { prCockpitPullRequestsTimeline } from './pull-request-timeline-contract.ts'
import { prCockpitPullRequestsFilterOptions } from './pull-request-filter-options-contract.ts'
import { prCockpitPullRequestsChangedImage, prCockpitPullRequestsImage } from './pull-request-image-contract.ts'
import { prCockpitPullRequestsFileText } from './pull-request-file-text-contract.ts'
import { prCockpitPullRequestsFileDiff } from './pull-request-file-diff-contract.ts'
import { prCockpitPullRequestsLinkedThreads } from './pull-request-linked-threads-contract.ts'
import { prCockpitPullRequestsChangeLabels, prCockpitPullRequestsLabelCandidates } from './pull-request-label-contracts.ts'
import { prCockpitPullRequestsList } from './pull-request-list-contract.ts'
import { prCockpitPullRequestsInvalidate, prCockpitPullRequestsRefetchSignals } from './pull-request-refresh-contracts.ts'
import { prCockpitPullRequestsReactors } from './pull-request-reactors-contract.ts'
import { prCockpitPullRequestsReviewerCandidates, prCockpitPullRequestsWriteReview } from './pull-request-review-contracts.ts'
import { prCockpitPullRequestsWritingCompletion } from './writing-completion-contract.ts'
import { prCockpitPullRequestsStartThread } from './pull-request-start-thread-contract.ts'
import { prCockpitPullRequestsEditText } from './pull-request-text-edit-contract.ts'
import { prCockpitPullRequestsSetFileViewed, prCockpitPullRequestsViewedFiles } from './pull-request-viewed-files-contract.ts'
import { prCockpitReviewRequestCount } from './review-request-count-contract.ts'
import {
  prCockpitThreadsLinkPullRequest,
  prCockpitThreadsPullRequestBadges,
  prCockpitThreadsPullRequests,
  prCockpitThreadsUnlinkPullRequest,
} from './thread-pull-requests-contracts.ts'

export const prCockpitOperations = [
  prCockpitPullRequestsList,
  prCockpitPullRequestsFilterOptions,
  prCockpitReviewRequestCount,
  prCockpitPullRequestsDetail,
  prCockpitPullRequestsLabelCandidates,
  prCockpitPullRequestsChecks,
  prCockpitPullRequestsFiles,
  prCockpitPullRequestsCommits,
  prCockpitPullRequestsCommitFiles,
  prCockpitPullRequestsTimeline,
  prCockpitPullRequestsViewedFiles,
  prCockpitPullRequestsSetFileViewed,
  prCockpitPullRequestsActivity,
  prCockpitPullRequestsThreadComments,
  prCockpitPullRequestsReactors,
  prCockpitPullRequestsImage,
  prCockpitPullRequestsChangedImage,
  prCockpitPullRequestsFileText,
  prCockpitPullRequestsFileDiff,
  prCockpitPullRequestsReviewerCandidates,
  prCockpitPullRequestsWritingCompletion,
  prCockpitPullRequestsWriteReview,
  prCockpitPullRequestsEditText,
  prCockpitPullRequestsChangeLabels,
  prCockpitForgesList,
  prCockpitProjectsList,
  prCockpitPullRequestsInvalidate,
  prCockpitPullRequestsRefetchSignals,
  prCockpitPullRequestsRunAction,
  prCockpitPullRequestsLinkedThreads,
  prCockpitPullRequestsStartThread,
  prCockpitThreadsPullRequests,
  prCockpitThreadsLinkPullRequest,
  prCockpitThreadsUnlinkPullRequest,
  prCockpitThreadsPullRequestBadges,
] as const
