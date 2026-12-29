import type { SubmittedReviewState } from './pull-request-activity.ts'
import type { ReviewerState } from './pull-request-detail.ts'

export type VerdictFreshness = 'current' | 'before-latest-commits' | 'unknown-head'

export const verdictFreshnessOf = (
  review: { readonly state: ReviewerState | SubmittedReviewState; readonly commitSha: string | null },
  headSha: string | null,
): VerdictFreshness | null => {
  if (review.state !== 'approved' && review.state !== 'changes-requested') {
    return null
  }
  if (headSha === null || headSha === '') {
    return 'unknown-head'
  }
  return review.commitSha === headSha ? 'current' : 'before-latest-commits'
}
