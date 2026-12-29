import { Html } from '@effect/ui/html'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { anchorLabel, anchorStretchedWithinHunk, anchorSpanIn, diffLineKey, diffLineRefOf, quotedLinesAt } from '../../domain/diff-placement.ts'
import { reviewAnchorKey } from '../../domain/pull-request-review.ts'
import type { ReviewAnchor } from '../../domain/pull-request-review.ts'
import type { PatchHunk, PatchLine } from '../../domain/unified-patch.ts'
import { reviewFieldKey, ReviewMessage } from './pull-request-review-message.ts'
import type { LineField } from './pull-request-review-message.ts'
import { reviewing } from './review-context.ts'
import type { ReviewH } from './review-context.ts'
import { lineGutterStyles } from './line-gutter-style.ts'
import { rememberLineDragStart } from './line-drag.ts'

export const LineCommentButtonRef = Html.ref('DiffLineCommentButton', 'button')

const stretchTo = (hunks: ReadonlyArray<PatchHunk>, path: string, field: LineField, ref: ReviewAnchor['end']): ReviewMessage | null => {
  const reached = anchorStretchedWithinHunk(hunks, path, field.anchor, ref)
  const quote = reached === null ? null : quotedLinesAt([{ header: '', lines: reached.lines }], reached.anchor)
  return reached === null || quote === null ? null : ReviewMessage.StretchedLines({ from: field.anchor, to: reached.anchor, quote })
}

export const LineCommentButton = (
  h: ReviewH,
  options: {
    readonly path: string
    readonly hunk: PatchHunk
    readonly hunks: ReadonlyArray<PatchHunk>
    readonly line: PatchLine
    readonly writing: ReadonlyArray<LineField>
    readonly kept?: ReadonlyArray<ReviewAnchor>
    readonly closed?: ReadonlyArray<LineField>
    readonly dragTarget?: boolean
    readonly picking?: boolean
    readonly pickingFieldKey?: string | null
    readonly choosingLines?: boolean
  },
) => {
  const { path, hunk, hunks, line } = options
  const ref = diffLineRefOf(line)
  if (ref === null) {
    return null
  }
  const anchor: ReviewAnchor = { path, start: null, end: ref }
  const key = diffLineKey(path, ref)
  const kept = new Set((options.kept ?? []).map(reviewAnchorKey))
  const openFields = options.writing.filter(field => !kept.has(reviewAnchorKey(field.anchor)))
  const near = openFields.findLast(field => anchorSpanIn(hunk.lines, field.anchor) !== null)
  const openNear = near ?? openFields.findLast(() => true)
  const pickingTarget =
    options.pickingFieldKey === null || options.pickingFieldKey === undefined
      ? undefined
      : openFields.find(field => reviewFieldKey(field) === options.pickingFieldKey)
  const clicked = anchorSpanIn(hunk.lines, { path, start: null, end: ref })
  const closedNear =
    clicked === null
      ? undefined
      : (options.closed ?? []).findLast(field => {
          if (field.anchor.path !== path) {
            return false
          }
          const span = anchorSpanIn(hunk.lines, field.anchor)
          return span !== null && span.first <= clicked.first && clicked.first <= span.last
        })
  const messageOfClick = (shift: boolean) => {
    if (options.picking === true) {
      return pickingTarget === undefined
        ? ReviewMessage.CancelledChooseLines()
        : (stretchTo(hunks, path, pickingTarget, ref) ?? ReviewMessage.CancelledChooseLines())
    }
    if (options.choosingLines === true) {
      return ReviewMessage.CancelledChooseLines()
    }
    const stretch = shift && openNear !== undefined ? stretchTo(hunks, path, openNear, ref) : null
    if (stretch !== null) {
      return stretch
    }
    if (closedNear !== undefined) {
      return ReviewMessage.OpenedField({ field: closedNear, text: '' })
    }
    const quote = quotedLinesAt([hunk], anchor)
    return quote === null ? null : ReviewMessage.OpenedField({ field: { _tag: 'Line', anchor, quote }, text: '' })
  }
  return h.button
    .attr('type', 'button')
    .class(lineGutterStyles.button)
    .ref(LineCommentButtonRef.at(key))
    .attr('data-pr-line-button', key)
    .attr('data-line-button-wide', options.picking === true ? '' : undefined)
    .attr('data-drag-target', options.dragTarget === true ? '' : undefined)
    .attr('aria-label', `Comment on ${anchorLabel(anchor)}`)
    .on('pointerdown', ({ button, pointerType, shift, ctrl, x, y }) => {
      if (button === 0 && pointerType === 'mouse' && !shift && !ctrl && options.picking !== true && options.choosingLines !== true) {
        rememberLineDragStart(key, x, y)
        return reviewing(ReviewMessage.StartedLineDrag({ path, ref }))
      }
      return undefined
    })
    .on('click', ({ shift }) => {
      const message = messageOfClick(shift)
      return message === null ? undefined : reviewing(message)
    })
    .children(
      h.span
        .class(lineGutterStyles.badge)
        .attr('aria-hidden', 'true')
        .children(h.span.class(`${iconMasks.plus} ${lineGutterStyles.glyph}`)),
    )
}
