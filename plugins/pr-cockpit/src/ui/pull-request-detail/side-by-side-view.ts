import type { SideBySideCell, SideBySideRow, SideBySideSingleColumn } from '../../domain/side-by-side.ts'
import { css } from '@notrecode/design/css'
import type { ReviewH } from '../pull-request-review/review-context.ts'
import { DiffLineText } from './diff-row.ts'
import { tokensOfLine } from './pull-request-file-tones.ts'
import type { FileTones, LineTokens } from './pull-request-file-tones.ts'

const styles = {
  row: css.class({
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
    alignItems: 'stretch',
    '&[data-diff-sbs-unwrapped]': { contentVisibility: 'auto', containIntrinsicSize: 'auto 18.59375px', touchAction: 'pan-y pinch-zoom' },
    '& > [data-diff-sbs-cell]:first-child:not(:last-child)': {
      borderInlineEndWidth: '1px',
      borderInlineEndStyle: 'solid',
      borderInlineEndColor: 'border',
    },
    '&[data-diff-sbs-single]': { gridTemplateColumns: 'minmax(0, 1fr)' },
  }),
  cell: css.class({
    position: 'relative',
    display: 'block',
    minWidth: 0,
    minHeight: '1lh',
    phone: { minHeight: 'tap' },
    boxSizing: 'border-box',
    $raw: { paddingLeft: '7ch' },
    '&[data-diff-line="added"]': { backgroundColor: 'success-subtle' },
    '&[data-diff-line="removed"]': { backgroundColor: 'danger-subtle' },
    '&[data-diff-line="note"]': { color: 'fg-subtle', fontStyle: 'italic' },
    '&[data-diff-sbs-empty]': {
      backgroundColor: 'bg-muted',
      backgroundImage: 'repeating-linear-gradient(135deg, transparent 0 6px, color-mix(in srgb, var(--notre-color-border) 50%, transparent) 6px 7px)',
    },
    '&[data-diff-commented]::before': {
      content: '""',
      position: 'absolute',
      inset: 0,
      backgroundColor: 'accent',
      opacity: 0.1,
      pointerEvents: 'none',
    },
    '&[data-diff-line="added"][data-diff-commented]::before': { insetInlineEnd: 'calc(100% - 7ch)' },
    '&[data-diff-line="removed"][data-diff-commented]::before': { insetInlineEnd: 'calc(100% - 7ch)' },
    '&[data-diff-commented]::after': {
      content: '""',
      position: 'absolute',
      insetBlock: 0,
      insetInlineStart: 0,
      width: '3px',
      backgroundColor: 'accent',
      pointerEvents: 'none',
    },
    '&[data-diff-commented] [data-diff-number]': { color: 'fg' },
    '&[data-diff-picking] [data-diff-number]': { backgroundColor: 'accent-subtle' },
    '& [data-pr-line-button]': { width: '7ch' },
    '& [data-pr-line-button][data-line-button-wide]': { width: '100%', insetInlineEnd: 0 },
    '& [data-pr-line-button] > span': { insetInlineStart: 'calc(6ch - 9px)' },
    _hover: {
      '& [data-diff-number]': { color: 'fg' },
      '& [data-pr-line-button] > span': { opacity: 1 },
    },
  }),
  cellUnwrapped: css.class({
    overflowX: 'auto',
    overflowY: 'hidden',
    scrollbarWidth: 'none',
    '& > [data-diff-number]': { zIndex: 2, backgroundColor: 'bg' },
    '& > [data-diff-sign]': { zIndex: 2, backgroundColor: 'bg' },
    '& > [data-diff-text]': {
      zIndex: 1,
      width: 'max-content',
      minWidth: 'max-content',
      whiteSpace: 'pre',
      overflowWrap: 'normal',
    },
    '&[data-diff-line="added"] > [data-diff-number], &[data-diff-line="added"] > [data-diff-sign]': { backgroundColor: 'success-subtle' },
    '&[data-diff-line="removed"] > [data-diff-number], &[data-diff-line="removed"] > [data-diff-sign]': { backgroundColor: 'danger-subtle' },
    '&[data-diff-line="note"] > [data-diff-sign]': { backgroundColor: 'bg', fontStyle: 'normal' },
    '&[data-diff-picking] > [data-diff-number]': { backgroundColor: 'accent-subtle' },
    '&[data-diff-line="added"][data-diff-commented] > [data-diff-number], &[data-diff-line="removed"][data-diff-commented] > [data-diff-number]': {
      backgroundImage:
        'linear-gradient(color-mix(in srgb, var(--notre-color-accent) 10%, transparent), color-mix(in srgb, var(--notre-color-accent) 10%, transparent))',
    },
    '&[data-diff-line="added"][data-diff-commented]::before, &[data-diff-line="removed"][data-diff-commented]::before': { display: 'none' },
    '&[data-diff-commented] > [data-diff-number]': { $raw: { boxShadow: 'inset 3px 0 0 var(--notre-color-accent)' } },
    '&[data-diff-commented]::after': { display: 'none' },
    '& > [data-pr-line-button]': { zIndex: 3 },
    '& > [data-pr-line-button][data-line-button-wide]': { width: '100%', insetInlineEnd: 0 },
  }),
  lineNumber: css.class({
    position: 'absolute',
    insetBlock: 0,
    insetInlineStart: 0,
    width: '5ch',
    boxSizing: 'border-box',
    paddingRight: 0.5,
    color: 'fg-subtle',
    textAlign: 'end',
    fontVariantNumeric: 'tabular-nums',
    userSelect: 'none',
  }),
  sign: css.class({
    position: 'absolute',
    insetBlock: 0,
    insetInlineStart: '5ch',
    width: '2ch',
    boxSizing: 'border-box',
    textAlign: 'center',
    userSelect: 'none',
  }),
  text: css.class({ display: 'block', minWidth: 0, paddingRight: 1, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
}

const signs = { added: '+', removed: '−', context: '', note: '', empty: '' } as const

const SIDE_BY_SIDE_EMPTY = 'empty'

export interface SideBySideCellRender {
  readonly commented: boolean
  readonly picking: boolean
  readonly gutter: ReturnType<ReviewH['button']['children']> | null
}

const cellElement = (
  h: ReviewH,
  options: {
    readonly cell: SideBySideCell
    readonly tones: FileTones | undefined
    readonly wrapLines: boolean
    readonly render: SideBySideCellRender
  },
) => {
  const { cell, tones, wrapLines, render } = options
  const line = cell.line
  const isLine = cell.visual !== SIDE_BY_SIDE_EMPTY && line !== null
  const tokens: LineTokens | null = isLine ? tokensOfLine(tones, line) : null
  const number = cell.column === 'old' ? (line?.oldLine ?? null) : (line?.newLine ?? null)
  const visual = cell.visual
  const classes = wrapLines ? styles.cell : `${styles.cell} ${styles.cellUnwrapped}`
  const base = h.div
    .class(classes)
    .attr('tabindex', wrapLines ? undefined : '-1')
    .attr('data-diff-sbs-cell', '')
    .attr('data-diff-sbs-side', cell.column)
    .attr('data-diff-sbs-empty', visual === SIDE_BY_SIDE_EMPTY ? '' : undefined)
    .attr('data-diff-line', isLine ? visual : undefined)
    .attr('data-diff-row', cell.pointer === null ? undefined : '')
    .attr('data-diff-row-side', cell.pointer?.side)
    .attr('data-diff-row-line', cell.pointer === null ? undefined : String(cell.pointer.line))
    .attr('data-diff-commented', render.commented && isLine ? '' : undefined)
    .attr('data-diff-picking', render.picking && isLine ? '' : undefined)
  if (cell.visual === SIDE_BY_SIDE_EMPTY) {
    return base
  }
  return base.children(
    h.span
      .class(styles.lineNumber)
      .attr('data-diff-number', '')
      .attr('data-diff-number-side', cell.column)
      .children(number === null ? '' : String(number)),
    h.span.class(styles.sign).attr('data-diff-sign', '').children(signs[visual]),
    h.span
      .class(styles.text)
      .attr('data-diff-text', '')
      .children(line === null ? '' : DiffLineText(h, line, tokens)),
    render.gutter,
  )
}

export const SideBySideDiffRow = (
  h: ReviewH,
  options: {
    readonly row: SideBySideRow
    readonly tones: FileTones | undefined
    readonly wrapLines: boolean
    readonly singleColumn: SideBySideSingleColumn
    readonly left: SideBySideCellRender
    readonly right: SideBySideCellRender
  },
) => {
  const { row, singleColumn } = options
  const showLeft = singleColumn !== 'new'
  const showRight = singleColumn !== 'old'
  const left = showLeft ? cellElement(h, { cell: row.left, tones: options.tones, wrapLines: options.wrapLines, render: options.left }) : null
  const right = showRight ? cellElement(h, { cell: row.right, tones: options.tones, wrapLines: options.wrapLines, render: options.right }) : null
  return h.div
    .class(styles.row)
    .attr('data-diff-sbs-row', '')
    .attr('data-diff-sbs-kind', row.kind)
    .attr('data-diff-sbs-single', singleColumn ?? undefined)
    .attr('data-diff-sbs-unwrapped', options.wrapLines ? undefined : '')
    .children(left, right)
}
