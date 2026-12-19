import { Clock, Option, Schema } from 'effect'
import type { RenderFormatterOutput } from './render-formatter-output.ts'
import { TextKit } from './text.ts'

/**
 * How a channel shows an exposed operation's result as text: the CLI's generated commands, the TUI and the web palette
 * all read the `render` an exposure entry declares, so a plugin writes its human rendering once, as data.
 *
 * A template is plain text with placeholders:
 *
 * - `{path}` reads a dotted path (`{note.id}`) from the current row, falling back to the enclosing rows and the output;
 *   `{@count}` is the length of the list being rendered, `{@index}` the row's position from 1.
 * - `{path|format|format:arg}` pipes the value through formats: `time` (ISO from epoch milliseconds), `ago` (how long
 *   ago, `5m ago`, `Nov 27` past a week), `until` (how far ahead, `in 3h`, `now` once passed), `day` (a timeline's day heading: `Today`, `Yesterday`, `Dec 12`), `fixed:N`,
 *   `dollars` (micro-dollars), `bytes` (binary units: `1.5 KiB`, `17.5 GiB`), `join[:sep]`, `count[:field]` (array length, or how many have `field` truthy), `json`,
 *   `default:text` (when empty), `yes:text` / `no:text` (when truthy / falsy), `present:text` / `missing:text`,
 *   `unless:value` (empty when equal), `first` / `last` (an array's element), `pick:path` (a field of an object value),
 *   `pad:N` / `padStart:N` (to a width), `head:N` (the first N characters), `brief:N` (the first N characters at a word
 *   boundary, `…` when it cut), `firstLine`, `chomp` (one trailing newline off),
 *   `map:a=x,b=y,*=z` (a value to a word, `*` for the rest), `guard` (prints nothing, but counts for `[[…]]`).
 * - `[[…]]` is optional: it prints only when every placeholder inside it has a value (not null, missing, `''` or `[]`).
 *
 * A line whose template has placeholders and renders to nothing is left out; a literal `''` prints a blank line.
 * Blocks nest up to four levels: `{each}` repeats its lines per element of a list (an object's entries are
 * `{key, value}` rows), optionally filtered (`where`), sorted (`sort`, a dotted path), cut (`take`) and grouped
 * (`group`: a template whose rendered text, changing from one row to the next, prints once as that group's heading—
 * `group: '{at|day}'` over rows already newest first); `{when}` prints its lines only when its template renders to
 * something.
 */

/** One output line, or a status line (stderr in the CLI). */
const LeafLine = Schema.Union([Schema.String, Schema.Struct({ status: Schema.String })])

const Blocks = <Inner extends Schema.Top>(inner: Inner) =>
  Schema.Union([
    LeafLine,
    Schema.Struct({
      /** Dotted path to the list; `''` is the output itself. */
      each: Schema.String,
      lines: Schema.Array(inner),
      /** Printed instead when the list is empty. */
      empty: Schema.optionalKey(Schema.String),
      /** Keeps the rows whose `field` equals the template, rendered in the enclosing row (items of one column). */
      where: Schema.optionalKey(Schema.Struct({ field: Schema.String, equals: Schema.String })),
      /** Dotted path each row is ordered by (text order). */
      sort: Schema.optionalKey(Schema.String),
      /** Only the first rows. */
      take: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      /**
       * A group's heading template: printed once before each run of rows whose rendered text is the same, which is how a
       * timeline reads by day (`'{at|day}'` over rows already ordered newest first). Rows that render to nothing group
       * with nothing.
       */
      group: Schema.optionalKey(Schema.String),
    }),
    /** Lines printed only when the `when` template renders to something (`{commands|count}` …). */
    Schema.Struct({ when: Schema.String, lines: Schema.Array(inner) }),
  ])

/** Blocks nest four levels: a list of rows that list their children, which list theirs (a diff: files, hunks, lines). */
export const RenderLine = Blocks(Blocks(Blocks(Blocks(LeafLine))))
export type RenderLine = typeof RenderLine.Type

