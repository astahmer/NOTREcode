import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { pullRequestReviewResults, PullRequestReviewWrite, ReviewerCandidates } from '../domain/pull-request-review.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const WritePullRequestReviewInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  write: PullRequestReviewWrite,
})
export type WritePullRequestReviewInput = typeof WritePullRequestReviewInput.Type

export const PullRequestReviewOutput = Schema.TaggedUnion({
  ...pullRequestReviewResults,
  ...pullRequestReadFailures,
})
export type PullRequestReviewOutput = typeof PullRequestReviewOutput.Type

export const prCockpitPullRequestsWriteReview = defineOperation({
  id: 'prCockpit.pullRequests.writeReview',
  kind: 'mutation',
  personOnly: {
    step: 'submit the comment or review action in PR Cockpit',
    undo: 'edit or delete what it wrote on the forge; a submitted review stays, and only a new review or a dismissal changes its verdict',
  },
  exposure: ['ui'],
  description:
    'Writes to a pull request’s review for the PR Cockpit panels, as the signed-in person: posts a comment or a reply, edits their comment, resolves or reopens a thread, adds or removes a reaction, requests or removes a reviewer, or submits a review (comment, approve, request changes) with its inline comments, pinned to the head commit the person reviewed (refused when the head moved). Says when a reply went into a review the person never submitted on the forge, and when the forge did not confirm a write. Checks the viewer’s permissions on a fresh read first; afterwards clears the shared answers about it and tells every open panel to read again. Other people see what it writes. Runs only when the person asked, from a PR Cockpit panel; never an agent tool.',
  input: WritePullRequestReviewInput,
  output: PullRequestReviewOutput,
})

export const ReviewerCandidatesInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  query: Schema.String.check(Schema.isMaxLength(100)),
})
export type ReviewerCandidatesInput = typeof ReviewerCandidatesInput.Type

export const ReviewerCandidatesOutput = Schema.TaggedUnion({
  Found: { reviewers: ReviewerCandidates },
  ...pullRequestReadFailures,
})
export type ReviewerCandidatesOutput = typeof ReviewerCandidatesOutput.Type

export const prCockpitPullRequestsReviewerCandidates = defineOperation({
  id: 'prCockpit.pullRequests.reviewerCandidates',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Who a review of one pull request may be asked of, matching a search, with those already asked first, for the PR Cockpit Pull request panel’s reviewer picker; or a sign-in, not-found or forge failure outcome. Read from the forge each time. Read-only.',
  input: ReviewerCandidatesInput,
  output: ReviewerCandidatesOutput,
})
