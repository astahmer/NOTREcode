import type { View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { diffLineRefOf, quotedLinesAt } from '../../domain/diff-placement.ts'
import type { ReviewAnchor } from '../../domain/pull-request-review.ts'
import type { PatchHunk, PatchLine } from '../../domain/unified-patch.ts'
import type { WhitespaceLine } from '../../domain/whitespace-changes.ts'
import { css } from '@notrecode/design/css'
import { lineGutterStyles } from '../pull-request-review/line-gutter-style.ts'
import { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { reviewFieldKey, ReviewMessage } from '../pull-request-review/pull-request-review-message.ts'
import type { LineField } from '../pull-request-review/pull-request-review-message.ts'
import { reviewing } from '../pull-request-review/review-context.ts'
import type { ReviewContext, ReviewH } from '../pull-request-review/review-context.ts'
import { HandoffFeedback } from '../pull-request-review/remark-view.ts'
import { handoffButtonStyle } from './handoff-button-style.ts'
import { HandoffMessage } from './handoff-message.ts'
import { handoffButtonBlockedBy, handoffButtonBusyOf } from './handoff-state.ts'
import { ChosenLinesMessage } from './chosen-lines-message.ts'
import {
  chooseLineLabelOf,
  chosenLineButtonKey,
  chosenLinesButtonWordsOf,
  chosenLinesLabelOf,
  chosenLinesSubjectOf,
  keptCommentAt,
  neighbourAnchorOf,
  stretchedAnchorTaken,
} from './chosen-lines-state.ts'
import type { ChosenLinesDirection } from './chosen-lines-state.ts'

const styles = {
  group: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.5, minWidth: 0 }),
  buttons: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.5, minWidth: 0 }),
  bar: css.class({ paddingBlock: 0.5, paddingInline: 1, backgroundColor: 'bg-muted', fontFamily: 'sans', fontSize: 'sm' }),
  barLabel: css.class({ fontWeight: 'medium' }),
  fieldAction: css.class({ color: 'fg-muted', marginLeft: '-1.25', '&[data-pr-add-lines="field"]': { borderWidth: '0' } }),
}

export const ChosenLineButtonRef = Html.ref('ChosenLineButton', 'button')
export const ChosenLinesActionRef = Html.ref('ChosenLinesAction', 'button')
export const ChosenLinesAboveRef = Html.ref('ChosenLinesAbove', 'button')
export const ChosenLinesBelowRef = Html.ref('ChosenLinesBelow', 'button')

export const CHOSEN_LINES_BAR_KEY = 'bar'

const chosenLinesMessage = (message: ChosenLinesMessage) => PullRequestDetailPanelMessage.GotChosenLinesMessage({ message })

export const ChooseLineButton = (h: ReviewH, options: { readonly path: string; readonly line: PatchLine; readonly chosen: boolean }) => {
  const ref = diffLineRefOf(options.line)
  if (ref === null) {
    return null
  }
  const anchor: ReviewAnchor = { path: options.path, start: null, end: ref }
  const key = chosenLineButtonKey(options.path, ref)
  return h.button
    .attr('type', 'button')
    .class(lineGutterStyles.button)
    .ref(ChosenLineButtonRef.at(key))
    .attr('aria-label', chooseLineLabelOf(anchor))
    .attr('aria-pressed', String(options.chosen))
    .attr('data-pr-choose-line', key)
    .attr('data-pr-line-button', key)
    .on('click', ({ shift }) => chosenLinesMessage(ChosenLinesMessage.PickedLine({ path: options.path, ref, shift })))
    .children(
      h.span
        .class(lineGutterStyles.badge)
        .attr('aria-hidden', 'true')
        .children(h.span.class(`${iconMasks.plus} ${lineGutterStyles.glyph}`)),
    )
}

interface ChosenLinesActionOptions {
  readonly context: ReviewContext
  readonly anchor: ReviewAnchor
  readonly hunk: PatchHunk
  readonly lines: ReadonlyArray<PatchLine>
  readonly mode: 'field' | 'bar'
  readonly refKey: string
  readonly rows: ReadonlyArray<WhitespaceLine>
  readonly before?: View.Input<PullRequestDetailPanelMessage>
  readonly after?: View.Input<PullRequestDetailPanelMessage>
}

const StretchButton = (
  h: ReviewH,
  options: {
    readonly context: ReviewContext
    readonly anchor: ReviewAnchor
    readonly hunk: PatchHunk
    readonly mode: 'field' | 'bar'
    readonly refKey: string
    readonly direction: ChosenLinesDirection
    readonly rows: ReadonlyArray<WhitespaceLine>
  },
) => {
  const { context, anchor, hunk, mode, refKey, direction, rows } = options
  const label = direction === 'above' ? 'Line above' : 'Line below'
  const marker = direction === 'above' ? 'data-pr-line-above' : 'data-pr-line-below'
  const to = neighbourAnchorOf(hunk, anchor, direction, rows)
  if (mode === 'field' && (keptCommentAt(context.review, anchor) || (to !== null && stretchedAnchorTaken(context.review, to)))) {
    return null
  }
  let message: PullRequestDetailPanelMessage | null = null
  if (mode === 'bar') {
    message = chosenLinesMessage(direction === 'above' ? ChosenLinesMessage.LineAbove() : ChosenLinesMessage.LineBelow())
  } else if (to !== null) {
    const quote = quotedLinesAt([hunk], to)
    if (quote !== null) {
      message = reviewing(ReviewMessage.StretchedLines({ from: anchor, to, quote }))
    }
  }
  const ref = direction === 'above' ? ChosenLinesAboveRef : ChosenLinesBelowRef
  const button = h.button
    .attr('type', 'button')
    .class(buttonClasses.ghostXs)
    .ref(ref.at(refKey))
    .attr(marker, '')
    .disabled(to === null || message === null)
  const ready = message === null ? button : button.on('click', message)
  return ready.children(label)
}

