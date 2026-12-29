import { Html } from '@effect/ui/html'
import { Match } from 'effect'
import type { PullRequestActivity, SubmittedReview } from '../../domain/pull-request-activity.ts'
import { verdictFreshnessOf } from '../../domain/verdict-freshness.ts'
import { confirmGuardSecondPress } from '../pull-request-actions/inline-confirm.ts'
import { writeTaskKey } from './review-task-keys.ts'
import { fieldTextOf, isTaskRunning, newCommitsOfReview, taskOf, unansweredWriteOf } from './pull-request-review-state.ts'
import type { PullRequestReviewState, ReviewFacts } from './pull-request-review-state.ts'
import type { PullRequestReviewWrite } from '../../domain/pull-request-review.ts'

export const APPROVAL_DOES_NOT_COUNT_TEXT = 'Your approval does not count toward the reviews this repository requires: you have no write access to it.'
export const QUICK_APPROVAL_CONFIRM_MILLIS = 3000
export const QUICK_APPROVAL_GUARD_SUBSCRIPTION = 'quick-approval-can-confirm'
export const QUICK_APPROVAL_EXPIRED_SUBSCRIPTION = 'quick-approval-expired'
export const QuickApprovalResultRef = Html.ref('QuickApprovalResult', 'span')

export type QuickApprovalBlock =
  | { readonly _tag: 'NewCommits'; readonly loading: boolean }
  | { readonly _tag: 'DiffOnOtherCommit'; readonly diffHeadSha: string; readonly pageHeadSha: string }
  | { readonly _tag: 'CommitUnknown' }
  | { readonly _tag: 'ReadingAgain' }
  | { readonly _tag: 'ReviewBusy' }
  | { readonly _tag: 'ApprovalElsewhere' }

export type QuickApprovalStanding =
  | { readonly _tag: 'Unavailable' }
  | { readonly _tag: 'Approved' }
  | { readonly _tag: 'FinishReview' }
  | { readonly _tag: 'Blocked'; readonly block: QuickApprovalBlock }
  | { readonly _tag: 'Ready'; readonly commit: string }

export type QuickApprovalClick =
  | { readonly _tag: 'Arm'; readonly commit: string }
  | { readonly _tag: 'Send'; readonly commit: string }
  | { readonly _tag: 'Cancel' }
  | { readonly _tag: 'Ignore' }

const blocked = (block: QuickApprovalBlock): QuickApprovalStanding => ({ _tag: 'Blocked', block })

// oxlint-disable-next-line antislop/no-export-bag -- the quick approval seam: the detail panel, files view, review state, dialog and quick approval tests share the block texts, standing rules and settlement helpers
export const quickApprovalCommitText = (commit: string): string => `This approval goes to commit ${commit.slice(0, 7)}.`

export const quickApprovalBlockText = (block: QuickApprovalBlock): string =>
  Match.valueTags(block, {
    NewCommits: () => 'New commits were pushed: load them before approving.',
    DiffOnOtherCommit: other =>
      `The diff loaded here is on commit ${other.diffHeadSha.slice(0, 7)}, not on ${other.pageHeadSha.slice(0, 7)}: load the new commits before approving.`,
    CommitUnknown: () => 'The commit of this pull request is unknown: refresh it before approving.',
    ReadingAgain: () => 'The pull request is being read again: approve once that read finishes.',
    ReviewBusy: () => '',
    ApprovalElsewhere: () => 'An approval may already be on the forge: refresh the pull request to see whether it is there.',
  })

export const viewerApprovalOf = (
  activity: Pick<PullRequestActivity, 'reviews' | 'reviewsTruncated'> | null,
  newestHeadSha: string | null,
): SubmittedReview | null => {
  if (activity === null || activity.reviewsTruncated || newestHeadSha === null || newestHeadSha === '') {
    return null
  }
  const own = activity.reviews.filter(review => review.viewerDidAuthor === true && review.state !== 'commented')
  const [last] = own.toSorted((left, right) => left.createdAt.epochMilliseconds - right.createdAt.epochMilliseconds).slice(-1)
  return last !== undefined && last.state === 'approved' && verdictFreshnessOf(last, newestHeadSha) === 'current' ? last : null
}

