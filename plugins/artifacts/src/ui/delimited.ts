/**
 * A CSV or TSV file as rows of cells: RFC 4180, and what files do beside it (a byte order mark, `;` from a French or
 * German spreadsheet, tabs, lone CR, uneven rows, a quote nobody closes). Pure: the table view draws what it answers.
 */

export interface Delimited {
  readonly header: ReadonlyArray<string>
  readonly rows: ReadonlyArray<ReadonlyArray<string>>
  /** How wide the widest row is; 0 for a file with nothing in it. */
  readonly columns: number
  /** Per column: whether every value it holds is a number. */
  readonly numeric: ReadonlyArray<boolean>
  /** The rows whose cells do not match the header one for one, and the number of the first (rows count from 1). */
  readonly uneven: { readonly count: number; readonly first: number }
  /** The row whose quote is never closed, 0 for the header, `null` when every quote is closed. */
  readonly openQuote: number | null
}

/** A spreadsheet's longest cell: in a shortened read, an open quote with more text than this behind it was never meant to open one. */
const longestCell = 32_767

/** Where the quote at `open` closes, or -1; a doubled quote is one of the cell's own. */
const closingQuote = (text: string, open: number): number => {
  let at = text.indexOf('"', open + 1)
  while (at !== -1 && text[at + 1] === '"') at = text.indexOf('"', at + 2)
  return at
}

const parse = (text: string, options: { readonly separator: string; readonly cut: boolean; readonly maxRows: number }) => {
  const { separator, cut, maxRows } = options
  const rows: Array<Array<string>> = []
  let openQuote: number | null = null
  let row: Array<string> = []
  let at = 0
  // Each turn reads one cell and what ends it, so a separator at the very end still leaves an empty cell behind it.
  let more = text !== ''
  while (more && rows.length < maxRows) {
    let cell = ''
    if (text[at] === '"') {
      const close = closingQuote(text, at)
      // The read stopped inside this cell: its row is not whole.
      if (close === -1 && cut && text.length - at <= longestCell) break
      if (close === -1) openQuote ??= rows.length
      else {
        cell = text
          .slice(at + 1, close)
          .replaceAll('""', '"')
          .replace(/\r\n?/gu, '\n')
        at = close + 1
      }
    }
    let end = at
    while (end < text.length && text[end] !== separator && text[end] !== '\n' && text[end] !== '\r') end++
    row.push(cell + text.slice(at, end))
    const ended = text[end]
    at = ended === '\r' && text[end + 1] === '\n' ? end + 2 : end + 1
    if (ended === separator) continue
    // The last row of a shortened read has no line break: it is not whole, unless it is all there is.
    if (ended !== undefined || !cut || rows.length === 0) rows.push(row)
    row = []
    more = at < text.length
  }
  return { rows, openQuote }
}

/** In the order a full tie is settled: text holds commas, seldom tabs. */
const separators = ['\t', ';', ',']
const sampleChars = 65_536
const sampleRows = 50

/** The separator that cuts the most rows as wide as the header; the wider table wins a tie, and a comma when none cuts anything. */
const separatorOf = (text: string): string => {
  const sample = text.slice(0, sampleChars)
  let best = { separator: ',', even: 0, width: 1 }
  for (const separator of separators) {
    const { rows } = parse(sample, { separator, cut: text.length > sampleChars, maxRows: sampleRows })
    const width = rows[0]?.length ?? 0
    const even = width < 2 ? 0 : rows.filter(row => row.length === width).length
    if (even > best.even || (even === best.even && width > best.width)) best = { separator, even, width }
  }
  return best.separator
}

/** A count, a price, a share: grouped by `,`, `.`, `'` or a space, in English or French notation. A leading zero is a code. */
const number = /^[-+−]?[$€£]?\s?(?!0\d)(?:\d{1,3}(?:[,.' \u00A0\u202F]\d{3})+|\d+)(?:[.,]\d+)?(?:e[-+]?\d+)?\s?[%$€£]?$/iu
/** What a column of numbers writes where it has none. */
const noNumber = new Set(['', '-', '–', '—', 'n/a', 'na', 'null'])

const isNumeric = (rows: ReadonlyArray<ReadonlyArray<string>>, column: number): boolean => {
  let found = false
  for (const row of rows) {
    const value = (row[column] ?? '').trim()
    if (noNumber.has(value.toLowerCase())) continue
    if (value.length > 40 || !number.test(value)) return false
    found = true
  }
  return found
}

/** Reads `text`: `tabs` for a file that says tabs part its cells, `cut` when the text is only the start of the file. */
export const readDelimited = (text: string, options: { readonly tabs: boolean; readonly cut: boolean }): Delimited => {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text
  const separator = options.tabs ? '\t' : separatorOf(body)
  const parsed = parse(body, { separator, cut: options.cut, maxRows: Number.POSITIVE_INFINITY })
  const columns = parsed.rows.reduce((widest, row) => Math.max(widest, row.length), 0)
  const isBlank = (row: ReadonlyArray<string>) => row.length === 1 && row[0] === ''
  if (parsed.rows.every(isBlank)) return { header: [], rows: [], columns: 0, numeric: [], uneven: { count: 0, first: 0 }, openQuote: null }
  // A blank line parts nothing, except in a single column, where it is an empty value.
  const whole = columns === 1 ? parsed.rows : parsed.rows.filter(row => !isBlank(row))
  const [header = [], ...rows] = whole
  const isUneven = (row: ReadonlyArray<string>) => row.length !== header.length
  const quoted = parsed.openQuote === null ? undefined : parsed.rows[parsed.openQuote]
  return {
    header,
    rows,
    columns,
    numeric: Array.from({ length: columns }, (_, column) => isNumeric(rows, column)),
    uneven: { count: rows.filter(isUneven).length, first: rows.findIndex(isUneven) + 1 },
    openQuote: quoted === undefined ? null : whole.indexOf(quoted),
  }
}