const RenderColumn = Schema.Struct({ label: Schema.String, value: Schema.String })

const TextRender = Schema.TaggedStruct('Text', { lines: Schema.Array(RenderLine) })

/** Rows under aligned column labels: a table in the web palette, padded columns in a terminal. */
const TableRender = Schema.TaggedStruct('Table', {
  /** Dotted path to the rows; omitted is the output itself. */
  rows: Schema.optionalKey(Schema.String),
  columns: Schema.NonEmptyArray(RenderColumn),
  empty: Schema.optionalKey(Schema.String),
  /**
   * Hint lines after the table, rendered against the output (`{@count}` is the row count); an `each` block over the rows
   * adds what a row offers beyond its cells (the commands that answer it).
   */
  after: Schema.optionalKey(Schema.Array(RenderLine)),
})

/** Rendering is another operation's job: it gets `RenderFormatterInput` and answers `RenderFormatterOutput`. */
const FormatterRender = Schema.TaggedStruct('Formatter', { operation: Schema.NonEmptyString })

export const RenderSpec = Schema.Union([TextRender, TableRender, FormatterRender])
export type RenderSpec = typeof RenderSpec.Type

/** One rendered line; `status` lines go to stderr in the CLI and are dimmed elsewhere. */
export interface RenderedLine {
  readonly status: boolean
  readonly text: string
}

/** A rendered table, kept structured so a page can draw cells; `lines` is the same table as padded text. */
export interface RenderedTable {
  readonly columns: ReadonlyArray<string>
  readonly rows: ReadonlyArray<ReadonlyArray<string>>
}

export interface Rendered {
  readonly lines: ReadonlyArray<RenderedLine>
  readonly table: RenderedTable | undefined
  /**
   * What follows a table: a count, a page hint. Kept apart from `lines` so a channel that lays the rows out for its own
   * width (`TableLayout.lines`) redraws them without losing the framing.
   */
  readonly after: ReadonlyArray<RenderedLine>
}

/** A JSON value inside an operation's output: what a template placeholder reads, or `undefined` where it reads nothing. */
type Json = typeof Schema.Json.Type

const decodeJson = Schema.decodeUnknownOption(Schema.Json)
const decodeJsonObject = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
const decodeJsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json))

const asJson = (value: unknown): Json | undefined => Option.getOrUndefined(decodeJson(value))
const asObject = (value: unknown): { readonly [key: string]: Json } | undefined => Option.getOrUndefined(decodeJsonObject(value))
const asArray = (value: unknown): ReadonlyArray<Json> | undefined => Option.getOrUndefined(decodeJsonArray(value))

/** The rows a template sees, innermost first, and the list it belongs to. */
interface Scope {
  readonly frames: ReadonlyArray<Json | undefined>
  readonly input: Json | undefined
  readonly count: number
  readonly index: number
  /** The moment ages and day headings are read against: the renderer's clock, or the one a test pins. */
  readonly now: number
}

const read = (value: unknown, path: string): Json | undefined => {
  if (path === '') return asJson(value)
  return path.split('.').reduce<Json | undefined>((current, segment) => asObject(current)?.[segment], asJson(value))
}

const lookup = (scope: Scope, path: string): Json | undefined => {
  if (path === '@count') return scope.count
  if (path === '@index') return scope.index
  if (path === '.') return asJson(scope.frames[0])
  if (path === '@input' || path.startsWith('@input.')) return read(scope.input, path.slice('@input.'.length))
  const head = path.split('.')[0] ?? ''
  const frame = scope.frames.find(each => asObject(each) !== undefined && head in (asObject(each) ?? {}))
  return read(frame ?? scope.frames[0], path)
}

const isEmpty = (value: Json | undefined) => value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)

