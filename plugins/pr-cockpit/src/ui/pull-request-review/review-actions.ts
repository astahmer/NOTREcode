import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { css } from '@notrecode/design/css'
import { ReviewMessage } from './pull-request-review-message.ts'
import { isTaskRunning, taskOf } from './pull-request-review-state.ts'
import { reviewing } from './review-context.ts'
import type { ReviewContext, ReviewH } from './review-context.ts'
import { TaskProblem } from './review-field-view.ts'
import { QuickApproval } from './quick-approval-view.ts'

const styles = {
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  actions: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  control: css.class({ minWidth: 0, maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' }),
}

export const ReviewActions = (h: ReviewH, context: ReviewContext, inSummary: boolean) => {
  const kept = context.review.drafts.comments.length
  const task = taskOf(context.review, 'summary')
  const closed = context.review.dialog !== 'submit'
  const running = closed && isTaskRunning(task)
  const problem = closed && task !== null && task.failure !== null ? TaskProblem(h, task, context.refusalNamesLoadedCommit) : null
  if (context.permissions.verdicts.length > 0) {
    const label = running ? 'Submitting…' : kept === 0 ? 'Submit review' : `Submit review (${kept})`
    return h.div.class(styles.group).children(
      h.div
        .class(styles.actions)
        .attr('data-pr-review-actions', String(kept))
        .children(
          h.button
            .attr('type', 'button')
            .class(`${buttonClasses.secondarySm} ${styles.control}`)
            .attr('aria-haspopup', 'dialog')
            .attr('aria-busy', String(running))
            .on('click', reviewing(ReviewMessage.OpenedDialog({ dialog: 'submit' })))
            .children(label),
          QuickApproval(h, context),
        ),
      problem,
    )
  }
  const rightsFailure =
    inSummary && context.reviewRightsFailure !== null
      ? h.div
          .class(styles.actions)
          .attr('data-pr-review-actions-failed', '')
          .children(PanelParts.error(h, { message: `Your review rights could not be read: ${context.reviewRightsFailure}` }))
      : null
  if (rightsFailure === null && problem === null) {
    return false
  }
  return h.div.class(styles.group).children(rightsFailure, problem)
}
