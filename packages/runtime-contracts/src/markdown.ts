/**
 * The block shapes a Markdown answer draws, parsed once for every surface: the terminal renders rows from these blocks
 * (`markdownLines` in apps/tui) and the web renders elements from the same blocks (`markdownNodes` in web-plugin). Tables
 * (`Table`) and an item's own blocks (a table or a code block indented under it) are part of the one parse, so a nested
 * list or a table draws the same hierarchy on both (`plans/17` MD1).
 */

/** How a table column lines its cells up, from the table's own alignment row. */
export type Align = 'left' | 'center' | 'right'

/**
 * One list item: its text, then the lists indented under it, each counting from its own first number. `blocks` is set
 * when the text holds more than inline prose (a table or code indented under the item): the item then draws those
 * blocks instead of its text as one line.
 */
interface ListItem {
  readonly text: string
  readonly nested: ReadonlyArray<List>
  readonly blocks?: ReadonlyArray<Block>
}

/** `start` is the first item's number when an ordered list does not start at 1. */
export interface List {
  readonly _tag: 'List'
  readonly ordered: boolean
  readonly start?: number
  readonly items: ReadonlyArray<ListItem>
}

/** The block shapes both surfaces draw: enough Markdown for model answers, drawn as rows or elements (never `innerHTML`). */
export type Block =
  | { readonly _tag: 'Paragraph'; readonly text: string }
  | { readonly _tag: 'Heading'; readonly level: number; readonly text: string }
  | List
  | { readonly _tag: 'Code'; readonly language: string; readonly text: string; readonly open?: true }
  | { readonly _tag: 'Quote'; readonly text: string }
  /**
   * A block-level HTML comment whose first word names it (`<!--betterui ... -->`): never drawn as text, only by what a
   * plugin puts in `markdown.comment:<name>`. `open` marks one whose closing `-->` has not arrived yet (still streaming).
   */
  | { readonly _tag: 'Comment'; readonly name: string; readonly text: string; readonly open?: true }
  | {
      readonly _tag: 'Table'
      readonly header: ReadonlyArray<string>
      readonly align: ReadonlyArray<Align>
      readonly rows: ReadonlyArray<ReadonlyArray<string>>
    }

