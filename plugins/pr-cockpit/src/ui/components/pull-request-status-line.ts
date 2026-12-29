import type { Html } from '@effect/ui/html'
import type { PermittedPullRequestActions } from '../../domain/forge-capabilities.ts'
import { nextPullRequestAction } from '../../domain/next-action.ts'
import type { NextPullRequestAction } from '../../domain/next-action.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import type { ChecksState } from '../../domain/pull-request.ts'
import { css } from '@notrecode/design/css'

export type PullRequestStatusFacts = Pick<PullRequestDetail, 'state' | 'isDraft' | 'mergeability' | 'merge'>

type StatusLineTone = 'success' | 'waiting' | 'danger' | 'neutral'

export interface PullRequestStatusLine {
  readonly action: NextPullRequestAction
  readonly label: string
  readonly tone: StatusLineTone
}

export const pullRequestStatusLine = (detail: PullRequestStatusFacts, permitted: PermittedPullRequestActions, checks: ChecksState): PullRequestStatusLine => {
  const action = nextPullRequestAction({ ...detail, checksState: checks }, permitted)
  if (detail.state === 'merged') {
    return { action, label: 'Merged', tone: 'neutral' }
  }
  if (detail.state === 'closed') {
    return { action, label: 'Closed without merging', tone: 'neutral' }
  }
  switch (action) {
    case 'resolve':
      return { action, label: 'Has conflicts', tone: 'danger' }
    case 'ready':
      return { action, label: 'Draft', tone: 'neutral' }
    case 'fix':
      return { action, label: 'Checks failing', tone: 'danger' }
    case 'merge':
      return detail.merge.status === 'blocked'
        ? { action, label: 'Merging is blocked by the repository’s rules', tone: 'waiting' }
        : { action, label: 'Ready to merge', tone: 'success' }
    case 'none':
      if (detail.isDraft) {
        return { action, label: 'Draft', tone: 'neutral' }
      }
      return checks === 'pending'
        ? { action, label: 'Checks running', tone: 'waiting' }
        : { action, label: 'Waiting for someone who can merge', tone: 'waiting' }
  }
}

const styles = {
  statusLine: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium' }),
  compact: css.class({ fontSize: 'sm' }),
}

const statusLineTones = {
  success: css.class({ color: 'success-ink' }),
  waiting: css.class({ color: 'warning-ink' }),
  danger: css.class({ color: 'danger-ink' }),
  neutral: css.class({ color: 'fg-muted' }),
} satisfies Readonly<Record<StatusLineTone, string>>

export const PullRequestStatusLineText = <M>(h: Html.H<M>, options: { readonly status: PullRequestStatusLine; readonly compact?: boolean }) =>
  h.p
    .class(`${styles.statusLine} ${options.compact === true ? styles.compact : ''} ${statusLineTones[options.status.tone]}`)
    .attr('data-pr-status-line', options.status.action)
    .attr('data-pr-status-tone', options.status.tone)
    .children(options.status.label)
