import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { css } from '@notrecode/design/css'
import { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import type { ActivityDisplay, ReviewContext } from '../pull-request-review/review-context.ts'
import { HandoffFeedback } from '../pull-request-review/remark-view.ts'
import { handoffButtonStyle } from './handoff-button-style.ts'
import { HandoffMessage } from './handoff-message.ts'
import { openFindingsOf } from './handoff-messages.ts'
import { fixAllButtonWordsOf, handoffButtonBlockedBy, handoffButtonBusyOf, handoffProblemOf } from './handoff-state.ts'
import type { HandoffSubject } from './handoff-state.ts'

type H = Html.H<PullRequestDetailPanelMessage>

const styles = {
  group: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.5, minWidth: 0 }),
}

export const FixAllRemarks = (h: H, options: { readonly activity: ActivityDisplay; readonly context: ReviewContext }) => {
  const view = options.context.handoffView
  if (view === null || options.activity._tag !== 'Found') {
    return null
  }
  const subject: HandoffSubject = { _tag: 'OpenRemarks' }
  const problem = handoffProblemOf(view, subject)
  const open = openFindingsOf(options.activity.activity, options.context.review)
  if (open.findings.length === 0) {
    return problem?.kind._tag === 'NoOpenRemark'
      ? h.div
          .class(styles.group)
          .attr('data-pr-fix-all-remarks-area', '')
          .children(HandoffFeedback(h, subject, 'open-remarks', options.context))
      : null
  }
  const words = fixAllButtonWordsOf(view.targets, open.findings.length, open.missing)
  const busy = handoffButtonBusyOf(view, subject)
  const blocked = handoffButtonBlockedBy(view)
  return h.div
    .class(styles.group)
    .attr('data-pr-fix-all-remarks-area', '')
    .children(
      h.button
        .attr('type', 'button')
        .class(`${buttonClasses.secondarySm} ${handoffButtonStyle}`)
        .attr('data-tip', words.tip)
        .attr('aria-description', words.tip)
        .attr('data-pr-fix-all-remarks', '')
        .attr('aria-haspopup', words.hasPopup ? 'dialog' : undefined)
        .attr('aria-busy', String(busy))
        .attr('aria-disabled', blocked ? 'true' : undefined)
        .on('click', PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.Pressed({ subject }) }))
        .children(words.label),
      problem?.kind._tag !== 'NoOpenRemark' && HandoffFeedback(h, subject, 'open-remarks', options.context),
    )
}