const text = (value: Json | undefined): string => {
  if (isEmpty(value)) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

const truthy = (value: Json | undefined) => !isEmpty(value) && value !== false && value !== 0

/** Applies one `|format[:arg]`; the result is still a value, so formats chain. */
const format = (value: Json | undefined, spec: string, now: number): Json | undefined => {
  const colon = spec.indexOf(':')
  const name = colon === -1 ? spec : spec.slice(0, colon)
  const arg = colon === -1 ? undefined : spec.slice(colon + 1)
  switch (name) {
    case 'time':
      return typeof value === 'number' ? new Date(value).toISOString() : value
    case 'ago':
      return typeof value === 'number' ? TextKit.age({ now, at: value, style: 'detail' }) : value
    case 'until':
      return typeof value === 'number' ? TextKit.until({ now, at: value }) : value
    case 'day':
      return typeof value === 'number' ? TextKit.day({ now, at: value }) : value
    case 'fixed':
      return typeof value === 'number' ? value.toFixed(Number(arg ?? '0')) : value
    case 'dollars':
      return typeof value === 'number' ? `$${(value / 1_000_000).toFixed(2)}` : value
    case 'bytes':
      return typeof value === 'number' ? TextKit.bytes(value) : value
    case 'join':
      return (
        asArray(value)
          ?.map(text)
          .join(arg ?? ', ') ?? value
      )
    case 'count': {
      const list = asArray(value)
      if (list === undefined) return value
      return arg === undefined ? list.length : list.filter(item => truthy(read(item, arg))).length
    }
    case 'json':
      return value === undefined ? value : JSON.stringify(value)
    case 'default':
      return isEmpty(value) ? (arg ?? '') : value
    case 'yes':
      return truthy(value) ? (arg ?? '') : ''
    case 'no':
      return truthy(value) ? '' : (arg ?? '')
    case 'present':
      return isEmpty(value) ? '' : (arg ?? '')
    case 'missing':
      return isEmpty(value) ? (arg ?? '') : ''
    case 'unless':
      return text(value) === (arg ?? '') ? '' : value
    case 'first':
      return asArray(value)?.[0] ?? value
    case 'last':
      return asArray(value)?.at(-1) ?? value
    case 'pick':
      return read(value, arg ?? '')
    case 'pad':
      return text(value).padEnd(Number(arg ?? '0'))
    case 'padStart':
      return text(value).padStart(Number(arg ?? '0'))
    case 'head':
      return typeof value === 'string' ? value.slice(0, Number(arg ?? '0')) : value
    case 'brief': {
      // A word boundary before the cut, so a long failure reads as a sentence start instead of ending mid-token.
      if (typeof value !== 'string') return value
      const limit = Number(arg ?? '80')
      if (value.length <= limit) return value
      const cut = value.slice(0, limit)
      const space = cut.lastIndexOf(' ')
      return `${(space > limit / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
    }
    case 'firstLine':
      return typeof value === 'string' ? (value.split('\n')[0] ?? '') : value
    case 'chomp':
      return typeof value === 'string' && value.endsWith('\n') ? value.slice(0, -1) : value
    case 'map': {
      const pairs = (arg ?? '').split(',').map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)] as const)
      const found = pairs.find(([key]) => key === text(value)) ?? pairs.find(([key]) => key === '*')
      return found === undefined ? value : found[1]
    }
    default:
      return value
  }
}

/** A placeholder's value after its formats, and whether it counts as present for `[[…]]`. */
const placeholder = (scope: Scope, body: string) => {
  const [path = '', ...formats] = body.split('|')
  const guarded = formats.at(-1) === 'guard'
  const value = (guarded ? formats.slice(0, -1) : formats).reduce((current, each) => format(current, each, scope.now), lookup(scope, path.trim()))
  return { text: guarded ? '' : text(value), present: !isEmpty(value) && !(guarded && value === false) }
}

interface Fill {
  readonly text: string
  /** Every placeholder had a value. */
  readonly complete: boolean
  readonly placeholders: number
}

/** Fills `{…}` placeholders and `[[…]]` optional groups (which nest). */
const fill = (template: string, scope: Scope): Fill => {
  let output = ''
  let complete = true
  let placeholders = 0
  let index = 0
  while (index < template.length) {
    if (template.startsWith('[[', index)) {
      let depth = 1
      let end = index + 2
      while (end < template.length && depth > 0) {
        if (template.startsWith('[[', end)) {
          depth += 1
          end += 2
        } else if (template.startsWith(']]', end)) {
          depth -= 1
          end += 2
        } else end += 1
      }
      const inner = fill(template.slice(index + 2, depth === 0 ? end - 2 : end), scope)
      placeholders += inner.placeholders
      if (inner.complete) output += inner.text
      index = end
      continue
    }
    const char = template[index] ?? ''
    if (char === '{') {
      const close = template.indexOf('}', index)
      if (close !== -1) {
        const value = placeholder(scope, template.slice(index + 1, close))
        placeholders += 1
        if (!value.present) complete = false
        output += value.text
        index = close + 1
        continue
      }
    }
    output += char
    index += 1
  }
  return { text: output, complete, placeholders }
}

/** A line template: `undefined` when it has placeholders and rendered to nothing. */
const line = (template: string, scope: Scope): string | undefined => {
  const filled = fill(template, scope)
  return filled.placeholders > 0 && filled.text === '' ? undefined : filled.text
}

const asRows = (value: unknown): ReadonlyArray<Json> => {
  const list = asArray(value)
  if (list !== undefined) return list
  const object = asObject(value)
  return object === undefined ? [] : Object.entries(object).map(([key, entry]) => ({ key, value: entry }))
}

type Block = Exclude<RenderLine, string | { readonly status: string }>

const rowsOf = (entry: Extract<Block, { readonly each: string }>, scope: Scope) => {
  const all = asRows(lookup(scope, entry.each))
  const where = entry.where
  const wanted = where === undefined ? undefined : fill(where.equals, scope).text
  const kept = where === undefined ? all : all.filter(row => text(read(row, where.field)) === wanted)
  const sortBy = entry.sort
  const sorted = sortBy === undefined ? kept : kept.toSorted((left, right) => text(read(left, sortBy)).localeCompare(text(read(right, sortBy))))
  return entry.take === undefined ? sorted : sorted.slice(0, entry.take)
}

const linesOf = (lines: ReadonlyArray<RenderLine>, scope: Scope): ReadonlyArray<RenderedLine> =>
  lines.flatMap((entry): ReadonlyArray<RenderedLine> => {
    if (typeof entry === 'string') {
      const rendered = line(entry, scope)
      return rendered === undefined ? [] : [{ status: false, text: rendered }]
    }
    if ('status' in entry) {
      const rendered = line(entry.status, scope)
      return rendered === undefined ? [] : [{ status: true, text: rendered }]
    }
    if ('when' in entry) return fill(entry.when, scope).text === '' ? [] : linesOf(entry.lines, scope)
    const list = rowsOf(entry, scope)
    if (list.length === 0) {
      const rendered = entry.empty === undefined ? undefined : line(entry.empty, scope)
      return rendered === undefined ? [] : [{ status: false, text: rendered }]
    }
    let heading: string | undefined
    return list.flatMap((row, position) => {
      const rowScope: Scope = { frames: [row, ...scope.frames], input: scope.input, count: list.length, index: position + 1, now: scope.now }
      const grouped = entry.group === undefined ? undefined : line(entry.group, rowScope)
      const printed = grouped === undefined || grouped === '' || grouped === heading ? [] : [{ status: false, text: grouped }]
      heading = grouped ?? heading
      return [...printed, ...linesOf(entry.lines, rowScope)]
    })
  })

/** Columns between two table cells. */
const ColumnGap = 2

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** Ranges that take two terminal columns: CJK, Hangul, the full-width forms and the emoji blocks. */
const isWide = (code: number): boolean =>
  (code >= 0x1100 && code <= 0x115f) ||
  (code >= 0x2e80 && code <= 0x303e) ||
  (code >= 0x3041 && code <= 0x33ff) ||
  (code >= 0x3400 && code <= 0x4dbf) ||
  (code >= 0x4e00 && code <= 0x9fff) ||
  (code >= 0xa000 && code <= 0xa4cf) ||
  (code >= 0xac00 && code <= 0xd7a3) ||
  (code >= 0xf900 && code <= 0xfaff) ||
  (code >= 0xfe30 && code <= 0xfe4f) ||
  (code >= 0xff00 && code <= 0xff60) ||
  (code >= 0xffe0 && code <= 0xffe6) ||
  (code >= 0x1f300 && code <= 0x1f64f) ||
  (code >= 0x1f900 && code <= 0x1f9ff) ||
  (code >= 0x20000 && code <= 0x3fffd)

const graphemes = (text: string): ReadonlyArray<string> =>
  // ASCII is the common case and the segmenter is the slow part of it.
  /^[\x20-\x7e]*$/u.test(text) ? text.split('') : Array.from(segmenter.segment(text), segment => segment.segment)

/** Columns a string occupies: 0 for a control or combining-only cluster, 2 for a wide one (CJK, emoji), else 1. */
const widthOf = (text: string): number => {
  if (/^[\x20-\x7e]*$/u.test(text)) return text.length
  let width = 0
  for (const grapheme of graphemes(text)) {
    const code = grapheme.codePointAt(0) ?? 0
    if (code < 0x20 || (code >= 0x7f && code < 0xa0) || (code >= 0x300 && code <= 0x36f)) continue
    width += grapheme.includes('\u{fe0f}') || isWide(code) ? 2 : 1
  }
  return width
}

/** `text` cut to `columns`, ending with `…` when something was cut: a long cell never wraps a row. */
const cutTo = (text: string, columns: number): string => {
  if (columns <= 0) return ''
  if (widthOf(text) <= columns) return text
  let out = ''
  let used = 0
  for (const grapheme of graphemes(text)) {
    const next = widthOf(grapheme)
    if (used + next > columns - 1) break
    out += grapheme
    used += next
  }
  return `${out}…`
}

/** `text` padded (or cut, with `…`) to exactly `columns`. */
const fitCell = (text: string, columns: number): string => {
  const cut = cutTo(text, columns)
  return cut + ' '.repeat(Math.max(0, columns - widthOf(cut)))
}

/** The header and rows at their natural widths, no column wider than its widest cell. */
const pad = (cells: ReadonlyArray<string>, widths: ReadonlyArray<number>) =>
  cells
    .map((cell, column) => (column === cells.length - 1 ? cell : cell + ' '.repeat(Math.max(0, (widths[column] ?? 0) - widthOf(cell)))))
    .join('  ')
    .trimEnd()

const naturalWidths = (table: RenderedTable): ReadonlyArray<number> =>
  table.columns.map((label, column) => Math.max(widthOf(label), ...table.rows.map(row => widthOf(row[column] ?? ''))))

/** A cell holding a space is prose (`default — fs.edit notes.txt: …`), the one kind of value a channel may shorten. */
const isProse = (cell: string) => cell.includes(' ')

/**
 * The widths a table is drawn at: its prose columns give way (their cells cut with `…`) until the row fits `available`
 * columns. An id, a timestamp or a number is never cut — a shortened one is a value nobody can use — so a table whose
 * machine columns alone are wider than the channel is drawn at its natural widths, and the caller's terminal wraps it
 * (`plans/` O2 draws such a table vertically instead).
 */
const fitWidths = (table: RenderedTable, natural: ReadonlyArray<number>, available: number): ReadonlyArray<number> => {
  const prose = table.columns.map((_, column) => table.rows.some(row => isProse(row[column] ?? '')))
  const widths = [...natural]
  let total = widths.reduce((sum, width) => sum + width, 0)
  while (total > available) {
    let widest = -1
    for (let column = 0; column < widths.length; column += 1)
      if (prose[column] === true && (widths[column] ?? 0) > 1 && (widest === -1 || (widths[column] ?? 0) > (widths[widest] ?? 0))) widest = column
    if (widest === -1) return natural
    widths[widest] = (widths[widest] ?? 1) - 1
    total -= 1
  }
  return widths
}

/**
 * A rendered table laid out for a channel's width: the cells are padded to their column's width, the prose columns shrink
 * (their cells cut with `…`) until the row fits, and the framing lines follow it.
 */
export class TableLayout {
  static readonly lines = (options: {
    readonly table: RenderedTable
    readonly after: ReadonlyArray<RenderedLine>
    readonly width: number
  }): ReadonlyArray<RenderedLine> => {
    const natural = naturalWidths(options.table)
    const available = Math.max(options.table.columns.length, options.width - ColumnGap * (options.table.columns.length - 1))
    const widths = fitWidths(options.table, natural, available)
    const row = (cells: ReadonlyArray<string>) =>
      cells
        .map((cell, column) => (column === cells.length - 1 ? cutTo(cell, widths[column] ?? 0) : fitCell(cell, widths[column] ?? 0)))
        .join('  ')
        .trimEnd()
    return [{ status: false, text: row(options.table.columns) }, ...options.table.rows.map(cells => ({ status: false, text: row(cells) })), ...options.after]
  }
}

const tableOf = (spec: typeof TableRender.Type, output: Json | undefined, input: Json | undefined, now: number): Rendered => {
  const rows = asArray(read(output, spec.rows ?? '')) ?? []
  const root: Scope = { frames: [output], input, count: rows.length, index: 0, now }
  const after = linesOf(spec.after ?? [], root)
  if (rows.length === 0) {
    const empty = spec.empty === undefined ? undefined : line(spec.empty, root)
    return { lines: [...(empty === undefined ? [] : [{ status: false, text: empty }]), ...after], table: undefined, after }
  }
  const columns = spec.columns.map(column => column.label)
  const cells = rows.map((row, position) =>
    spec.columns.map(column => fill(column.value, { frames: [row, output], input, count: rows.length, index: position + 1, now }).text),
  )
  const widths = naturalWidths({ columns, rows: cells })
  return {
    lines: [{ status: false, text: pad(columns, widths) }, ...cells.map(row => ({ status: false, text: pad(row, widths) })), ...after],
    table: { columns, rows: cells },
    after,
  }
}

/**
 * Renders an operation's encoded output with a `Text` or `Table` spec. A `Formatter` spec is the caller's to run (it
 * calls an operation), so it renders `undefined` here.
 */
export const renderOutput = (options: {
  readonly spec: RenderSpec
  readonly output: unknown
  readonly input?: unknown
  /** The moment ages and day headings read against; defaults to now. */
  readonly now?: number
}): Rendered | undefined => {
  const spec = options.spec
  const now = options.now ?? Clock.Clock.defaultValue().currentTimeMillisUnsafe()
  if (spec._tag === 'Formatter') return undefined
  const output = asJson(options.output)
  const input = asJson(options.input)
  if (spec._tag === 'Table') return tableOf(spec, output, input, now)
  const scope: Scope = { frames: [output], input, count: asArray(output)?.length ?? 0, index: 0, now }
  // A `pad` aligns a column, never a line's end: the padding a last column leaves is not printed.
  const lines = linesOf(spec.lines, scope).map(line => ({ ...line, text: line.text.replace(/\s+$/u, '') }))
  return { lines, table: undefined, after: [] }
}

/** A formatter operation's answer, as rendered lines. */
export const renderedFromFormatter = (output: typeof RenderFormatterOutput.Type): Rendered => ({ lines: output.lines, table: undefined, after: [] })