const fence = /^\s*(```|~~~)\s*([\w+-]*)\s*$/u
const listMarker = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/u
const heading = /^(#{1,6})\s+(.*)$/u
const quote = /^>\s?(.*)$/u
const delimiterCell = /^:?-+:?$/u
/** `<!--name`, the name right after the opener (`<!-- note -->` names nothing and stays text, as it always did). */
const commentOpener = /^ {0,3}<!--([A-Za-z][\w-]*)(?=\s|-->|$)(.*)$/u

/** One GFM table row: pipes split cells, a backslash keeps a literal pipe, unmatched cells pad to the header. */
const rowCells = (line: string): ReadonlyArray<string> => {
  const cells: Array<string> = []
  let cell = ''
  let escaped = false
  const trimmed = line.trim().replace(/^\|/u, '').replace(/\|$/u, '')
  for (const character of trimmed) {
    if (escaped) {
      cell += character === '|' ? '|' : `\\${character}`
      escaped = false
      continue
    }
    if (character === '\\') {
      escaped = true
      continue
    }
    if (character === '|') {
      cells.push(cell.trim())
      cell = ''
      continue
    }
    cell += character
  }
  cells.push((escaped ? `${cell}\\` : cell).trim())
  return cells
}

const alignOf = (cell: string): Align => {
  const left = cell.startsWith(':')
  const right = cell.endsWith(':')
  return left && right ? 'center' : right ? 'right' : 'left'
}

/** The `| :--- | ---: |` row that turns the line above into a table, with the same column count. */
const isDelimiter = (line: string, columns: number): boolean => {
  if (columns > 1 && !line.includes('|')) return false
  const cells = rowCells(line)
  return cells.length === columns && cells.every(cell => delimiterCell.test(cell))
}

/** Columns a line starts with, a tab counting up to the next four-column stop. */
const indentOf = (line: string): number => {
  let width = 0
  for (const character of line) {
    if (character === ' ') width += 1
    else if (character === '\t') width += 4 - (width % 4)
    else break
  }
  return width
}

interface Marked {
  readonly indent: number
  readonly ordered: boolean
  readonly number: number
  readonly text: string
}

/** A list line's marker: how far it sits in, whether it counts, and its text after the marker. */
const markedOf = (line: string): Marked | undefined => {
  const match = listMarker.exec(line)
  if (match === null) return undefined
  const marker = match[2] ?? '-'
  const ordered = /\d/u.test(marker)
  return { indent: indentOf(match[1] ?? ''), ordered, number: ordered ? Number.parseInt(marker, 10) : 1, text: match[3] ?? '' }
}

interface ListRun {
  readonly list: List
  readonly next: number
}

/**
 * One list from `lines[index]`, a marked line, to the first line that is not its own: a marker indented deeper opens a
 * list under the current item, a line indented deeper without a marker continues the item's text, and a blank line
 * keeps the list going when the next line is one of its items or indented under them (a loose list).
 */
const listFrom = (lines: ReadonlyArray<string>, index: number): ListRun => {
  const first = markedOf(lines[index] ?? '')
  const base = first?.indent ?? 0
  const ordered = first?.ordered ?? false
  const items: Array<{ text: string; nested: Array<List> }> = []
  let at = index
  while (at < lines.length) {
    const line = lines[at] ?? ''
    if (line.trim() === '') {
      let ahead = at + 1
      while (ahead < lines.length && (lines[ahead] ?? '').trim() === '') ahead += 1
      const after = lines[ahead] ?? ''
      const marked = markedOf(after)
      const continues =
        marked === undefined ? indentOf(after) > base && after.trim() !== '' : marked.indent > base || (marked.indent === base && marked.ordered === ordered)
      if (ahead >= lines.length || !continues) break
      at = ahead
      continue
    }
    const marked = markedOf(line)
    const current = items.at(-1)
    if (marked !== undefined) {
      if (marked.indent < base) break
      if (marked.indent > base && current !== undefined) {
        const child = listFrom(lines, at)
        current.nested.push(child.list)
        at = child.next
        continue
      }
      if (marked.ordered !== ordered) break
      items.push({ text: marked.text, nested: [] })
      at += 1
      continue
    }
    if (current === undefined || indentOf(line) <= base || fence.test(line)) break
    current.text = `${current.text}\n${line.trim()}`
    at += 1
  }
  const start = first?.number ?? 1
  const drawn = items.map(item => {
    if (!item.text.includes('\n')) return item
    const blocks = parseBlocks(item.text)
    return blocks.some(block => block._tag !== 'Paragraph') ? { ...item, blocks } : item
  })
  const list: List = ordered && start !== 1 ? { _tag: 'List', ordered, start, items: drawn } : { _tag: 'List', ordered, items: drawn }
  return { list, next: at }
}

/**
 * Splits Markdown into blocks. An unclosed fence (a code block still streaming) runs to the end, so a partial answer
 * draws as code instead of jumping between shapes as it arrives; `open` marks it so a diagram waits for its closing
 * fence. A named HTML comment (`<!--name`) runs to its `-->` the same way, `open` until it arrives.
 */
export const parseBlocks = (source: string): ReadonlyArray<Block> => {
  const lines = source.replace(/\r\n?/gu, '\n').split('\n')
  const blocks: Array<Block> = []
  let paragraph: Array<string> = []
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ _tag: 'Paragraph', text: paragraph.join('\n') })
    paragraph = []
  }
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    const opened = fence.exec(line)
    if (opened !== null) {
      flush()
      const marker = opened[1] ?? '```'
      const body: Array<string> = []
      let closed = false
      index += 1
      while (index < lines.length) {
        if ((lines[index] ?? '').trim().startsWith(marker)) {
          closed = true
          break
        }
        body.push(lines[index] ?? '')
        index += 1
      }
      const code = { _tag: 'Code' as const, language: opened[2] ?? '', text: body.join('\n') }
      blocks.push(closed ? code : { ...code, open: true })
      index += 1
      continue
    }
    const comment = commentOpener.exec(line)
    if (comment !== null) {
      flush()
      // The body runs to the first `-->`, on this line or a later one; what follows it on its line is read again.
      const body: Array<string> = []
      let rest = (comment[2] ?? '').replace(/^\s+/u, '')
      let closed = false
      while (true) {
        const end = rest.indexOf('-->')
        if (end !== -1) {
          body.push(rest.slice(0, end).replace(/\s+$/u, ''))
          const after = rest.slice(end + 3)
          if (after.trim() === '') index += 1
          else lines[index] = after
          closed = true
          break
        }
        body.push(rest)
        index += 1
        if (index >= lines.length) break
        rest = lines[index] ?? ''
      }
      if (body[0] === '') body.shift()
      if (body.at(-1) === '') body.pop()
      const named = { _tag: 'Comment' as const, name: (comment[1] ?? '').toLowerCase(), text: body.join('\n') }
      blocks.push(closed ? named : { ...named, open: true })
      continue
    }
    if (line.includes('|') && index + 1 < lines.length) {
      const header = rowCells(line)
      const delimiter = lines[index + 1] ?? ''
      if (header.length > 0 && isDelimiter(delimiter, header.length)) {
        flush()
        const align = rowCells(delimiter).map(alignOf)
        const rows: Array<ReadonlyArray<string>> = []
        index += 2
        while (index < lines.length) {
          const row = lines[index] ?? ''
          if (row.trim() === '' || !row.includes('|')) break
          const rowS = rowCells(row)
          rows.push(header.map((_, column) => rowS[column] ?? ''))
          index += 1
        }
        blocks.push({ _tag: 'Table', header, align, rows })
        continue
      }
    }
    const title = heading.exec(line)
    if (title !== null) {
      flush()
      blocks.push({ _tag: 'Heading', level: (title[1] ?? '#').length, text: title[2] ?? '' })
      index += 1
      continue
    }
    if (listMarker.test(line)) {
      flush()
      const { list, next } = listFrom(lines, index)
      blocks.push(list)
      index = next
      continue
    }
    if (quote.test(line)) {
      flush()
      const quoted: Array<string> = []
      while (index < lines.length && quote.test(lines[index] ?? '')) {
        quoted.push(quote.exec(lines[index] ?? '')?.[1] ?? '')
        index += 1
      }
      blocks.push({ _tag: 'Quote', text: quoted.join('\n') })
      continue
    }
    if (line.trim() === '') flush()
    else paragraph.push(line)
    index += 1
  }
  flush()
  return blocks
}
