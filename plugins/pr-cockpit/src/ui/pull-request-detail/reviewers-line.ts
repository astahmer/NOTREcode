import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { panelIcons } from '@notrecode/web-plugin/panel'
import type { PullRequestReviewer, ReviewerState } from '../../domain/pull-request-detail.ts'
import { verdictFreshnessOf } from '../../domain/verdict-freshness.ts'
import { AuthorMark } from '../components/pull-request-meta.ts'
import { ReviewerStateIcon, reviewerStateLabel } from '../components/pull-request-status-icons.ts'
import { css } from '@notrecode/design/css'
import { ReviewMessage } from '../pull-request-review/pull-request-review-message.ts'
import { reviewing } from '../pull-request-review/review-context.ts'
import type { ReviewH } from '../pull-request-review/review-context.ts'

const REVIEWERS_LINE_LIMIT = 8

export type ReviewersChoice = 'unknown' | 'allowed' | 'none'

const reviewerStateOrder = {
  'changes-requested': 0,
  approved: 1,
  commented: 2,
  'pending-request': 3,
} satisfies Readonly<Record<ReviewerState, number>>

const orderedReviewers = (reviewers: ReadonlyArray<PullRequestReviewer>): ReadonlyArray<PullRequestReviewer> =>
  reviewers.toSorted((left, right) => reviewerStateOrder[left.state] - reviewerStateOrder[right.state])

const styles = {
  line: css.class({
    display: 'grid',
    gridTemplateColumns: '6rem minmax(0, 1fr)',
    alignItems: 'baseline',
    columnGap: 2,
    minHeight: '28px',
    minWidth: 0,
    margin: 0,
  }),
  label: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, color: 'fg-muted', fontSize: 'xs' }),
  labelText: css.class({ alignSelf: 'baseline' }),
  body: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 1.5, rowGap: 0.5, minWidth: 0 }),
  list: css.class({ display: 'contents' }),
  reviewer: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.5,
    minHeight: '28px',
    minWidth: 0,
    maxWidth: '100%',
    fontSize: 'sm',
  }),
  reviewerMain: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0, maxWidth: '100%' }),
  team: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  touchState: css.class({
    display: 'none',
    touch: { display: 'inline' },
    minWidth: 0,
    color: 'fg-muted',
    fontSize: 'xs',
    overflowWrap: 'anywhere',
  }),
  none: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  more: css.class({ flex: 'none' }),
  choice: css.class({ flex: 'none' }),
  reserved: css.class({ flex: 'none', visibility: 'hidden' }),
}

const Reviewer = (h: ReviewH, reviewer: PullRequestReviewer, newestHeadSha: string | null) => {
  const freshness = verdictFreshnessOf(reviewer, newestHeadSha)
  const state = reviewerStateLabel(reviewer.state, freshness)
  return h.li
    .key(`${reviewer.kind}:${reviewer.login}`)
    .class(styles.reviewer)
    .attr('data-pr-reviewer', reviewer.login)
    .children(
      h.span
        .class(styles.reviewerMain)
        .children(
          reviewer.kind === 'team'
            ? h.span.class(styles.team).attr('data-pr-team', '').children(reviewer.login)
            : AuthorMark(h, { login: reviewer.login, avatarUrl: '' }),
          ReviewerStateIcon(h, reviewer.state, freshness),
        ),
      h.span.class(styles.touchState).attr('data-pr-reviewer-state-words', '').attr('aria-hidden', 'true').children(state),
    )
}

export const ReviewersLine = (
  h: ReviewH,
  options: {
    readonly reviewers: ReadonlyArray<PullRequestReviewer>
    readonly newestHeadSha: string | null
    readonly choice: ReviewersChoice
    readonly allShown: boolean
  },
) => {
  const { reviewers, newestHeadSha, choice, allShown } = options
  const ordered = orderedReviewers(reviewers)
  const hiddenCount = Math.max(0, ordered.length - REVIEWERS_LINE_LIMIT)
  const shown = hiddenCount > 0 && !allShown ? ordered.slice(0, REVIEWERS_LINE_LIMIT) : ordered
  const expanded = hiddenCount > 0 && allShown
  return h.section
    .class(styles.line)
    .attr('aria-label', 'Reviewers')
    .attr('data-pr-section', 'reviewers')
    .children(
      h.span.class(styles.label).children(h.span.class(panelIcons.users).attr('aria-hidden', 'true'), h.span.class(styles.labelText).children('Reviewers')),
      h.div.class(styles.body).children(
        ordered.length === 0
          ? h.span.class(styles.none).children('None')
          : h.ul
              .class(styles.list)
              .attr('aria-label', 'Reviewers')
              .children(shown.map(reviewer => Reviewer(h, reviewer, newestHeadSha))),
        hiddenCount > 0 &&
          h.button
            .attr('type', 'button')
            .class(`${buttonClasses.ghostSm} ${styles.more}`)
            .attr('aria-expanded', String(expanded))
            .on('click', reviewing(ReviewMessage.ToggledAllReviewersShown()))
            .children(expanded ? 'Show fewer' : `+${hiddenCount} more`),
        choice === 'allowed'
          ? h.button
              .attr('type', 'button')
              .class(`${buttonClasses.ghostSm} ${styles.choice}`)
              .attr('aria-haspopup', 'dialog')
              .on('click', reviewing(ReviewMessage.OpenedDialog({ dialog: 'reviewers' })))
              .children('Choose reviewers')
          : choice === 'unknown'
            ? h.span
                .class(`${buttonClasses.ghostSm} ${styles.reserved}`)
                .attr('aria-hidden', 'true')
                .attr('data-pr-reviewers-reserved', '')
                .children('Choose reviewers')
            : null,
      ),
    )
}