const visibleAcceptedReview = (review: PullRequestReviewState, facts: ReviewFacts): PullRequestReviewState['acceptedReview'] => {
  const accepted = review.acceptedReview
  return accepted !== null && accepted.commitSha === facts.detailHeadSha && (facts.newestHeadSha === null || facts.newestHeadSha === accepted.commitSha)
    ? accepted
    : null
}

export const acceptedReviewAfterWrite = (
  review: PullRequestReviewState,
  write: Extract<PullRequestReviewWrite, { readonly _tag: 'SubmitReview' }>,
): PullRequestReviewState['acceptedReview'] =>
  write.verdict === 'comment' ? review.acceptedReview : { verdict: write.verdict, commitSha: write.expectedHeadSha }

export const finishReviewRequired = (review: PullRequestReviewState, facts: ReviewFacts): boolean =>
  review.drafts.comments.length > 0 ||
  (fieldTextOf(review, { _tag: 'Summary' }) ?? '').trim() !== '' ||
  review.drafts.texts.some(({ field }) => field._tag === 'Line') ||
  review.shownShas.some(sha => sha !== facts.detailHeadSha)

export const quickApprovalStandingOf = (review: PullRequestReviewState, facts: ReviewFacts): QuickApprovalStanding => {
  if (!facts.pullRequestOpen || !facts.verdicts.includes('approve') || facts.dialogOpen) {
    return { _tag: 'Unavailable' }
  }
  if (review.approvalSettledElsewhere) {
    return blocked({ _tag: 'ApprovalElsewhere' })
  }
  const unanswered = unansweredWriteOf(review, 'summary')
  const accepted = visibleAcceptedReview(review, facts)
  if (accepted?.verdict === 'approve' || (accepted === null && facts.viewerApproved)) {
    return unanswered !== null && unanswered._tag === 'SubmitReview' && unanswered.verdict !== 'comment'
      ? blocked({ _tag: 'ReviewBusy' })
      : { _tag: 'Approved' }
  }
  if (finishReviewRequired(review, facts)) {
    return { _tag: 'FinishReview' }
  }
  const commit = facts.detailHeadSha
  if (commit === null || commit === '') {
    return blocked({ _tag: 'CommitUnknown' })
  }
  if (facts.diff._tag === 'Read' && facts.headSha !== null && facts.headSha !== '' && facts.headSha !== commit) {
    return blocked({ _tag: 'DiffOnOtherCommit', diffHeadSha: facts.headSha, pageHeadSha: commit })
  }
  const next = newCommitsOfReview(review, facts)
  const loading = facts.loadingNewCommits || facts.newCommits === 'loading' || next.newCommits === 'loading'
  const newestMoved = facts.newestHeadSha !== null && facts.newestHeadSha !== '' && facts.newestHeadSha !== commit
  if (facts.newCommits !== 'none' || next.newCommits !== 'none' || newestMoved || loading) {
    return blocked({ _tag: 'NewCommits', loading })
  }
  if (facts.detailReading) {
    return blocked({ _tag: 'ReadingAgain' })
  }
  if (isTaskRunning(taskOf(review, 'summary')) || unanswered !== null) {
    return blocked({ _tag: 'ReviewBusy' })
  }
  return { _tag: 'Ready', commit }
}

export const headerOffersLoadNewCommits = (review: PullRequestReviewState, facts: ReviewFacts): boolean => {
  const standing = quickApprovalStandingOf(review, facts)
  if (standing._tag !== 'Blocked') {
    return false
  }
  const block = standing.block
  return (block._tag === 'NewCommits' || block._tag === 'DiffOnOtherCommit') && !(facts.diffOnScreen && facts.newCommits !== 'none')
}

export const quickApprovalShowsLoadFailure = (review: PullRequestReviewState, facts: ReviewFacts, loadFailure: string | null): boolean => {
  if (loadFailure === null) {
    return false
  }
  const standing = quickApprovalStandingOf(review, facts)
  return standing._tag === 'Blocked' && (standing.block._tag === 'NewCommits' || standing.block._tag === 'DiffOnOtherCommit')
}

