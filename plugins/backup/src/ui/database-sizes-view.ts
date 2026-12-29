import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { CommandLines } from '@notrecode/web-plugin/command-line'
import { classes, settingsNote } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PanelParts } from '@notrecode/web-plugin/panel'
import type { DatabaseSizes } from '../backup-contracts.ts'

/**
 * The Database size part of Settings › Backup: which table takes the space, as the last automatic backup measured it on
 * its own copy. It draws an answer and offers no way to take a new one: measuring reads the whole database.
 */

/** How many tables show before "Show all": the ones a person looks for are the largest. */
const shownFirst = 10

type Table = DatabaseSizes['tables'][number]

const wideColumns = '16px minmax(0, 1fr) 6rem 6rem 7rem 7rem'

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, containerType: 'inline-size' }),
  heading: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  facts: css.class({ display: 'flex', flexWrap: 'wrap', rowGap: 1, columnGap: 4, margin: 0 }),
  fact: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25 }),
  term: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  value: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium', fontVariantNumeric: 'tabular-nums' }),
  head: css.class({
    display: 'grid',
    gridTemplateColumns: wideColumns,
    columnGap: 1.5,
    paddingBlock: 0.75,
    color: 'fg-muted',
    fontSize: 'sm',
    textAlign: 'end',
    '@container (inline-size < 40rem)': { display: 'none' },
  }),
  headName: css.class({ gridColumn: '2', textAlign: 'start' }),
  list: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  item: css.class({ borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
  row: css.class({
    display: 'grid',
    gridTemplateColumns: wideColumns,
    alignItems: 'center',
    columnGap: 1.5,
    rowGap: 0.25,
    minHeight: '32px',
    paddingBlock: 0.75,
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    listStyle: 'none',
    '&::-webkit-details-marker': { display: 'none' },
    'summary&': { cursor: 'pointer', _hover: { backgroundColor: 'bg-hover' } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '@container (inline-size < 40rem)': { gridTemplateColumns: '16px minmax(0, 1fr) auto' },
    phone: { minHeight: '44px' },
  }),
  chevron: css.class({ color: 'fg-muted', 'details[open] > summary > &': { transform: 'rotate(90deg)' } }),
  name: css.class({ gridColumn: '2', fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' }),
  size: css.class({ textAlign: 'end', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  /** Three more columns when wide, one muted line under the name when narrow. */
  rest: css.class({
    display: 'contents',
    color: 'fg-muted',
    textAlign: 'end',
    '@container (inline-size < 40rem)': { display: 'flex', flexWrap: 'wrap', gridColumn: '2 / -1', columnGap: 1.5 },
  }),
  /** The words a column heading says for the eye when wide. */
  unit: css.class({
    '@container (inline-size >= 40rem)': {
      position: 'absolute',
      width: '1px',
      height: '1px',
      overflow: 'hidden',
      clipPath: 'inset(50%)',
      whiteSpace: 'nowrap',
    },
  }),
  /** Narrow, the words alone say it ("no indexes"). */
  dash: css.class({ '@container (inline-size < 40rem)': { display: 'none' } }),
  indexes: css.class({
    margin: 0,
    paddingInlineStart: '28px',
    paddingInlineEnd: 0,
    paddingTop: 0.5,
    paddingBottom: 1,
    listStyle: 'none',
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  index: css.class({ display: 'flex', justifyContent: 'space-between', gap: 1.5, paddingBlock: 0.25, fontVariantNumeric: 'tabular-nums' }),
  indexName: css.class({ minWidth: 0, fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' }),
  indexSize: css.class({ flex: 'none' }),
  action: css.class({ alignSelf: 'flex-start' }),
}

const grouped = new Intl.NumberFormat('en-US')

/** `3.1 MiB (12%)`: the free part and its share of the file. */
const freeText = (free: number, file: number): string => `${TextKit.bytes(free)}${file === 0 ? '' : ` (${Math.round((free / file) * 100)}%)`}`

const growthOf = (perDay: number | null) => {
  if (perDay === null) return { value: '', unit: 'growth unknown' }
  if (perDay === 0) return { value: '', unit: 'no growth' }
  return { value: `${perDay > 0 ? '+' : '−'}${TextKit.bytes(Math.abs(perDay))}`, unit: ' a day' }
}

const fact = <M>(h: Html.H<M>, input: { readonly term: string; readonly value: string; readonly tip?: string }) =>
  h.div
    .key(input.term)
    .class(styles.fact)
    .children(h.dt.class(styles.term).children(input.term), h.dd.class(styles.value).attr('data-tip', input.tip).children(input.value))

/** One number of a row: the unit beside it when narrow, and always for a screen reader. A dash stands in for no number when wide. */
const cell = <M>(h: Html.H<M>, input: { readonly key: string; readonly value: string; readonly unit: string }) =>
  h.span
    .key(input.key)
    .children(
      input.value === '' ? h.span.attr('aria-hidden', 'true').class(styles.dash).children('–') : input.value,
      h.span.class(styles.unit).children(input.unit),
    )

const tableRow = <M>(h: Html.H<M>, table: Table) => {
  const growth = growthOf(table.bytesPerDay)
  const cells = [
    h.span.class(styles.name).children(table.name),
    h.span.class(styles.size).children(TextKit.bytes(table.bytes + table.indexBytes)),
    h.span.class(styles.rest).children(
      cell(h, {
        key: 'indexes',
        value: table.indexes.length === 0 ? '' : TextKit.bytes(table.indexBytes),
        unit: table.indexes.length === 0 ? 'no indexes' : ' in indexes',
      }),
      cell(h, { key: 'growth', ...growth }),
      cell(h, { key: 'rows', value: grouped.format(table.rows), unit: table.rows === 1 ? ' row' : ' rows' }),
    ),
  ]
  const item = h.li.key(table.name).attr('data-table', table.name).class(styles.item)
  if (table.indexes.length === 0) return item.children(h.div.class(styles.row).children(cells))
  return item.children(
    h.details.children(
      h.summary.class(styles.row).children(h.span.attr('aria-hidden', 'true').class(classes(iconMasks.chevron, styles.chevron)), cells),
      h.ul
        .attr('aria-label', `Indexes of ${table.name}`)
        .class(styles.indexes)
        .children(
          table.indexes.map(index =>
            h.li
              .key(index.name)
              .class(styles.index)
              .children(h.span.class(styles.indexName).children(index.name), h.span.class(styles.indexSize).children(TextKit.bytes(index.bytes))),
          ),
        ),
    ),
  )
}

/** Nothing measured yet: the server's own words, and the command they name to copy. */
const unmeasured = <M>(h: Html.H<M>, next: string) => {
  const command = /`([^`]+)`/u.exec(next)?.[1]
  return [
    h.p.class(settingsNote).children(PanelParts.inlineCode(h, next)),
    command !== undefined && h.div.children(CommandLines.copyButton(h, command, buttonClasses.secondarySm)),
  ]
}

const measuredView = <M>(h: Html.H<M>, input: { readonly sizes: DatabaseSizes; readonly now: number; readonly all: boolean; readonly toggleAll: M }) => {
  const { sizes, now } = input
  const file = sizes.fileBytes ?? 0
  const tables = input.all ? sizes.tables : sizes.tables.slice(0, shownFirst)
  return [
    h.dl
      .class(styles.facts)
      .children(
        fact(h, { term: 'File on disk', value: TextKit.bytes(file) }),
        fact(h, { term: 'Free in the file', value: freeText(sizes.freeBytes ?? 0, file) }),
        fact(h, { term: 'Measured', value: TextKit.age({ now, at: sizes.measuredAt, style: 'detail' }), tip: TextKit.timestamp({ at: sizes.measuredAt }) }),
        sizes.since !== null && fact(h, { term: 'Growth since', value: TextKit.date({ now, at: sizes.since }), tip: TextKit.timestamp({ at: sizes.since }) }),
      ),
    h.p
      .class(settingsNote)
      .children('Each automatic backup measures its own copy. New rows fill the free part first; the file gets smaller only when the database is compacted.'),
    sizes.next !== undefined && h.p.class(settingsNote).children(PanelParts.inlineCode(h, sizes.next)),
    h.div.children(
      h.div
        .attr('aria-hidden', 'true')
        .class(styles.head)
        .children(
          h.span.class(styles.headName).children('Table'),
          h.span.children('Size'),
          h.span.children('Indexes'),
          h.span.children('Growth a day'),
          h.span.children('Rows'),
        ),
      h.ul
        .attr('aria-label', 'Tables, largest first')
        .class(styles.list)
        .children(tables.map(table => tableRow(h, table))),
    ),
    sizes.tables.length > shownFirst &&
      h.button
        .attr('type', 'button')
        .attr('data-action', 'all-tables')
        .class(classes(buttonClasses.secondarySm, styles.action))
        .on('click', input.toggleAll)
        .children(input.all ? `Show the ${shownFirst} largest` : `Show all ${sizes.tables.length} tables`),
  ]
}

/** The whole part in its four states: reading, failed with Retry, nothing measured yet, measured. */
export const databaseSizesView = <M>(
  h: Html.H<M>,
  input: {
    /** `null` until the first answer. */
    readonly sizes: DatabaseSizes | null
    /** The clock the answer came at. */
    readonly now: number
    readonly error: string
    readonly all: boolean
    readonly retry: M
    readonly toggleAll: M
  },
) => {
  const body = () => {
    if (input.error !== '')
      return PanelParts.failedRead(h, { title: 'Couldn’t read the last measurement. The database is not affected.', reason: input.error, retry: input.retry })
    if (input.sizes === null) return PanelParts.loading(h, { label: 'Reading the last measurement' })
    if (input.sizes.measuredAt === null) return unmeasured(h, input.sizes.next ?? 'Not measured yet: the next automatic backup does it.')
    return measuredView(h, { sizes: input.sizes, now: input.now, all: input.all, toggleAll: input.toggleAll })
  }
  return h.section
    .attr('data-database-sizes', '')
    .attr('aria-labelledby', 'backup-database-sizes')
    .class(styles.section)
    .children(h.h3.attr('id', 'backup-database-sizes').class(styles.heading).children('Database size'), body())
}
