import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes } from '@notrecode/web-plugin/design'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { Schema } from 'effect'
import { type Delimited, readDelimited } from './delimited.ts'

/**
 * A CSV or TSV file as a table: a header that stays, a scroll of its own so a wide table never moves the page, numbers
 * lined up at the end, and a line that counts the rows and columns. A long file is drawn a page of rows at a time. Every
 * cell is a text node: a file that came from anywhere draws no element of its own.
 */

/** One page draws at most this many cells and rows, so a 20,000-row file opens as fast as a short one. */
const pageCells = 6_000
const pageRows = 500
const fewestRows = 25
const mostColumns = 100
const cellChars = 1_000

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0, minHeight: 0, width: '100%' }),
  notes: css.class({
    flex: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    margin: 0,
    paddingBlock: 1,
    paddingInline: 3,
    listStyle: 'none',
    color: 'fg-muted',
    fontSize: 'sm',
    paneNarrow: { paddingInline: 1.5 },
    phone: { paddingInline: 1.5 },
  }),
  scroll: css.class({
    flex: '1 1 auto',
    minHeight: 0,
    overflow: 'auto',
    overscrollBehavior: 'contain',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
  }),
  // Separate borders: a collapsed one stays behind when its sticky header moves.
  table: css.class({ width: 'max-content', minWidth: '100%', borderCollapse: 'separate', borderSpacing: 0, color: 'fg', fontSize: 'sm', lineHeight: 'snug' }),
  head: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    paddingBlock: 0.75,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border-strong',
    backgroundColor: 'bg-muted',
    fontWeight: 'medium',
    verticalAlign: 'bottom',
  }),
  cell: css.class({
    paddingBlock: 0.75,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    verticalAlign: 'top',
  }),
  words: css.class({ textAlign: 'start', maxWidth: '360px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', phone: { maxWidth: '240px' } }),
  number: css.class({ textAlign: 'end', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }),
  row: css.class({ color: 'fg-muted', fontWeight: 'normal', fontSize: 'xs' }),
  foot: css.class({
    flex: 'none',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 1,
    paddingBlock: 0.75,
    paddingInline: 3,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    color: 'fg-muted',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    paneNarrow: { paddingInline: 1.5 },
    phone: { paddingInline: 1.5 },
  }),
  pager: css.class({ display: 'flex', alignItems: 'center', gap: 0.5 }),
}

const TableMessage = UiSchema.TaggedEnum({ PickedPage: { page: Schema.Int } })