const ChosenLinesAction = (h: ReviewH, options: ChosenLinesActionOptions) => {
  const view = options.context.handoffView
  const subject = chosenLinesSubjectOf(options.context.shownDiff, options.anchor, options.lines)
  if (view === null || subject === null) {
    return null
  }
  const words = chosenLinesButtonWordsOf(view.targets, options.anchor.start === null)
  const busy = handoffButtonBusyOf(view, subject)
  const blocked = handoffButtonBlockedBy(view)
  const action = h.button
    .attr('type', 'button')
    .class(`${buttonClasses.secondarySm} ${handoffButtonStyle}`)
    .ref(ChosenLinesActionRef.at(options.refKey))
    .attr('data-tip', words.tip)
    .attr('aria-description', words.tip)
    .attr('data-pr-add-lines', options.mode)
    .attr('aria-haspopup', words.hasPopup ? 'dialog' : undefined)
    .attr('aria-busy', String(busy))
    .attr('aria-disabled', blocked ? 'true' : undefined)
    .on('click', PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.Pressed({ subject }) }))
    .children(words.label)
  const above = StretchButton(h, { ...options, direction: 'above' })
  const below = StretchButton(h, { ...options, direction: 'below' })
  const children = [...(options.before === undefined ? [] : [options.before]), action, above, below, ...(options.after === undefined ? [] : [options.after])]
  return h.div
    .class(styles.group)
    .attr('data-pr-chosen-lines-action', options.mode)
    .children(
      h.div.class(styles.buttons).children(...children.filter(child => child !== null)),
      HandoffFeedback(h, subject, `chosen-lines:${options.mode}:${options.refKey}`, options.context),
    )
}

export const ChosenLinesFieldButton = (
  h: ReviewH,
  options: { readonly context: ReviewContext; readonly field: LineField; readonly hunk: PatchHunk; readonly lines: ReadonlyArray<PatchLine> },
) => {
  const view = options.context.handoffView
  const subject = chosenLinesSubjectOf(options.context.shownDiff, options.field.anchor, options.lines)
  if (view === null || subject === null) {
    return null
  }
  const words = chosenLinesButtonWordsOf(view.targets, options.field.anchor.start === null)
  const busy = handoffButtonBusyOf(view, subject)
  const blocked = handoffButtonBlockedBy(view)
  return h.button
    .attr('type', 'button')
    .class(`${buttonClasses.ghostSm} ${handoffButtonStyle} ${phoneTargets} ${styles.fieldAction}`)
    .ref(ChosenLinesActionRef.at(reviewFieldKey(options.field)))
    .attr('data-tip', words.tip)
    .attr('aria-description', words.tip)
    .attr('data-pr-add-lines', 'field')
    .attr('aria-haspopup', words.hasPopup ? 'dialog' : undefined)
    .attr('aria-busy', String(busy))
    .attr('aria-disabled', blocked ? 'true' : undefined)
    .on('click', PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.Pressed({ subject }) }))
    .children(words.label)
}

export const ChosenLinesFieldFeedback = (
  h: ReviewH,
  options: { readonly context: ReviewContext; readonly field: LineField; readonly hunk: PatchHunk; readonly lines: ReadonlyArray<PatchLine> },
) => {
  const subject = chosenLinesSubjectOf(options.context.shownDiff, options.field.anchor, options.lines)
  return subject === null ? null : HandoffFeedback(h, subject, `chosen-lines:field:${reviewFieldKey(options.field)}`, options.context)
}

export const ChosenLinesBar = (
  h: ReviewH,
  options: {
    readonly context: ReviewContext
    readonly hunk: PatchHunk
    readonly anchor: ReviewAnchor
    readonly lines: ReadonlyArray<PatchLine>
    readonly rows: ReadonlyArray<WhitespaceLine>
  },
) => {
  const clear = h.button
    .attr('type', 'button')
    .class(buttonClasses.ghostXs)
    .attr('data-pr-clear-chosen-lines', '')
    .on('click', chosenLinesMessage(ChosenLinesMessage.Cleared()))
    .children('Clear')
  const action = ChosenLinesAction(h, {
    context: options.context,
    anchor: options.anchor,
    hunk: options.hunk,
    lines: options.lines,
    mode: 'bar',
    refKey: CHOSEN_LINES_BAR_KEY,
    rows: options.rows,
    before: h.span.class(styles.barLabel).attr('data-pr-chosen-lines-label', '').children(chosenLinesLabelOf(options.anchor)),
    after: clear,
  })
  return action === null ? null : h.div.key('chosen-lines-bar').class(styles.bar).attr('data-pr-chosen-lines-bar', '').children(action)
}
