import { Match } from 'effect'
import { type Align, type Block, type List, parseBlocks } from '@notrecode/runtime-contracts/markdown'
import type { Style } from '../render/style.ts'
import { Text } from '../render/text.ts'
import type { Theme } from './theme.ts'

/** A run of text in one style. */
export interface Span {
  readonly text: string
  readonly style: Style
}

/** One terminal row of a rendered block: spans laid out left to right, starting `indent` columns in. */
export interface Line {
  readonly spans: ReadonlyArray<Span>
  /** A full-width background for the row (code blocks, cards). */
  readonly fill?: Style
}

/** `code` spans and `**strong**` as styled spans; everything else stays text. Markers never break across lines. */
const inline = (text: string, base: Style, theme: Theme): ReadonlyArray<Span> =>
  text
    .split(/(`[^`]+`|\*\*[^*]+\*\*)/u)
    .filter(part => part !== '')
    .map(part => {
      if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return { text: part.slice(1, -1), style: theme.inlineCode }
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return { text: part.slice(2, -2), style: { ...base, bold: true } }
      return { text: part, style: base }
    })

/** Wraps `text` to `width`, then styles each wrapped row's inline markup. */
const wrapped = (text: string, width: number, prefix: string, rest: string, base: Style, theme: Theme): ReadonlyArray<Line> =>
  Text.wrap(text, Math.max(1, width - prefix.length)).map((row, index) => ({
    spans: [{ text: index === 0 ? prefix : rest, style: theme.muted }, ...inline(row, base, theme)],
  }))

/** Columns a run of spans covers: a wide character counts twice, the way the terminal paints it. */
const cellsWidth = (spans: ReadonlyArray<Span>): number => spans.reduce((sum, span) => sum + Text.width(span.text), 0)

/** One cell of `width` columns: its inline markup styled, truncated with `…` when it does not fit, else aligned. */
const cellSpans = (text: string, width: number, align: Align, base: Style, theme: Theme): ReadonlyArray<Span> => {
  const spans = inline(text, base, theme)
  const display = spans.map(span => span.text).join('')
  const used = Text.width(display)
  if (used > width) return [{ text: Text.fit(display, width), style: base }]
  const pad = width - used
  const before = align === 'right' ? pad : align === 'center' ? Math.floor(pad / 2) : 0
  const after = pad - before
  return [...(before === 0 ? [] : [{ text: ' '.repeat(before), style: base }]), ...spans, ...(after === 0 ? [] : [{ text: ' '.repeat(after), style: base }])]
}

/** Drops the padding a row ends with, so a table draws no trailing spaces. */
const trimmedEnd = (spans: ReadonlyArray<Span>): ReadonlyArray<Span> => {
  const out = [...spans]
  while (out.length > 0) {
    const last = out.pop()
    if (last === undefined) break
    const text = last.text.replace(/\s+$/u, '')
    if (text === '') continue
    out.push({ ...last, text })
    break
  }
  return out
}

/**
 * Column widths that fit `width` columns: the widest column shrinks first, down to three columns, and `undefined` when
 * even that does not fit — a table that narrow is read as `key: value` blocks instead.
 */
const fitColumns = (natural: ReadonlyArray<number>, width: number): ReadonlyArray<number> | undefined => {
  const total = (widths: ReadonlyArray<number>) => widths.reduce((sum, one) => sum + one, 0) + 3 * (widths.length - 1)
  const floors = natural.map(one => Math.max(1, Math.min(one, 3)))
  const widths = [...natural]
  while (total(widths) > width) {
    let widest = -1
    widths.forEach((one, index) => {
      if (one > (floors[index] ?? 1) && (widest === -1 || one > (widths[widest] ?? 0))) widest = index
    })
    if (widest === -1) return undefined
    widths[widest] = (widths[widest] ?? 1) - 1
  }
  return widths
}

/** One `key: value` row: what a table too wide for any sane shrink draws, its value cut at the width. */
const keyValueLine = (key: string, value: string, width: number, theme: Theme): Line => {
  const spans: ReadonlyArray<Span> = [{ text: `${key}: `, style: theme.muted }, ...inline(value, theme.text, theme)]
  const display = spans.map(span => span.text).join('')
  return Text.width(display) > width ? { spans: [{ text: Text.truncate(display, width), style: theme.text }] } : { spans }
}

/**
 * A table block as rows: the header, a rule under it, then the body, columns separated by a box character (ASCII when
 * the theme has no color). A row is never wrapped — the widest column shrinks and its cells end in `…` — and a table
 * wider than any shrink becomes one `key: value` block per row.
 */
const tableLines = (table: Extract<Block, { _tag: 'Table' }>, width: number, theme: Theme): ReadonlyArray<Line> => {
  const columns = table.header.length
  const rows = table.rows.map(row => Array.from({ length: columns }, (_, index) => row[index] ?? ''))
  const natural = Array.from({ length: columns }, (_, index) =>
    Math.max(cellsWidth(inline(table.header[index] ?? '', theme.heading, theme)), ...rows.map(row => cellsWidth(inline(row[index] ?? '', theme.text, theme)))),
  )
  const widths = fitColumns(natural, width)
  if (widths === undefined)
    return rows.flatMap((row, position) => [
      ...(position === 0 ? [] : [{ spans: [] }]),
      ...table.header.map((key, index) => keyValueLine(key, row[index] ?? '', width, theme)),
    ])
  const colored = theme.text.fg !== undefined
  const vertical = colored ? '│' : '|'
  const rule = colored ? '─' : '-'
  const junction = colored ? '┼' : '+'
  const line = (values: ReadonlyArray<string>, base: Style): Line => {
    const spans: Array<Span> = []
    values.forEach((value, index) => {
      if (index > 0) spans.push({ text: ` ${vertical} `, style: theme.muted })
      spans.push(...cellSpans(value, widths[index] ?? 1, table.align[index] ?? 'left', base, theme))
    })
    return { spans: trimmedEnd(spans) }
  }
  return [
    line(table.header, theme.heading),
    { spans: [{ text: widths.map(one => rule.repeat(one)).join(`${rule}${junction}${rule}`), style: theme.muted }] },
    ...rows.map(row => line(row, theme.text)),
  ]
}

/** How far one nesting level of a list indents, in columns. */
const listStep = 2

/**
 * An item's own blocks (a table indented under it) as rows, under its text: the first block carries the item's marker,
 * the rest line up under it, so the block reads as part of the item.
 */
const itemBlockLines = (blocks: ReadonlyArray<Block>, width: number, theme: Theme, prefix: string): ReadonlyArray<Line> => {
  const under = ' '.repeat(prefix.length)
  return blocks.flatMap((block, at) => {
    const lead = at === 0 && block._tag === 'Paragraph' ? prefix : under
    return blockLines(block, Math.max(1, width - prefix.length), theme).map((row, index) => ({
      ...row,
      spans: [{ text: index === 0 ? lead : ' '.repeat(lead.length), style: theme.muted }, ...row.spans],
    }))
  })
}

/** A list as rows: every item's marker and wrapping, then the lists nested under it one step in (`plans/17` MD1). */
const listLines = (list: List, width: number, theme: Theme, depth = 0): ReadonlyArray<Line> =>
  list.items.flatMap((item, position) => {
    const marker = list.ordered ? `${(list.start ?? 1) + position}. ` : '• '
    const prefix = `${' '.repeat(depth * listStep)}${marker}`
    const rows =
      item.blocks === undefined
        ? wrapped(item.text, width, prefix, ' '.repeat(prefix.length), theme.text, theme)
        : itemBlockLines(item.blocks, width, theme, prefix)
    return [...rows, ...item.nested.flatMap(nested => listLines(nested, width, theme, depth + 1))]
  })

/** One block as rows, from the shared parse both surfaces draw from (`@notrecode/runtime-contracts/markdown`). */
const blockLines = (block: Block, width: number, theme: Theme): ReadonlyArray<Line> => {
  return Match.valueTags(block, {
    Paragraph: (block): ReadonlyArray<Line> => wrapped(block.text, width, '', '', theme.text, theme),
    Heading: (block): ReadonlyArray<Line> => wrapped(block.text, width, '', '', theme.heading, theme),
    List: (block): ReadonlyArray<Line> => listLines(block, width, theme),
    Quote: (block): ReadonlyArray<Line> => wrapped(block.text, width, '▎ ', '▎ ', theme.muted, theme),
    Table: (block): ReadonlyArray<Line> => tableLines(block, width, theme),
    // A named HTML comment is for a plugin to draw on the page (`markdown.comment:<name>`): the terminal keeps it hidden.
    Comment: (): ReadonlyArray<Line> => [],
    Code: (block): ReadonlyArray<Line> => {
      const label = block.language === '' ? 'code' : block.language
      return [
        { spans: [{ text: ` ${label}`, style: theme.codeLabel }], fill: theme.codeBlock },
        ...block.text.split('\n').map(row => ({ spans: [{ text: ` ${row.replace(/\t/gu, '  ')}`, style: theme.codeBlock }], fill: theme.codeBlock })),
      ]
    },
  })
}

/**
 * Markdown as terminal rows at `width` columns: headings bold, lists with markers and their nesting indented, quotes
 * with a bar, code blocks on a shaded background with their language, never wrapped (a long code line is cut so columns
 * stay aligned), and GFM tables as aligned columns under a header rule — all from the one parse the page draws too.
 */
export const markdownLines = (source: string, width: number, theme: Theme): ReadonlyArray<Line> =>
  parseBlocks(source)
    .filter(block => block._tag !== 'Comment')
    .flatMap((block, at) => (at > 0 ? [{ spans: [] }, ...blockLines(block, width, theme)] : blockLines(block, width, theme)))