export const quickApprovalClickOf = (review: PullRequestReviewState, facts: ReviewFacts): QuickApprovalClick => {
  const standing = quickApprovalStandingOf(review, facts)
  if (review.approvalArmedOn !== null) {
    if (standing._tag !== 'Ready' || standing.commit !== review.approvalArmedOn) {
      return { _tag: 'Cancel' }
    }
    return confirmGuardSecondPress(review.approvalConfirmable) === 'confirm' ? { _tag: 'Send', commit: standing.commit } : { _tag: 'Ignore' }
  }
  return standing._tag === 'Ready' ? { _tag: 'Arm', commit: standing.commit } : { _tag: 'Ignore' }
}

export const cancelQuickApprovalArmed = <Review extends Pick<PullRequestReviewState, 'approvalArmedOn' | 'approvalConfirmable'>>(review: Review): Review =>
  review.approvalArmedOn === null && !review.approvalConfirmable ? review : { ...review, approvalArmedOn: null, approvalConfirmable: false }

export const clearAcceptedReview = <Review extends Pick<PullRequestReviewState, 'acceptedReview'>>(review: Review): Review => ({
  ...review,
  acceptedReview: null,
})

export const resetQuickApproval = <
  Review extends Pick<PullRequestReviewState, 'approvalArmedOn' | 'approvalConfirmable' | 'approvalSentOn' | 'acceptedReview' | 'approvalSettledElsewhere'>,
>(
  review: Review,
): Review => ({
  ...review,
  approvalArmedOn: null,
  approvalConfirmable: false,
  approvalSentOn: null,
  acceptedReview: null,
  approvalSettledElsewhere: false,
})

export const settleQuickApproval = (review: PullRequestReviewState, facts: ReviewFacts): PullRequestReviewState => {
  let next = review
  if (next.approvalArmedOn !== null) {
    const standing = quickApprovalStandingOf(next, facts)
    if (standing._tag !== 'Ready' || standing.commit !== next.approvalArmedOn) {
      next = cancelQuickApprovalArmed(next)
    }
  }
  if (next.acceptedReview !== null && visibleAcceptedReview(next, facts) === null) {
    next = clearAcceptedReview(next)
  }
  const unanswered = unansweredWriteOf(next, 'summary')
  if (
    unanswered !== null &&
    unanswered._tag === 'SubmitReview' &&
    unanswered.verdict === 'approve' &&
    unanswered.body.trim() === '' &&
    unanswered.comments.length === 0 &&
    next.dialog !== 'submit' &&
    facts.viewerApproved &&
    facts.newestHeadSha !== null &&
    unanswered.expectedHeadSha === facts.newestHeadSha
  ) {
    const key = writeTaskKey(unanswered)
    next = {
      ...next,
      drafts: { ...next.drafts, unanswered: next.drafts.unanswered.filter(write => writeTaskKey(write) !== key) },
      tasks: next.tasks.filter(task => task.key !== key),
    }
  }
  if (next.approvalSentOn !== null && !isTaskRunning(taskOf(next, 'summary')) && unansweredWriteOf(next, 'summary') === null) {
    next = { ...next, approvalSentOn: null }
  }
  return next
}

export const quickApprovalWriteAccepted = (review: PullRequestReviewState, write: PullRequestReviewWrite): PullRequestReviewState | null => {
  if (write._tag !== 'SubmitReview' || review.approvalSentOn === null || write.expectedHeadSha !== review.approvalSentOn) {
    return null
  }
  const key = writeTaskKey(write)
  return {
    ...review,
    tasks: review.tasks.filter(task => task.key !== key),
    drafts: { ...review.drafts, unanswered: review.drafts.unanswered.filter(held => writeTaskKey(held) !== key) },
    approvalArmedOn: null,
    approvalConfirmable: false,
    approvalSentOn: null,
    acceptedReview: acceptedReviewAfterWrite(review, write),
    shownShas: review.dialog === 'submit' ? review.shownShas : [],
  }
}
