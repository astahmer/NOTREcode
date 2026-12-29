import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { PullRequestActionOutput } from '../../contracts/pull-request-action-contract.ts'
import { LinkThreadPullRequestOutput, UnlinkThreadPullRequestOutput } from '../../contracts/thread-pull-requests-contracts.ts'
import { MergeMethod } from '../../domain/forge-capabilities.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { ThreadPullRequestsPage, ThreadPullRequestsUnreadable } from '../queries/list-thread-pull-requests.ts'

const FailingCheck = Schema.Struct({ name: Schema.String, workflow: Schema.NullOr(Schema.String), detailsUrl: Schema.NullOr(Schema.String) })

export const ThreadPullRequestsPanelMessage = UiSchema.TaggedEnum({
  CompletedReadThreadPanelParams: { params: Schema.Record(Schema.String, Schema.String) },
  ClickedPullRequest: { pullRequest: PullRequestTarget },
  ToggledRowMenu: { key: Schema.String },
  PressedEscapeInRowMenu: {},
  ClickedCopyLink: { key: Schema.String, url: Schema.String },
  SucceededCopyThreadPullRequestLink: { key: Schema.String },
  FailedCopyThreadPullRequestLink: { message: Schema.String },
  ClickedUnlink: { pullRequest: PullRequestTarget },
  SucceededUnlinkThreadPullRequest: { outcome: UnlinkThreadPullRequestOutput },
  FailedUnlinkThreadPullRequest: { message: Schema.String },
  ClickedLinkPullRequest: {},
  RequestedCloseLinkDialog: {},
  UpdatedLinkText: { text: Schema.String },
  SubmittedLinkForm: {},
  SucceededLinkThreadPullRequest: { outcome: LinkThreadPullRequestOutput },
  FailedLinkThreadPullRequest: { message: Schema.String },
  ChangedThreadPullRequests: {},
  SucceededReadThreadPullRequests: { page: ThreadPullRequestsPage },
  FailedReadThreadPullRequests: { failure: ThreadPullRequestsUnreadable },
  TickedLinksTimer: {},
  ClickedRetry: {},
  ClickedReadyForReview: { pullRequest: PullRequestTarget },
  ClickedMerge: { pullRequest: PullRequestTarget },
  RequestedCloseMergeDialog: {},
  SelectedMergeMethod: { method: MergeMethod },
  SubmittedMergeForm: {},
  SucceededRunThreadPullRequestAction: { key: Schema.String, output: PullRequestActionOutput },
  FailedRunThreadPullRequestAction: { key: Schema.String, message: Schema.String },
  ClickedRetryPullRequestAction: { pullRequest: PullRequestTarget },
  ClickedReviewNewCommits: { pullRequest: PullRequestTarget },
  ClickedFixChecks: { pullRequest: PullRequestTarget },
  ClickedResolveConflicts: { pullRequest: PullRequestTarget },
  SucceededReadFailingChecks: { key: Schema.String, failingChecks: Schema.Array(FailingCheck) },
  FailedReadFailingChecks: { key: Schema.String, message: Schema.String },
})
export type ThreadPullRequestsPanelMessage = typeof ThreadPullRequestsPanelMessage.Type