const TableDef = Html.component({
  name: 'DelimitedTable',
  props: Schema.Struct({
    name: Schema.String,
    text: Schema.String,
    /** The file says tabs part its cells; otherwise the separator is looked for. */
    tabs: Schema.Boolean,
    truncated: Schema.Boolean,
    /** The attribute of the table's box; the page buttons carry `<marker>-page`. */
    marker: Schema.String,
    /** Where the whole text is when the table leaves some out, as the words to act on; `Download` unless said. */
    whole: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({ table: Schema.declare((value): value is Delimited => typeof value === 'object' && value !== null), page: Schema.Int }),
  message: TableMessage,
})

const count = (value: number): string => value.toLocaleString('en')
const counted = (value: number, one: string): string => `${count(value)} ${one}${value === 1 ? '' : 's'}`

/** What a page of the table holds and leaves out. */
const pageOf = (table: Delimited, page: number) => {
  const columns = Math.min(table.columns, mostColumns)
  const size = Math.min(pageRows, Math.max(fewestRows, Math.floor(pageCells / columns)))
  const from = page * size
  return { columns, from, rows: table.rows.slice(from, from + size), last: Math.max(0, Math.ceil(table.rows.length / size) - 1) }
}

/** What the table does not show as the file writes it, one line each. */
const notesOf = (table: Delimited, shown: ReturnType<typeof pageOf>, whole: string): ReadonlyArray<string> => {
  const { uneven, openQuote } = table
  const notes: Array<string> = []
  if (uneven.count === 1) notes.push(`Row ${count(uneven.first)} has more or fewer cells than the header.`)
  if (uneven.count > 1) notes.push(`${count(uneven.count)} rows have more or fewer cells than the header, the first is row ${count(uneven.first)}.`)
  if (openQuote !== null) notes.push(`A quote opened in ${openQuote === 0 ? 'the header' : `row ${count(openQuote)}`} is never closed, so it is shown as text.`)
  if (table.columns > shown.columns) notes.push(`Showing the first ${count(shown.columns)} of ${count(table.columns)} columns. ${whole} for the rest.`)
  if (shown.rows.some(row => row.some(cell => cell.length > cellChars)))
    notes.push(`Cells are cut after ${count(cellChars)} characters. ${whole} for the whole text.`)
  return notes
}

const countLine = (table: Delimited, shown: ReturnType<typeof pageOf>, truncated: boolean): string => {
  const total = table.rows.length
  const rows =
    shown.last === 0
      ? `${truncated ? 'The first ' : ''}${counted(total, 'row')}`
      : `Rows ${count(shown.from + 1)}–${count(shown.from + shown.rows.length)} of ${truncated ? 'the first ' : ''}${count(total)}`
  return `${rows} · ${counted(table.columns, 'column')}`
}

const cut = (cell: string): string => (cell.length > cellChars ? `${cell.slice(0, cellChars)}…` : cell)

export const DelimitedTable = TableDef.make({
  init: $ => $.set({ table: readDelimited($.props.text, { tabs: $.props.tabs, cut: $.props.truncated }), page: 0 }),
  update: { PickedPage: ($, { page }) => $.evolve({ page }) },
  view: (h, { table, page }) => {
    const { name, truncated, marker } = h.props
    if (table.columns === 0)
      return h.div
        .attr(marker, 'empty')
        .class(styles.root)
        .children(PanelParts.empty(h, { title: 'This file is empty', text: 'It has no rows and no columns.' }))
    const shown = pageOf(table, page)
    const columns = Array.from({ length: shown.columns }, (_, column) => column)
    const look = (column: number) => (table.numeric[column] === true ? styles.number : styles.words)
    const notes = notesOf(table, shown, h.props.whole ?? 'Download')
    const step = (label: string, to: number, off: boolean) =>
      Button(h, { props: { type: 'button', disabled: off }, onPress: TableMessage.PickedPage({ page: to }) })
        .attr(`${marker}-page`, label.toLowerCase())
        .class(buttonClasses.ghostSm)
        .children(label)
    return h.div
      .attr(marker, '')
      .class(styles.root)
      .children(
        notes.length > 0 &&
          h.ul
            .attr(`${marker}-notes`, '')
            .attr('role', 'list')
            .class(styles.notes)
            .children(notes.map(note => h.li.key(note).children(note))),
        // Keyed by its page: another page starts at its own top.
        h.div
          .key(`page:${page}`)
          .attr(`${marker}-scroll`, '')
          .attr('role', 'region')
          .attr('aria-label', `${name}, a table`)
          .attr('tabindex', '0')
          .class(styles.scroll)
          // The arrows scroll the table: its own handler, with no message, keeps them from a surface that steps through files with them.
          .on('keydown', () => undefined)
          .children(
            h.table.class(styles.table).children(
              h.thead.children(
                h.tr.children(
                  h.th
                    .key('row')
                    .attr('scope', 'col')
                    .attr('aria-label', 'Row')
                    .class(classes(styles.head, styles.number, styles.row))
                    .children('#'),
                  columns.map(column =>
                    h.th
                      .key(String(column))
                      .attr('scope', 'col')
                      .class(classes(styles.head, look(column)))
                      .children(cut(table.header[column] ?? '') || `Column ${column + 1}`),
                  ),
                ),
              ),
              h.tbody.children(
                shown.rows.map((row, index) =>
                  h.tr.key(String(index)).children(
                    h.th
                      .key('row')
                      .attr('scope', 'row')
                      .class(classes(styles.cell, styles.number, styles.row))
                      .children(count(shown.from + index + 1)),
                    columns.map(column =>
                      h.td
                        .key(String(column))
                        .class(classes(styles.cell, look(column)))
                        .children(cut(row[column] ?? '')),
                    ),
                  ),
                ),
              ),
            ),
          ),
        h.div.class(styles.foot).children(
          h.span
            .attr(`${marker}-count`, '')
            .attr('role', 'status')
            .children(countLine(table, shown, truncated)),
          shown.last > 0 &&
            h.div
              .attr('role', 'group')
              .attr('aria-label', 'Pages of rows')
              .class(styles.pager)
              .children(
                step('First', 0, page === 0),
                step('Previous', page - 1, page === 0),
                step('Next', page + 1, page === shown.last),
                step('Last', shown.last, page === shown.last),
              ),
        ),
      )
  },
})
