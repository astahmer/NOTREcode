import type { Html } from '@effect/ui/html'
import { toneClasses } from '@notrecode/web-plugin/highlight-tones'
import { diffLineRefOf } from '../../domain/diff-placement.ts'
import { cutDiffLineNote, cutDiffLineText, DIFF_LINE_DISPLAY_CHARACTER_LIMIT } from '../../domain/pull-request-file-diff.ts'
import type { PatchLine } from '../../domain/unified-patch.ts'
import { css } from '@notrecode/design/css'
import type { LineTokens } from './pull-request-file-tones.ts'

const styles = {
  line: css.class({
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: '5ch 5ch 2ch minmax(0, 1fr)',
    phone: { minHeight: 'tap', alignItems: 'center' },
    '&[data-diff-line="added"]': { backgroundColor: 'success-subtle' },
    '&[data-diff-line="removed"]': { backgroundColor: 'danger-subtle' },
    '&[data-diff-line="note"]': { color: 'fg-subtle', fontStyle: 'italic' },
    '&[data-diff-commented]::before': {
      content: '""',
      position: 'absolute',
      inset: 0,
      backgroundColor: 'accent',
      opacity: 0.1,
      pointerEvents: 'none',
    },
    '&[data-diff-line="added"][data-diff-commented]::before': { insetInlineEnd: 'calc(100% - 10ch)' },
    '&[data-diff-line="removed"][data-diff-commented]::before': { insetInlineEnd: 'calc(100% - 10ch)' },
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
  }),
  lineHover: css.class({
    _hover: {
      '& [data-diff-number]': { color: 'fg' },
      '& [data-pr-line-button] > span': { opacity: 1 },
    },
  }),
  lineNumber: css.class({ paddingRight: 0.5, color: 'fg-subtle', textAlign: 'end', fontVariantNumeric: 'tabular-nums', userSelect: 'none' }),
  sign: css.class({ textAlign: 'center', userSelect: 'none' }),
  text: css.class({ minWidth: 0, paddingRight: 1, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
}

const signs = { added: '+', removed: '−', context: '', note: '' } as const satisfies Record<PatchLine['kind'], string>

const stripBom = (text: string): string => (text.startsWith('\uFEFF') ? text.slice(1) : text)

export const DiffLineText = <M>(h: Html.H<M>, line: PatchLine, tokens: LineTokens | null) => {
  const rawText = stripBom(line.text)
  const cut = cutDiffLineText(rawText)
  const displayTokens =
    tokens === null
      ? null
      : (() => {
          let stripped = false
          return tokens.map(token => {
            if (stripped || token.text === '') {
              return token
            }
            stripped = true
            return { ...token, text: stripBom(token.text) }
          })
        })()
  const renderTokens = (limit: number | null) => {
    if (displayTokens === null) {
      return limit === null ? rawText : cut.displayed
    }
    const spans: Array<ReturnType<typeof h.span> | string> = []
    let left = limit
    for (const token of displayTokens) {
      if (left !== null && left <= 0) {
        break
      }
      if (left === null) {
        spans.push(token.tone === null ? token.text : h.span.class(toneClasses[token.tone]).attr('data-tone', token.tone).children(token.text))
        continue
      }
      const chars = Array.from(token.text)
      const keptCount = Math.min(chars.length, left)
      const kept = keptCount === chars.length ? token.text : chars.slice(0, keptCount).join('')
      left -= keptCount
      spans.push(token.tone === null ? kept : h.span.class(toneClasses[token.tone]).attr('data-tone', token.tone).children(kept))
    }
    if (limit !== null) {
      spans.push(cutDiffLineNote(cut.omitted))
    }
    return spans
  }
  return renderTokens(cut.omitted === 0 ? null : DIFF_LINE_DISPLAY_CHARACTER_LIMIT)
}

export const DiffRow = <M>(
  h: Html.H<M>,
  options: {
    readonly line: PatchLine
    readonly tokens: LineTokens | null
    readonly commented: boolean
    readonly gutter: ReturnType<Html.H<M>['button']['children']> | null
    readonly dragging?: boolean
    readonly picking?: boolean
  },
) => {
  const { line } = options
  const ref = diffLineRefOf(line)
  return h.div
    .class(options.dragging === true ? styles.line : `${styles.line} ${styles.lineHover}`)
    .attr('data-diff-line', line.kind)
    .attr('data-diff-commented', options.commented ? '' : undefined)
    .attr('data-diff-row', ref === null ? undefined : '')
    .attr('data-diff-row-side', ref?.side)
    .attr('data-diff-row-line', ref === null ? undefined : String(ref.line))
    .attr('data-diff-picking', options.picking === true ? '' : undefined)
    .children(
      h.span
        .class(styles.lineNumber)
        .attr('data-diff-number', '')
        .attr('data-diff-number-side', 'old')
        .children(line.oldLine === null ? '' : String(line.oldLine)),
      h.span
        .class(styles.lineNumber)
        .attr('data-diff-number', '')
        .attr('data-diff-number-side', 'new')
        .children(line.newLine === null ? '' : String(line.newLine)),
      h.span.class(styles.sign).attr('data-diff-sign', '').children(signs[line.kind]),
      h.span
        .class(styles.text)
        .attr('data-diff-text', '')
        .children(DiffLineText(h, line, options.tokens)),
      options.gutter,
    )
}
