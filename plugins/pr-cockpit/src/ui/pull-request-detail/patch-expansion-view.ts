import { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { gapActionsOf, gapTextOf, PATCH_TEXT_MISMATCH_SENTENCE, patchBlocksOf } from '../../domain/patch-expansion.ts'
import type { GapPress, PatchBlocksOptions, RemainingGap } from '../../domain/patch-expansion.ts'
import type { PatchLine } from '../../domain/unified-patch.ts'
import { sideBySideRowsOf } from '../../domain/side-by-side.ts'
import { realRowsOf } from '../../domain/whitespace-changes.ts'
import { css } from '@notrecode/design/css'
import { tokensOfLine } from './pull-request-file-tones.ts'
import type { FileTones } from './pull-request-file-tones.ts'
import { DiffRow } from './diff-row.ts'
import { SideBySideDiffRow } from './side-by-side-view.ts'
import { gotPatchExpansionMessage } from './pull-request-detail-panel-message.ts'
import type { PullRequestDetailPanelMessage } from './pull-request-detail-panel-message.ts'
import { PatchExpansionMessage } from './patch-expansion-message.ts'
import type { PatchExpansionRequestFields } from './patch-expansion-message.ts'
import { patchExpansionCanRetry, patchExpansionFailureSentence } from './patch-expansion-state.ts'
import type { PatchExpansionFile } from './patch-expansion-state.ts'

const styles = {
  gapRow: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 1,
    minWidth: 0,
    minHeight: '27px',
    paddingBlock: 0,
    paddingInline: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'xs',
    lineHeight: 'snug',
    phone: { minHeight: '44px' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  gapText: css.class({ flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere' }),
  gapActions: css.class({ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.5, minWidth: 0 }),
  gapProblem: css.class({ margin: 0, flex: '1 1 auto', minWidth: 0, color: 'danger-ink', fontSize: 'xs', overflowWrap: 'anywhere' }),
  gapButton: css.class({ flex: 'none' }),
  openedLines: css.class({
    minWidth: 0,
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
}

const PatchGapRowRef = Html.ref('PatchGapRow', 'div')
const PatchGapButtonRef = Html.ref('PatchGapButton', 'button')
const PatchOpenedLinesRef = Html.ref('PatchOpenedLines', 'div')

const rowKeyOf = (path: string, gapIndex: number): string => JSON.stringify([path, gapIndex])
const buttonKeyOf = (path: string, gapIndex: number, press: GapPress): string => JSON.stringify([path, gapIndex, press])
const openedKeyOf = (path: string, gapIndex: number, side: 'top' | 'bottom' | 'all'): string => JSON.stringify([path, gapIndex, side])

export type PatchExpansionFocusTarget =
  | { readonly _tag: 'Row'; readonly path: string; readonly gapIndex: number }
  | { readonly _tag: 'Button'; readonly path: string; readonly gapIndex: number; readonly press: GapPress }
  | { readonly _tag: 'Opened'; readonly path: string; readonly gapIndex: number; readonly side: 'top' | 'bottom' | 'all' }

// oxlint-disable-next-line antislop/no-export-bag -- the patch expansion view seam: the detail panel and files view use these gap refs, opened lines components and focus-after-action helpers
export const patchGapRowRefAt = (path: string, gapIndex: number) => PatchGapRowRef.at(rowKeyOf(path, gapIndex))
export const patchGapButtonRefAt = (path: string, gapIndex: number, press: GapPress) => PatchGapButtonRef.at(buttonKeyOf(path, gapIndex, press))
export const patchOpenedLinesRefAt = (path: string, gapIndex: number, side: 'top' | 'bottom' | 'all') =>
  PatchOpenedLinesRef.at(openedKeyOf(path, gapIndex, side))

const focusTargetInGap = (
  options: PatchBlocksOptions & {
    readonly path: string
    readonly gapIndex: number
    readonly keepPress?: GapPress
  },
): PatchExpansionFocusTarget | null => {
  const display = patchBlocksOf({
    hunks: options.hunks,
    ...(options.status === undefined ? null : { status: options.status }),
    text: options.text,
    ...(options.openings === undefined ? null : { openings: options.openings }),
  })
  if (display._tag !== 'Blocks') {
    return { _tag: 'Row', path: options.path, gapIndex: options.gapIndex }
  }
  const gapBlock = display.blocks.find(block => block._tag === 'Gap' && block.gap.gapIndex === options.gapIndex)
  if (gapBlock?._tag === 'Gap') {
    const actions = gapActionsOf(gapBlock.gap)
    if (options.keepPress !== undefined && actions.some(action => action.action === options.keepPress)) {
      return null
    }
    const first = actions[0]
    if (first !== undefined) {
      return { _tag: 'Button', path: options.path, gapIndex: options.gapIndex, press: first.action }
    }
  }
  const opened = display.blocks.find(block => block._tag === 'OpenedLines' && block.gapIndex === options.gapIndex)
  if (opened?._tag === 'OpenedLines') {
    return { _tag: 'Opened', path: options.path, gapIndex: options.gapIndex, side: opened.side }
  }
  return { _tag: 'Row', path: options.path, gapIndex: options.gapIndex }
}

export const patchFocusAfterGapPress = (
  options: PatchBlocksOptions & { readonly path: string; readonly gapIndex: number; readonly press: GapPress },
): PatchExpansionFocusTarget | null => focusTargetInGap({ ...options, keepPress: options.press })

export const patchFocusAfterLoad = (options: PatchBlocksOptions & { readonly path: string; readonly gapIndex: number }): PatchExpansionFocusTarget =>
  focusTargetInGap(options) ?? { _tag: 'Row', path: options.path, gapIndex: options.gapIndex }

export const PatchOpenedLines = (
  h: Html.H<PullRequestDetailPanelMessage>,
  options: {
    readonly path: string
    readonly gapIndex: number
    readonly side: 'top' | 'bottom' | 'all'
    readonly lines: ReadonlyArray<PatchLine>
    readonly tones: FileTones | undefined
    readonly sideBySide?: boolean
    readonly wrapLines?: boolean
  },
) =>
  h.div
    .key(JSON.stringify(['opened', options.path, options.gapIndex, options.side]))
    .class(styles.openedLines)
    .ref(PatchOpenedLinesRef.at(openedKeyOf(options.path, options.gapIndex, options.side)))
    .attr('tabIndex', '-1')
    .attr('data-diff-opened-lines', JSON.stringify([options.path, options.gapIndex, options.side]))
    .children(
      options.sideBySide === true
        ? sideBySideRowsOf(realRowsOf({ header: '', lines: options.lines })).map((row, index) =>
            SideBySideDiffRow(h, {
              row,
              tones: options.tones,
              wrapLines: options.wrapLines ?? true,
              singleColumn: null,
              left: { commented: false, picking: false, gutter: null },
              right: { commented: false, picking: false, gutter: null },
            }).key(String(index)),
          )
        : options.lines.map((line, index) =>
            DiffRow(h, {
              line,
              tokens: tokensOfLine(options.tones, line),
              commented: false,
              gutter: null,
            }).key(String(index)),
          ),
    )

const pendingHere = (entry: PatchExpansionFile, gapIndex: number): boolean =>
  (entry._tag === 'Loading' || entry._tag === 'Failed' || entry._tag === 'Mismatch') && entry.pending.some(request => request.gapIndex === gapIndex)

export const PatchGapRow = (
  h: Html.H<PullRequestDetailPanelMessage>,
  options: {
    readonly request: PatchExpansionRequestFields
    readonly gap: RemainingGap
    readonly entry: PatchExpansionFile
  },
) => {
  const { request, gap, entry } = options
  const { path } = request
  const gapLabel = `${path}:${gap.gapIndex}`
  const rootKey = JSON.stringify(['gap', path, gap.gapIndex])
  const rowRef = PatchGapRowRef.at(rowKeyOf(path, gap.gapIndex))
  const base = () => h.div.class(styles.gapRow).key(rootKey).ref(rowRef).attr('tabIndex', '-1').attr('data-diff-gap', gapLabel)

  if (entry._tag === 'Loading' && pendingHere(entry, gap.gapIndex)) {
    return base().attr('data-diff-gap-loading', gapLabel).attr('role', 'status').attr('aria-busy', 'true').children('Loading lines…')
  }
  if (entry._tag === 'Failed' && pendingHere(entry, gap.gapIndex)) {
    return base()
      .attr('data-diff-gap-failed', gapLabel)
      .children(
        h.p.class(styles.gapProblem).attr('role', 'alert').attr('data-diff-gap-error', gapLabel).children(patchExpansionFailureSentence(entry.reason)),
        patchExpansionCanRetry(entry.reason) &&
          h.button
            .attr('type', 'button')
            .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
            .attr('data-retry-gap-text', gapLabel)
            .on('click', gotPatchExpansionMessage(PatchExpansionMessage.PressedTryAgain({ ...request, gapIndex: gap.gapIndex })))
            .children('Try again'),
      )
  }
  if (entry._tag === 'Mismatch' && pendingHere(entry, gap.gapIndex)) {
    return base().attr('data-diff-gap-mismatch', gapLabel).attr('role', 'alert').children(h.p.class(styles.gapProblem).children(PATCH_TEXT_MISMATCH_SENTENCE))
  }
  const actions = gapActionsOf(gap)
  return base().children(
    h.span.class(styles.gapText).children(gapTextOf(gap)),
    actions.length > 0 &&
      h.span.class(styles.gapActions).children(
        actions.map(action => {
          const press = action.action
          return h.button
            .attr('type', 'button')
            .class(`${buttonClasses.ghostXs} ${phoneTargets} ${styles.gapButton}`)
            .ref(PatchGapButtonRef.at(buttonKeyOf(path, gap.gapIndex, press)))
            .attr('aria-label', action.label)
            .attr('data-diff-gap-open', JSON.stringify([path, gap.gapIndex, press]))
            .on('click', gotPatchExpansionMessage(PatchExpansionMessage.PressedGap({ ...request, gapIndex: gap.gapIndex, press })))
            .children(action.visibleLabel)
        }),
      ),
  )
}
