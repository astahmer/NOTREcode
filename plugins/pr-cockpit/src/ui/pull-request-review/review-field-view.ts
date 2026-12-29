import type { View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { isCommentBody } from '../../domain/pull-request-review.ts'
import { css } from '@notrecode/design/css'
import { reviewFieldKey, ReviewMessage } from './pull-request-review-message.ts'
import type { ReviewField } from './pull-request-review-message.ts'
import { isTaskRunning, taskOf, unansweredWriteOf } from './pull-request-review-state.ts'
import type { ReviewTask } from './pull-request-review-state.ts'
import { reviewing } from './review-context.ts'
import type { ReviewContext, ReviewH } from './review-context.ts'
import type { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { MaybeSentNotice } from './review-notices.ts'
import { writingFieldOf } from './writing-state.ts'
import { WritingFieldSurface } from './writing-field.ts'

export { ReviewFieldRef } from './writing-field.ts'

export const SUBMIT_REVIEW_DIALOG_ID = 'pull-request-submit-review'

export const LineAboveRef = Html.ref('LineAbove', 'button')
export const LineBelowRef = Html.ref('LineBelow', 'button')

const styles = {
  card: css.class({
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    '&:has(textarea:focus)': { borderColor: 'focus', $raw: { boxShadow: '0 0 0 1px var(--notre-color-focus)' } },
    '&[data-pr-review-failed]': { borderColor: 'danger' },
    '&[data-pr-review-failed]:has(textarea:focus)': { borderColor: 'danger' },
  }),
  form: css.class({ display: 'flex', flexDirection: 'column', margin: 0, minWidth: 0 }),
  summaryFrame: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  header: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 0.75,
    minWidth: 0,
    minHeight: '32px',
    paddingTop: 0.5,
    paddingRight: 0.75,
    paddingBottom: 0,
    paddingLeft: 1.5,
  }),
  headerLabel: css.class({ fontSize: 'xs', fontWeight: 'medium', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  headerLabelAccent: css.class({ color: 'accent-ink' }),
  headerActions: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, flex: 'none' }),
  chooseToggle: css.class({
    '&[aria-pressed="true"]': { backgroundColor: 'accent-subtle', color: 'accent-ink' },
    transitionProperty: 'background-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    _motionReduce: { transitionProperty: 'none' },
  }),
  middle: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0, paddingInline: 1.5, paddingBottom: 0.75 }),
  feedback: css.class({ minWidth: 0, paddingInline: 1.5, paddingBottom: 0.75 }),
  footer: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, minWidth: 0, padding: 0.75, paddingLeft: 1.5 }),
  footerEnd: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, marginLeft: 'auto' }),
  problem: css.class({ margin: 0, color: 'danger-ink', fontSize: 'sm', overflowWrap: 'anywhere' }),
}

export const reviewFieldCardClass = styles.card

export const TaskProblem = (h: ReviewH, task: ReviewTask | null, refusalNamesLoaded: boolean = false) => {
  const failure = task?.failure ?? null
  if (failure === null) {
    return null
  }
  return h.p
    .class(styles.problem)
    .attr('role', 'alert')
    .attr('data-pr-review-problem', task?.key)
    .children(
      failure._tag === 'HeadMoved'
        ? task?.key === 'summary' && refusalNamesLoaded
          ? 'This review was not sent: new commits arrived while it was being sent. They are loaded now: read them, then submit again.'
          : 'New commits were pushed since you read this diff.'
        : failure.message,
    )
}

export const ReviewTextArea = (
  h: ReviewH,
  options: {
    readonly field: ReviewField
    readonly text: string
    readonly label: string
    readonly placeholder: string
    readonly closes: boolean
    readonly context: ReviewContext
    readonly framed?: boolean
    readonly finalFocusOnClose?: string | null
  },
) => {
  const { field, text } = options
  const key = reviewFieldKey(field)
  const { context } = options
  const writing = writingFieldOf(context.review.writing, key)
  const field$ = WritingFieldSurface(h, {
    field,
    text,
    label: options.label,
    placeholder: options.placeholder,
    closes: options.closes,
    choosingLines: options.context.review.choosingLines !== null,
    pullRequest: context.pullRequest,
    pullRequestUrl: context.pullRequestUrl,
    mode: writing.mode,
    writing,
    people: context.writingPeople ?? [],
    finalFocus: options.finalFocusOnClose ?? (options.context.review.fieldToFocusOnClose === key ? SUBMIT_REVIEW_DIALOG_ID : null),
  })
  return options.framed === false ? field$ : h.div.class(`${styles.card} ${styles.summaryFrame}`).children(field$)
}

