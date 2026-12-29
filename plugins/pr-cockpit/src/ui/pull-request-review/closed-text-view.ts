import { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { ReviewMessage, reviewFieldKey } from './pull-request-review-message.ts'
import type { ClosedText } from './pull-request-review-message.ts'
import { reviewing } from './review-context.ts'
import type { ReviewContext, ReviewH } from './review-context.ts'
import { MaybeSentNotice } from './review-notices.ts'
import { reviewCardClasses } from './review-card-style.ts'
import { closedKindOf, closedLabelOf, closedPreviewOf, keptCommentAt } from './review-closed-texts.ts'
import { TaskProblem } from './review-field-view.ts'
import { taskOf } from './pull-request-review-state.ts'

export const ViewButtonRef = Html.ref('PullRequestViewButton', 'button')
export const ThreadReplyButtonRef = Html.ref('ThreadReplyButton', 'button')

const styles = {
  line: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    minWidth: 0,
    paddingBlock: 0.5,
    paddingInline: 0.75,
    fontFamily: 'sans',
    fontSize: 'sm',
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.5,
    minWidth: 0,
  }),
  textRow: css.class({ display: 'flex', alignItems: 'baseline', gap: 0.5, flex: '1 1 12rem', minWidth: 0 }),
  label: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  excerpt: css.class({
    flex: '1 1 0',
    minWidth: 0,
    overflow: 'hidden',
    color: 'fg',
    fontSize: 'sm',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  actions: css.class({ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.25, marginLeft: 'auto' }),
  warning: css.class({ margin: 0, color: 'warning-ink', fontSize: 'xs', overflowWrap: 'anywhere' }),
  lost: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    fontFamily: 'sans',
  }),
  lostNote: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  lostText: css.class({
    margin: 0,
    color: 'fg',
    fontSize: 'sm',
    lineHeight: 'base',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  lostActions: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75 }),
}

const DiscardButton = (h: ReviewH, closed: ClosedText, size: 'xs' | 'sm') =>
  h.button
    .attr('type', 'button')
    .class(`${size === 'sm' ? buttonClasses.ghostSm : buttonClasses.ghostXs} ${phoneTargets}`)
    .attr('data-pr-discard-closed', reviewFieldKey(closed.field))
    .on('click', reviewing(ReviewMessage.DiscardedFieldText({ field: closed.field })))
    .children('Discard')

const ContinueButton = (h: ReviewH, closed: ClosedText) =>
  h.button
    .attr('type', 'button')
    .class(`${buttonClasses.ghostXs} ${phoneTargets}`)
    .attr('data-pr-continue-closed', reviewFieldKey(closed.field))
    .on('click', reviewing(ReviewMessage.OpenedField({ field: closed.field, text: closed.text })))
    .children('Continue')

const LostClosedText = (
  h: ReviewH,
  options: {
    readonly closed: ClosedText
    readonly context: ReviewContext
    readonly note: string
    readonly kind: 'comment' | 'reply' | 'edit' | null
  },
) => {
  const { closed, context, note, kind } = options
  const key = reviewFieldKey(closed.field)
  return h.div
    .key(`lost-closed:${key}`)
    .class(`${reviewCardClasses.dashedCard} ${styles.lost} ${phoneTargets}`)
    .attr('data-pr-lost-text', kind ?? 'text')
    .attr('data-pr-closed-field', key)
    .children(
      h.p.class(styles.lostNote).children(note),
      h.p.class(styles.lostText).children(closed.text),
      TaskProblem(h, taskOf(context.review, key)),
      MaybeSentNotice(h, context, key),
      h.div.class(styles.lostActions).children(DiscardButton(h, closed, 'sm')),
    )
}

export const EditChangedWarning = (h: ReviewH, text: string) => h.p.class(styles.warning).attr('data-pr-edit-changed', '').children(text)

export const ClosedTextLine = (
  h: ReviewH,
  options: {
    readonly closed: ClosedText
    readonly context: ReviewContext
    readonly warning?: string | null
  },
) => {
  const { closed, context } = options
  const key = reviewFieldKey(closed.field)
  const keptOnAnchor = closed.field._tag === 'Line' && keptCommentAt(context.review.drafts, closed.field.anchor) !== null
  const kind = closedKindOf(closed, keptOnAnchor)
  return h.div
    .key(`closed:${key}`)
    .class(`${reviewCardClasses.card} ${styles.line} ${phoneTargets}`)
    .attr('data-pr-closed-text', kind)
    .attr('data-pr-closed-field', key)
    .children(
      h.div.class(styles.row).children(
        h.div
          .class(styles.textRow)
          .attr('data-pr-closed-text-row', '')
          .children(
            h.span.class(styles.label).attr('data-pr-closed-text-label', '').children(closedLabelOf(closed, keptOnAnchor)),
            h.span.class(styles.excerpt).attr('data-pr-closed-text-preview', '').children(closedPreviewOf(closed.text)),
          ),
        h.span.class(styles.actions).children(ContinueButton(h, closed), DiscardButton(h, closed, 'xs')),
      ),
      options.warning !== undefined && options.warning !== null && EditChangedWarning(h, options.warning),
      TaskProblem(h, taskOf(context.review, key)),
      MaybeSentNotice(h, context, key),
    )
}

export const LostClosedTextLine = LostClosedText
