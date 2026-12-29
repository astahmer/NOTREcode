import type { Html } from '@effect/ui/html'
import { iconMasks } from '@notrecode/web-plugin/icons'
import type { AggregatePullRequestState } from '../../domain/current-pull-request.ts'
import type { CheckOutcome } from '../../domain/checks-rollup.ts'
import type { ReviewerState } from '../../domain/pull-request-detail.ts'
import type { VerdictFreshness } from '../../domain/verdict-freshness.ts'
import type { ChecksState, PullRequestListEntry, ReviewDecision } from '../../domain/pull-request.ts'
import { css } from '@notrecode/design/css'
import { pullRequestGlyphs } from './pull-request-glyphs.ts'

export type PullRequestDisplayState = 'open' | 'draft' | 'closed' | 'merged'

// oxlint-disable-next-line antislop/no-export-bag -- the status icon family: the row, detail, reviewer and conversation views and the icon tests share state labels, tones, review, checks and conflict glyphs
export const pullRequestDisplayState = (entry: Pick<PullRequestListEntry, 'state' | 'isDraft'>): PullRequestDisplayState =>
  entry.state === 'open' && entry.isDraft ? 'draft' : entry.state

const displayStateLabels = {
  open: 'Open',
  draft: 'Draft',
  closed: 'Closed',
  merged: 'Merged',
} satisfies Readonly<Record<PullRequestDisplayState, string>>

export const pullRequestStateLabel = (state: PullRequestDisplayState): string => displayStateLabels[state]

export const checksStateLabel = (checks: ChecksState): string | null => {
  switch (checks) {
    case 'passing':
      return 'All checks have passed'
    case 'failing':
      return 'Some checks were not successful'
    case 'pending':
      return "Some checks haven't completed yet"
    case 'none':
      return null
  }
}

export const reviewDecisionLabel = (decision: ReviewDecision): string | null => {
  switch (decision) {
    case 'approved':
      return 'Approved'
    case 'changes-requested':
      return 'Changes requested'
    case 'review-required':
      return 'Awaiting review'
    case 'none':
      return null
  }
}

export const conflictLabelOf = (entry: Pick<PullRequestListEntry, 'state' | 'mergeability' | 'baseBranch'>): string | null =>
  entry.state === 'open' && entry.mergeability === 'conflicting' ? `Conflicts with ${entry.baseBranch}` : null

const tones = {
  open: css.class({ color: 'success' }),
  draft: css.class({ color: 'fg-muted' }),
  closed: css.class({ color: 'danger' }),
  merged: css.class({ color: 'accent' }),
  passing: css.class({ color: 'success' }),
  failing: css.class({ color: 'danger' }),
  pending: css.class({ color: 'warning' }),
  approved: css.class({ color: 'success' }),
  changesRequested: css.class({ color: 'danger' }),
  reviewRequired: css.class({ color: 'fg-subtle' }),
  subtle: css.class({ color: 'fg-subtle' }),
}

const styles = {
  stateIcon: css.class({ position: 'relative', display: 'inline-flex', flex: 'none' }),
  conflictMark: css.class({
    position: 'absolute',
    right: '-4px',
    bottom: '-4px',
    display: 'inline-flex',
    padding: 'px',
    borderRadius: 'xs',
    backgroundColor: 'bg',
    color: 'danger',
  }),
}

const stateGlyphs = {
  open: pullRequestGlyphs.open,
  draft: pullRequestGlyphs.draft,
  closed: pullRequestGlyphs.closed,
  merged: pullRequestGlyphs.merged,
} satisfies Readonly<Record<PullRequestDisplayState, string>>

export const pullRequestStateTones = {
  open: tones.open,
  draft: tones.draft,
  closed: tones.closed,
  merged: tones.merged,
} satisfies Readonly<Record<PullRequestDisplayState, string>>

const LabelledGlyph = <M>(h: Html.H<M>, options: { readonly glyph: string; readonly tone: string; readonly label: string }) =>
  h.span.class(`${options.glyph} ${options.tone}`).attr('role', 'img').attr('aria-label', options.label).attr('data-tip', options.label)

export const PullRequestStateIcon = <M>(h: Html.H<M>, entry: Pick<PullRequestListEntry, 'state' | 'isDraft' | 'mergeability' | 'baseBranch'>) => {
  const state = pullRequestDisplayState(entry)
  const conflict = conflictLabelOf(entry)
  return h.span
    .class(styles.stateIcon)
    .attr('data-pull-request-state', state)
    .children(
      LabelledGlyph(h, { glyph: stateGlyphs[state], tone: pullRequestStateTones[state], label: pullRequestStateLabel(state) }),
      conflict !== null &&
        h.span
          .class(styles.conflictMark)
          .attr('data-pull-request-conflict', '')
          .children(LabelledGlyph(h, { glyph: pullRequestGlyphs.conflict, tone: tones.closed, label: conflict })),
    )
}

export const WAITING_FOR_FORGE_STATE_LABEL = 'Waiting for forge state'