interface ReviewFieldHeader {
  readonly label: string
  readonly accent?: boolean
  readonly chooseLines?: { readonly pressed: boolean; readonly onPress: PullRequestDetailPanelMessage }
  readonly controls?: View.Input<PullRequestDetailPanelMessage>
}

export interface ReviewFieldFormOptions {
  readonly field: ReviewField
  readonly context: ReviewContext
  readonly text: string
  readonly label: string
  readonly placeholder: string
  readonly submit: string
  readonly submitting: string
  readonly closes: boolean
  readonly header?: ReviewFieldHeader
  readonly footerStart?: View.Input<PullRequestDetailPanelMessage> | null
  readonly secondaryAction?: View.Input<PullRequestDetailPanelMessage> | null
  readonly feedback?: View.Input<PullRequestDetailPanelMessage> | null
  readonly submitDisabled?: boolean
}

export const ReviewFieldForm = (h: ReviewH, options: ReviewFieldFormOptions) => {
  const { field, text } = options
  const key = reviewFieldKey(field)
  const { context } = options
  const task = taskOf(context.review, key)
  const running = isTaskRunning(task)
  const failed = task !== null && task.failure !== null
  const hasMiddle = failed || unansweredWriteOf(context.review, key) !== null
  const { header } = options
  return h.form
    .class(`${styles.card} ${styles.form}`)
    .attr('novalidate', '')
    .attr('data-pr-review-form', field._tag)
    .attr('data-pr-review-failed', failed ? '' : undefined)
    .attr('aria-busy', String(running))
    .on('submit', () => reviewing(ReviewMessage.SubmittedField({ field })))
    .children(
      header !== undefined &&
        h.div.class(styles.header).children(
          h.span
            .class(`${styles.headerLabel} ${header.accent === true ? styles.headerLabelAccent : ''}`)
            .attr('data-pr-review-label', '')
            .children(header.label),
          h.div
            .class(styles.headerActions)
            .children(
              header.chooseLines !== undefined &&
                h.button
                  .attr('type', 'button')
                  .class(`${buttonClasses.ghostXs} ${phoneTargets} ${styles.chooseToggle}`)
                  .attr('aria-pressed', String(header.chooseLines.pressed))
                  .on('click', header.chooseLines.onPress)
                  .children('Choose lines'),
              header.controls,
            ),
        ),
      ReviewTextArea(h, { ...options, framed: false }),
      hasMiddle && h.div.class(styles.middle).children(TaskProblem(h, task), MaybeSentNotice(h, context, key)),
      options.feedback !== undefined && options.feedback !== null && h.div.class(styles.feedback).children(options.feedback),
      h.div.class(styles.footer).children(
        options.footerStart !== undefined && options.footerStart !== null && options.footerStart,
        h.div.class(styles.footerEnd).children(
          options.secondaryAction !== undefined && options.secondaryAction !== null && options.secondaryAction,
          options.closes &&
            h.button
              .attr('type', 'button')
              .class(`${buttonClasses.ghostSm} ${phoneTargets}`)
              .on('click', reviewing(ReviewMessage.ClosedField({ field })))
              .children('Cancel'),
          h.button
            .attr('type', 'submit')
            .class(`${buttonClasses.primarySm} ${phoneTargets}`)
            .attr('aria-busy', String(running && options.submitDisabled !== true))
            .disabled(running || !isCommentBody(text) || unansweredWriteOf(context.review, key) !== null || options.submitDisabled === true)
            .children(running ? options.submitting : options.submit),
        ),
      ),
    )
}
