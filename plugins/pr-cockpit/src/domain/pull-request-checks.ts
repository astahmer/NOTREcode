import { Schema } from 'effect'
import { CheckOutcome, rollupChecksState } from './checks-rollup.ts'
import { ChecksState } from './pull-request.ts'

export const PullRequestCheck = Schema.Struct({
  name: Schema.String,
  workflow: Schema.NullOr(Schema.String),
  status: CheckOutcome,
  detailsUrl: Schema.NullOr(Schema.String),
  isRequired: Schema.NullOr(Schema.Boolean),
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
})
export type PullRequestCheck = typeof PullRequestCheck.Type

export const PullRequestChecks = Schema.Struct({
  headSha: Schema.String,
  checks: Schema.Array(PullRequestCheck),
  rollup: ChecksState,
})
export type PullRequestChecks = typeof PullRequestChecks.Type

// oxlint-disable-next-line antislop/no-export-bag -- the pull request checks model: contracts, forge strategies, details reads and UI views share the check schema, builder, sorting and count helpers
export const makePullRequestChecks = (headSha: string, checks: ReadonlyArray<PullRequestCheck>): PullRequestChecks => ({
  headSha,
  checks,
  rollup: rollupChecksState(checks.map(check => check.status)),
})

const statusRank = {
  failure: 0,
  cancelled: 1,
  'action-required': 2,
  pending: 3,
  success: 4,
  neutral: 5,
  skipped: 6,
} as const satisfies Readonly<Record<CheckOutcome, number>>

export const sortChecksFailingFirst = (checks: ReadonlyArray<PullRequestCheck>): ReadonlyArray<PullRequestCheck> =>
  checks.toSorted(
    (left, right) =>
      statusRank[left.status] - statusRank[right.status] ||
      Number(right.isRequired === true) - Number(left.isRequired === true) ||
      (left.workflow ?? '').localeCompare(right.workflow ?? '') ||
      left.name.localeCompare(right.name),
  )

export interface CheckStandingCounts {
  readonly failing: number
  readonly waiting: number
  readonly passing: number
  readonly skipped: number
}

export const countChecksByStanding = (checks: ReadonlyArray<PullRequestCheck>): CheckStandingCounts => {
  const count = (statuses: ReadonlyArray<CheckOutcome>) => checks.filter(check => statuses.includes(check.status)).length
  return {
    failing: count(['failure', 'cancelled']),
    waiting: count(['pending', 'action-required']),
    passing: count(['success']),
    skipped: count(['skipped', 'neutral']),
  }
}
