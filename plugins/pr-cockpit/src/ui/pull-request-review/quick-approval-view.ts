import { confirmGuardRepeatedKey } from '../pull-request-actions/inline-confirm.ts'
import { oneCommitCoverageTextOf } from '../pull-request-commits/commits-state.ts'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { css } from '@notrecode/design/css'
import { ReviewMessage } from './pull-request-review-message.ts'
import { isTaskRunning, taskOf } from './pull-request-review-state.ts'
import type { ReviewContext, ReviewH } from './review-context.ts'
import { reviewing } from './review-context.ts'
import { handoffButtonStyle } from '../pull-request-handoff/handoff-button-style.ts'
import { NewCommitsNotice } from './review-notices.ts'
import {
  APPROVAL_DOES_NOT_COUNT_TEXT,
  headerOffersLoadNewCommits,
  QuickApprovalResultRef,
  quickApprovalBlockText,
  quickApprovalCommitText,
  quickApprovalShowsLoadFailure,
  quickApprovalStandingOf,
} from './quick-approval.ts'

const styles = {
  quick: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, minWidth: 0, maxWidth: '100%' }),
  button: css.class({ minWidth: 0, maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' }),
  sentence: css.class({ margin: 0, minWidth: 0, maxWidth: '100%', color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  approved: css.class({
    minWidth: 0,
    maxWidth: '100%',
    color: 'success-ink',
    fontSize: 'sm',
    fontWeight: 'medium',
    overflowWrap: 'anywhere',
  }),
  problem: css.class({ margin: 0, minWidth: 0, maxWidth: '100%', color: 'danger-ink', fontSize: 'sm', overflowWrap: 'anywhere' }),
}

const Advisory = (h: ReviewH, context: ReviewContext) =>
  !context.permissions.approvalCounts && h.p.class(styles.sentence).attr('data-pr-approval-advisory', '').children(APPROVAL_DOES_NOT_COUNT_TEXT)

const loadState = (loading: boolean): 'loading' | 'waiting' => (loading ? 'loading' : 'waiting')

export const QuickApproval = (h: ReviewH, context: ReviewContext) => {
  const { review, facts } = context
  const standing = quickApprovalStandingOf(review, facts)
  if (standing._tag === 'Unavailable') {
    return null
  }
  if (standing._tag === 'Approved') {
    return h.div
      .class(styles.quick)
      .children(
        h.span
          .class(styles.approved)
          .attr('data-pr-quick-approval', 'approved')
          .attr('role', 'status')
          .attr('tabindex', '-1')
          .ref(QuickApprovalResultRef)
          .children('You approved'),
        Advisory(h, context),
      )
  }
  if (standing._tag === 'FinishReview') {
    return h.div.class(styles.quick).children(
      h.button
        .attr('type', 'button')
        .class(`${buttonClasses.secondarySm} ${styles.button}`)
        .attr('data-pr-quick-approval', 'finish-review')
        .attr('aria-haspopup', 'dialog')
        .on('click', reviewing(ReviewMessage.OpenedDialog({ dialog: 'submit' })))
        .children('Finish review'),
      Advisory(h, context),
    )
  }
  const running = isTaskRunning(taskOf(review, 'summary'))
  const coverage = oneCommitCoverageTextOf(context.shownDiff)
  const sending = review.approvalSentOn !== null && running
  const armed = standing._tag === 'Ready' && review.approvalArmedOn === standing.commit
  const label = sending ? 'Approving…' : armed ? 'Confirm approve?' : 'Approve'
  const disabled = sending || standing._tag !== 'Ready'
  const restingState = armed ? 'confirm' : standing._tag === 'Blocked' ? 'blocked' : 'approve'
  const state = sending ? 'sending' : restingState
  const button = h.button
    .attr('type', 'button')
    .class(`${buttonClasses.secondarySm} ${styles.button} ${handoffButtonStyle}`)
    .attr('data-pr-quick-approval', state)
    .attr('aria-disabled', String(disabled))
    .attr('aria-busy', String(sending))
    .attr('data-pr-quick-approval-block', standing._tag === 'Blocked' ? standing.block._tag : undefined)
    .on('click', reviewing(ReviewMessage.ClickedQuickApproval()))
    .on('blur', reviewing(ReviewMessage.CancelledQuickApproval()))
    .on(
      'keydown',
      ({ key, repeat }) => (key === 'Escape' || confirmGuardRepeatedKey(key, repeat) ? reviewing(ReviewMessage.CancelledQuickApproval()) : undefined),
      {
        preventDefault: true,
      },
    )
    .children(label)
  const block = standing._tag === 'Blocked' ? standing.block : null
  const loadable = headerOffersLoadNewCommits(review, facts)
  const loadLoading = block?._tag === 'NewCommits' ? block.loading : facts.loadingNewCommits || facts.newCommits === 'loading'
  const loadFailure = quickApprovalShowsLoadFailure(review, facts, context.loadFailure)
    ? h.p
        .class(styles.problem)
        .attr('role', 'alert')
        .attr('data-pr-quick-approval-load-failure', '')
        .children(`The new commits could not be loaded: ${context.loadFailure}`)
    : null
  const status = (() => {
    if (sending && review.approvalSentOn !== null) {
      return h.p
        .class(styles.sentence)
        .attr('role', 'status')
        .attr('data-pr-quick-approval-status', '')
        .children(`Sending the approval to commit ${review.approvalSentOn.slice(0, 7)}.`)
    }
    if (armed && standing._tag === 'Ready') {
      return h.p
        .class(styles.sentence)
        .attr('role', 'status')
        .attr('data-pr-quick-approval-status', '')
        .children(`${quickApprovalCommitText(standing.commit)}${coverage === null ? '' : ` ${coverage}`}`)
    }
    if (block !== null && block._tag !== 'ReviewBusy') {
      return h.p.class(styles.sentence).attr('role', 'status').attr('data-pr-quick-approval-status', '').children(quickApprovalBlockText(block))
    }
    return null
  })()
  return h.div
    .class(styles.quick)
    .attr('data-pr-quick-approval-block', block === null ? undefined : block._tag)
    .children(
      button,
      status,
      loadable &&
        NewCommitsNotice(h, loadState(loadLoading), {
          message: null,
          marker: 'data-pr-quick-approval-load',
        }),
      loadFailure,
      Advisory(h, context),
    )
}
