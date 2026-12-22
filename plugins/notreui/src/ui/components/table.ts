import type { View } from '@effect/ui'
import { Button, Input } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { srOnly } from '@notrecode/web-plugin/design'
import { searchField } from '@notrecode/web-plugin/search-field'
import { Coerce } from '../../lang/coerce.ts'
import type { Json, Value } from '../../lang/types.ts'
import type { RenderContext, Renderers } from '../render-types.ts'
import { Chart } from './charts.ts'

const { isComponent, isOptions, isRecord, list, number, text, unbind } = Coerce

/**
 * `Table` and `DataTable`, ported from `rune-betterui` `components.js` (MIT). A table sits in a box of its own that
 * scrolls sideways, so a wide table on a phone scrolls inside the card and never the page. `DataTable` adds a search,
 * a sort per column, pages and Copy CSV; its search text, sort and page are presentation state (`ctx.ui`), so they
 * keep working on a locked card.
 */

type Node<M> = View.Content<M>
type Row = ReadonlyArray<Value>

const styles = {
  frame: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, width: '100%' }),
  title: css.class({ margin: 0, color: 'fg', fontSize: 'base', fontWeight: 'medium', lineHeight: 'snug' }),
  scroll: css.class({
    maxWidth: '100%',
    overflowX: 'auto',
    overscrollBehaviorX: 'contain',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
  table: css.class({
    width: '100%',
    borderCollapse: 'collapse',
    color: 'fg',
    fontSize: 'md',
    lineHeight: 'snug',
    '&[data-striped] tbody tr:nth-child(even)': { backgroundColor: 'bg-muted' },
  }),
  th: css.class({
    paddingBlock: 0.75,
    paddingInline: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
    textAlign: 'start',
    whiteSpace: 'nowrap',
    verticalAlign: 'bottom',
  }),
  td: css.class({
    paddingBlock: 1.25,
    paddingInline: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    verticalAlign: 'top',
    '[data-compact] &': { paddingBlock: 0.75 },
  }),
  label: css.class({ fontWeight: 'medium' }),
  numeric: css.class({ textAlign: 'end', whiteSpace: 'nowrap', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums' }),
  best: css.class({ color: 'accent', fontWeight: 'medium' }),
  total: css.class({ fontWeight: 'medium', borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border-strong' }),
  caption: css.class({ captionSide: 'bottom', paddingTop: 0.75, color: 'fg-muted', fontSize: 'xs', textAlign: 'start' }),
  empty: css.class({ paddingBlock: 2, color: 'fg-muted', textAlign: 'center' }),
  sort: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    width: '100%',
    minHeight: '24px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontWeight: 'medium',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    '&[data-active]': { color: 'fg' },
    '&[data-numeric]': { justifyContent: 'flex-end' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  footer: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, color: 'fg-muted', fontSize: 'xs' }),
  count: css.class({ flex: '1 1 auto', fontVariantNumeric: 'tabular-nums' }),
  pager: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5 }),
  page: css.class({ minWidth: '40px', textAlign: 'center', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums' }),
}

// ---------------------------------------------------------------- cells

const NUMERIC = /^[\s$€£+\-−]*[\d.,]+\s*(%|[KMB]|ms|s|x)?$/

/** A cell as text: a component cell (`Badge("€9", …)`) reads as its first argument. */
const cellText = (cell: Value | undefined): string => {
  const v = unbind(cell)
  return isComponent(v) ? text(unbind(v.args[0])) : text(v)
}

/** `"$0,11"`, `"1.240,50"`, `"12%"` → a number; `null` when the cell is not a figure. */
const cellNumber = (cell: Value | undefined): number | null => {
  const t = cellText(cell).trim()
  return NUMERIC.test(t) ? number(t) : null
}

const isNumericColumn = (rows: ReadonlyArray<Row>, column: number): boolean =>
  rows.length > 0 &&
  rows.every(row => {
    const t = cellText(row[column]).trim()
    return t === '' || NUMERIC.test(t)
  })

/** Lower case with accents folded, so "Mexico" finds "México". */
const fold = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

/** RFC 4180: a cell holding a comma, quote or line break is quoted, its quotes doubled; rows end in CRLF. */
export const csvOf = (head: ReadonlyArray<string>, rows: ReadonlyArray<Row>): string => {
  const cell = (value: Value | undefined) => {
    const s = cellText(value)
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const line = (row: Row) => head.map((_, c) => cell(row[c])).join(',')
  return [head.map(h => cell(h)).join(','), ...rows.map(line)].join('\r\n')
}

const rowOf = (head: ReadonlyArray<string> | null, value: Value): Row => {
  const v = unbind(value)
  if (Chart.isList(v)) return v
  if (isOptions(v)) return head === null ? Object.values(v) : head.map(k => v[k] ?? null)
  return [v]
}

const firstOptions = (args: ReadonlyArray<Value>, from: number): { readonly [key: string]: Value } => {
  for (let i = from; i < args.length; i++) {
    const v = unbind(args[i])
    if (isOptions(v)) return v
  }
  return {}
}

/** `(columns, rows)` with rows as lists or maps by column, or `(rows)` whose first row is the header. */
const tableData = (args: ReadonlyArray<Value>): { readonly head: ReadonlyArray<string>; readonly rows: ReadonlyArray<Row> } | null => {
  const a = args.map(unbind).filter(x => !isOptions(x))
  const a0 = a[0]
  const a1 = a[1]
  if (Chart.isList(a0) && Chart.isList(a1) && a0.every(x => !Chart.isList(unbind(x)))) {
    const head = a0.map(x => text(unbind(x)))
    return { head, rows: a1.map(r => rowOf(head, r)) }
  }
  // Rows-with-header: the first row must be a row (a list or a map); a bare scalar is no table.
  const firstRaw = unbind(list(a0)[0])
  if (!Chart.isList(firstRaw) && !isOptions(firstRaw)) return null
  const all = list(a0).map(r => rowOf(null, r))
  const first = all[0]
  if (first === undefined) return null
  return { head: first.map(x => text(unbind(x))), rows: all.slice(1) }
}

const cellView = <M>(ctx: RenderContext<M>, value: Value | undefined, key: string): ReadonlyArray<Node<M> | string> => {
  const v = unbind(value)
  return isComponent(v) ? ctx.render(v, key) : [cellText(v)]
}

// ---------------------------------------------------------------- Table

const table = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>) => {
  const { h } = ctx
  const data = tableData(args)
  if (data === null) return null
  const opts = firstOptions(args, 1)
  const columns = Math.max(data.head.length, ...data.rows.map(r => r.length))
  if (columns === 0) return null
  const numeric = Array.from({ length: columns }, (_, c) => c > 0 && isNumericColumn(data.rows, c))
  const total = opts['total'] === true && data.rows.length > 0
  const highlightRaw = text(unbind(opts['highlight'])).toLowerCase()
  const highlight = ['min', 'max', 'rowmin', 'rowmax'].includes(highlightRaw) ? highlightRaw : ''
  // The best figure per column (`min`/`max`) or per row (`rowmin`/`rowmax`); the first column is the label.
  const best = new Set<string>()
  if (highlight !== '') {
    const pick = (cells: ReadonlyArray<readonly [number, number]>) => {
      const values = cells.flatMap(([r, c]) => {
        const n = cellNumber(data.rows[r]?.[c])
        return n === null ? [] : [[r, c, n] as const]
      })
      if (values.length < 2) return
      const target = (highlight.endsWith('max') ? Math.max : Math.min)(...values.map(x => x[2]))
      for (const [r, c, n] of values) if (n === target) best.add(`${r}.${c}`)
    }
    if (highlight.startsWith('row')) data.rows.forEach((_, r) => pick(Array.from({ length: columns - 1 }, (_, k) => [r, k + 1] as const)))
    else for (let c = 1; c < columns; c++) pick(data.rows.map((_, r) => [r, c] as const))
  }
  const sums = numeric.map((isNum, c) => (isNum ? data.rows.reduce((sum, row) => sum + (cellNumber(row[c]) ?? 0), 0) : null))
  const caption = text(unbind(opts['caption']))
  const cellClass = (c: number, extra?: string) =>
    [styles.td, numeric[c] ? styles.numeric : '', c === 0 ? styles.label : '', extra ?? ''].filter(x => x !== '').join(' ')
  return h.div
    .class(styles.scroll)
    .attr('role', 'region')
    .attr('aria-label', caption === '' ? 'Table' : caption)
    .attr('tabindex', '0')
    .children(
      h.table
        .class(styles.table)
        .attr('data-notreui-table', '')
        .attr('data-striped', opts['striped'] === true ? '' : undefined)
        .attr('data-compact', opts['compact'] === true ? '' : undefined)
        .children(
          caption !== '' && h.caption.class(styles.caption).children(caption),
          h.thead.children(
            h.tr.children(
              Array.from({ length: columns }, (_, c) =>
                h.th
                  .key(String(c))
                  .attr('scope', 'col')
                  .class(styles.th, numeric[c] ? styles.numeric : '')
                  .children(data.head[c] ?? ''),
              ),
            ),
          ),
          h.tbody.children(
            data.rows.map((row, r) =>
              h.tr.key(String(r)).children(
                Array.from({ length: columns }, (_, c) => {
                  const isBest = best.has(`${r}.${c}`)
                  return h.td
                    .key(String(c))
                    .class(cellClass(c, isBest ? styles.best : undefined))
                    .attr('data-best', isBest ? '' : undefined)
                    .children(
                      ...cellView(ctx, row[c], `${r}/${c}`),
                      isBest && h.span.class(srOnly).children(highlight.endsWith('max') ? ' (highest)' : ' (lowest)'),
                    )
                }),
              ),
            ),
          ),
          total &&
            h.tfoot.children(
              h.tr.children(
                Array.from({ length: columns }, (_, c) => {
                  const sum = sums[c]
                  return h.td
                    .key(String(c))
                    .class(cellClass(c, styles.total))
                    .children(c === 0 ? 'Total' : sum === null || sum === undefined ? '' : text(sum))
                }),
              ),
            ),
        ),
    )
}

// ---------------------------------------------------------------- DataTable

interface TableState {
  readonly q: string
  readonly sortCol: number
  readonly sortDir: 1 | -1
  readonly page: number
}

const stateOf = (json: Json | undefined): TableState => {
  const o = isRecord(json) ? json : {}
  return {
    q: typeof o['q'] === 'string' ? o['q'] : '',
    sortCol: typeof o['sortCol'] === 'number' ? o['sortCol'] : -1,
    sortDir: o['sortDir'] === -1 ? -1 : 1,
    page: typeof o['page'] === 'number' ? o['page'] : 0,
  }
}

const dataTable = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>) => {
  const { h } = ctx
  const a = args.map(unbind)
  let title: string | null = null
  let parsed: ReturnType<typeof tableData>
  let opts: { readonly [key: string]: Value }
  const a0 = a[0]
  if (typeof a0 === 'string' && a.length >= 3 && Chart.isList(a[1])) {
    title = a0
    parsed = tableData([a[1] ?? null, a[2] ?? null])
    opts = firstOptions(a, 3)
  } else if (Chart.isList(a0) && a.length >= 2 && Chart.isList(a[1])) {
    parsed = tableData([a0, a[1] ?? null])
    opts = firstOptions(a, 2)
  } else {
    parsed = tableData([a0 ?? null])
    opts = firstOptions(a, 1)
  }
  if (parsed === null || parsed.head.length === 0) return null
  const { head, rows } = parsed
  const columns = head.length
  const searchable = opts['search'] !== false
  const sortable = opts['sort'] !== false
  const sizeRaw = opts['pageSize'] === undefined ? 10 : Math.floor(number(opts['pageSize']))
  const pageSize = sizeRaw <= 0 ? Math.max(1, rows.length) : sizeRaw
  const key = `${ctx.path}:table`
  const state = stateOf(ctx.ui(key))
  const save = (next: Partial<TableState>) => ctx.setUi(key, { ...state, ...next })
  const numeric = Array.from({ length: columns }, (_, c) => isNumericColumn(rows, c))

  const needle = searchable ? fold(state.q.trim()) : ''
  let view = rows.map((row, index) => ({ row, index })).filter(({ row }) => needle === '' || row.some(cell => fold(cellText(cell)).includes(needle)))
  const sortCol = sortable && state.sortCol >= 0 && state.sortCol < columns ? state.sortCol : -1
  if (sortCol >= 0) {
    view = [...view].sort((x, y) => {
      let c: number
      if (numeric[sortCol]) c = number(cellText(x.row[sortCol])) - number(cellText(y.row[sortCol]))
      else {
        const xs = fold(cellText(x.row[sortCol]))
        const ys = fold(cellText(y.row[sortCol]))
        c = xs < ys ? -1 : xs > ys ? 1 : 0
      }
      return (c === 0 ? x.index - y.index : c) * state.sortDir
    })
  }
  const pages = Math.max(1, Math.ceil(view.length / pageSize))
  const page = Math.min(pages - 1, Math.max(0, Math.floor(state.page)))
  const shown = view.slice(page * pageSize, page * pageSize + pageSize)
  const csv = csvOf(
    head,
    view.map(v => v.row),
  )
  const label = title ?? 'Table'

  const headCell = (name: string, c: number) => {
    const active = sortCol === c
    const sort = active ? (state.sortDir === 1 ? 'ascending' : 'descending') : 'none'
    return h.th
      .key(String(c))
      .attr('scope', 'col')
      .attr('aria-sort', sortable ? sort : undefined)
      .class(styles.th, numeric[c] ? styles.numeric : '')
      .children(
        sortable
          ? Button(h, { onPress: active ? save({ sortDir: state.sortDir === 1 ? -1 : 1, page: 0 }) : save({ sortCol: c, sortDir: 1, page: 0 }) })
              .class(styles.sort)
              .attr('data-notreui-sort', String(c))
              .attr('data-active', active ? '' : undefined)
              .attr('data-numeric', numeric[c] ? '' : undefined)
              .children(name, h.span.attr('aria-hidden', 'true').children(active ? (state.sortDir === 1 ? '↑' : '↓') : ''))
          : name,
      )
  }

  return h.section
    .class(styles.frame)
    .attr('data-notreui-datatable', '')
    .attr('aria-label', label)
    .children(
      title !== null && h.div.class(styles.title).children(title),
      searchable &&
        Input(h, { props: { value: state.q }, onUpdate: ({ value }) => save({ q: value, page: 0 }) })
          .class(searchField)
          .attr('type', 'search')
          .attr('placeholder', 'Search')
          .attr('aria-label', `Search ${label.toLowerCase() === 'table' ? 'rows' : label}`)
          .attr('data-notreui-search', ''),
      h.div
        .class(styles.scroll)
        .attr('role', 'region')
        .attr('aria-label', label)
        .attr('tabindex', '0')
        .children(
          h.table
            .class(styles.table)
            .attr('data-notreui-table', '')
            .children(
              h.thead.children(h.tr.children(head.map(headCell))),
              h.tbody.children(
                shown.length === 0
                  ? h.tr.children(
                      h.td
                        .class(styles.td, styles.empty)
                        .attr('colspan', String(columns))
                        .children(rows.length === 0 ? 'No data' : 'No results'),
                    )
                  : shown.map(({ row, index }) =>
                      h.tr
                        .key(String(index))
                        .attr('data-notreui-row', '')
                        .children(
                          head.map((_, c) =>
                            h.td
                              .key(String(c))
                              .class(styles.td, numeric[c] ? styles.numeric : '')
                              .children(...cellView(ctx, row[c], `${index}/${c}`)),
                          ),
                        ),
                    ),
              ),
            ),
        ),
      h.div.class(styles.footer).children(
        h.span
          .class(styles.count)
          .attr('data-notreui-count', '')
          .attr('aria-live', 'polite')
          .children(view.length === rows.length ? `${rows.length} ${rows.length === 1 ? 'row' : 'rows'}` : `${view.length} of ${rows.length} rows`),
        Button(h, { onPress: ctx.copy(csv) })
          .class(buttonClasses.ghostSm)
          .attr('data-notreui-copy', '')
          .children('Copy CSV'),
        pages > 1 &&
          h.span.class(styles.pager).children(
            Button(h, { props: { disabled: page === 0 }, onPress: save({ page: page - 1 }) })
              .class(buttonClasses.ghostSm)
              .attr('aria-label', 'Previous page')
              .attr('data-notreui-page', 'prev')
              .children('‹'),
            h.span
              .class(styles.page)
              .attr('data-notreui-pages', '')
              .children(`${page + 1} / ${pages}`),
            Button(h, { props: { disabled: page >= pages - 1 }, onPress: save({ page: page + 1 }) })
              .class(buttonClasses.ghostSm)
              .attr('aria-label', 'Next page')
              .attr('data-notreui-page', 'next')
              .children('›'),
          ),
      ),
    )
}

/** Whether `Table`'s arguments hold a table: `notreui.check` names the ones that draw nothing. */
export const isTable = (args: ReadonlyArray<Value>): boolean => (tableData(args)?.head.length ?? 0) > 0

export const tableRenderers: Renderers = {
  Table: (ctx, args) => table(ctx, args),
  DataTable: (ctx, args) => dataTable(ctx, args),
}