export const WaitingForForgeStateIcon = <M>(h: Html.H<M>) =>
  LabelledGlyph(h, { glyph: iconMasks.clock, tone: tones.subtle, label: WAITING_FOR_FORGE_STATE_LABEL }).attr('data-pull-request-state', 'unknown')

export const AggregateStateGlyph = <M>(h: Html.H<M>, state: AggregatePullRequestState) =>
  h.span
    .class(state === 'unknown' ? `${iconMasks.clock} ${tones.subtle}` : `${stateGlyphs[state]} ${pullRequestStateTones[state]}`)
    .attr('aria-hidden', 'true')
    .attr('data-pull-request-state', state)

const checksGlyphs = {
  passing: { glyph: pullRequestGlyphs.checksPassing, tone: tones.passing },
  failing: { glyph: pullRequestGlyphs.checksFailing, tone: tones.failing },
  pending: { glyph: pullRequestGlyphs.checksPending, tone: tones.pending },
} as const

export const ChecksStateIcon = <M>(h: Html.H<M>, checks: ChecksState) => {
  const label = checksStateLabel(checks)
  return checks === 'none' || label === null ? false : LabelledGlyph(h, { ...checksGlyphs[checks], label }).attr('data-checks-state', checks)
}

const reviewGlyphs = {
  approved: { glyph: pullRequestGlyphs.reviewApproved, tone: tones.approved },
  'changes-requested': { glyph: pullRequestGlyphs.reviewChangesRequested, tone: tones.changesRequested },
  'review-required': { glyph: pullRequestGlyphs.reviewRequired, tone: tones.reviewRequired },
} as const

export const ReviewDecisionIcon = <M>(h: Html.H<M>, decision: ReviewDecision) => {
  const label = reviewDecisionLabel(decision)
  return decision === 'none' || label === null ? false : LabelledGlyph(h, { ...reviewGlyphs[decision], label }).attr('data-review-decision', decision)
}

const checkStatusLabel = (status: CheckOutcome): string => {
  switch (status) {
    case 'success':
      return 'Successful'
    case 'failure':
      return 'Failed'
    case 'cancelled':
      return 'Cancelled'
    case 'pending':
      return 'In progress'
    case 'action-required':
      return 'Waiting for an action'
    case 'neutral':
      return 'Neutral'
    case 'skipped':
      return 'Skipped'
  }
}

const checkStatusGlyphs = {
  success: { glyph: pullRequestGlyphs.checksPassing, tone: tones.passing },
  failure: { glyph: pullRequestGlyphs.checksFailing, tone: tones.failing },
  cancelled: { glyph: pullRequestGlyphs.checkCancelled, tone: tones.failing },
  pending: { glyph: pullRequestGlyphs.checksPending, tone: tones.pending },
  'action-required': { glyph: pullRequestGlyphs.checkActionRequired, tone: tones.pending },
  neutral: { glyph: pullRequestGlyphs.checkNeutral, tone: tones.subtle },
  skipped: { glyph: pullRequestGlyphs.checkSkipped, tone: tones.subtle },
} satisfies Readonly<Record<CheckOutcome, { readonly glyph: string; readonly tone: string }>>

export const CheckStatusIcon = <M>(h: Html.H<M>, status: CheckOutcome) =>
  LabelledGlyph(h, { ...checkStatusGlyphs[status], label: checkStatusLabel(status) }).attr('data-check-status', status)

export const BEFORE_LATEST_COMMITS = ', before the latest commits'

const reviewerStateName = (state: ReviewerState): string => {
  switch (state) {
    case 'approved':
      return 'Approved'
    case 'changes-requested':
      return 'Changes requested'
    case 'commented':
      return 'Commented'
    case 'pending-request':
      return 'Review requested'
  }
}

const reviewerStateGlyphs = {
  approved: { glyph: pullRequestGlyphs.reviewApproved, tone: tones.approved },
  'changes-requested': { glyph: pullRequestGlyphs.reviewChangesRequested, tone: tones.changesRequested },
  commented: { glyph: pullRequestGlyphs.reviewCommented, tone: tones.subtle },
  'pending-request': { glyph: pullRequestGlyphs.reviewRequired, tone: tones.reviewRequired },
} satisfies Readonly<Record<ReviewerState, { readonly glyph: string; readonly tone: string }>>

export const reviewerStateLabel = (state: ReviewerState, freshness: VerdictFreshness | null): string =>
  freshness === 'before-latest-commits' ? `${reviewerStateName(state)}${BEFORE_LATEST_COMMITS}` : reviewerStateName(state)

export const ReviewerStateIcon = <M>(h: Html.H<M>, state: ReviewerState, freshness: VerdictFreshness | null) => {
  const { glyph, tone } = reviewerStateGlyphs[state]
  return LabelledGlyph(h, {
    glyph,
    tone: freshness === null || freshness === 'current' ? tone : tones.subtle,
    label: reviewerStateLabel(state, freshness),
  })
    .attr('data-reviewer-state', state)
    .attr('data-pr-verdict-freshness', freshness ?? undefined)
}
