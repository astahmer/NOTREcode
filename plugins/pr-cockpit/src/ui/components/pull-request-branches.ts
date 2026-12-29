import type { Html } from '@effect/ui/html'
import { headBranchLabelOf } from '../../domain/pull-request-branch-checkout.ts'
import type { PullRequestHead } from '../../domain/pull-request-branch-checkout.ts'
import type { PullRequestListEntry } from '../../domain/pull-request.ts'
import { css } from '@notrecode/design/css'

const styles = {
  full: css.class({ fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' }),
  shortened: css.class({
    position: 'relative',
    zIndex: 1,
    display: 'inline-grid',
    gridTemplateColumns: 'minmax(0, max-content) max-content minmax(0, max-content)',
    minWidth: 0,
    fontFamily: 'mono',
    fontSize: 'xs',
  }),
  clickable: css.class({ cursor: 'pointer' }),
  shortenedBranch: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  shortenedArrow: css.class({ whiteSpace: 'pre' }),
}

export interface PullRequestBranchesOptions {
  readonly pullRequest: PullRequestHead & Pick<PullRequestListEntry, 'baseBranch'>
  readonly form: 'full' | 'shortened'
  readonly clickable?: boolean
}

const accessibleHeadOf = (head: PullRequestHead): string =>
  head.isCrossRepository && head.headRepositoryOwner === null ? `${head.headBranch} from a deleted account` : headBranchLabelOf(head)

export const branchesLabelOf = (pullRequest: PullRequestBranchesOptions['pullRequest']): string =>
  `${pullRequest.baseBranch} ← ${headBranchLabelOf(pullRequest)}`

export const PullRequestBranches = <M>(h: Html.H<M>, { pullRequest, form, clickable = false }: PullRequestBranchesOptions) => {
  const { baseBranch, headBranch } = pullRequest
  if (baseBranch === '' || headBranch === '') {
    return false
  }
  const label = branchesLabelOf(pullRequest)
  const branches = h.span
    .attr('role', 'img')
    .attr('aria-label', `Merging ${accessibleHeadOf(pullRequest)} into ${baseBranch}`)
    .attr('data-pr-branches', '')
  return form === 'full'
    ? branches.class(styles.full, clickable && styles.clickable).children(label)
    : branches
        .class(styles.shortened, clickable && styles.clickable)
        .attr('data-tip', label)
        .children(
          h.span.class(styles.shortenedBranch).attr('data-pr-base-branch', '').children(baseBranch),
          h.span.class(styles.shortenedArrow).children(' ← '),
          h.span.class(styles.shortenedBranch).attr('data-pr-head-branch', '').children(headBranchLabelOf(pullRequest)),
        )
}
