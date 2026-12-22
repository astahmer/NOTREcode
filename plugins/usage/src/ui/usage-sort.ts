import { Schema, SchemaGetter } from 'effect'

/**
 * The order a Usage table is drawn in, as data: each table declares its columns once (`usage-columns.ts`), and this is
 * the one place the address bar's spelling of an order lives — `cost:desc`, the column then the way, so a link names
 * both halves and a panel keeps its own (`p.usage.<panel>.requestsSort`). An order naming a column this build does not
 * draw reads as the table's own order: `orderBy` keeps the rows as the read returned them.
 */

/** The way an order runs down a column, or up it. */
const SortDirection = Schema.Literals(['asc', 'desc'])
type SortDirection = typeof SortDirection.Type

/** One table's order as the model holds it: the column it sorts on, and the way. */
const SortValue = Schema.Struct({ column: Schema.String, direction: SortDirection })
type SortValue = typeof SortValue.Type

const directionOf = (text: string): SortDirection => (text.endsWith(':asc') ? 'asc' : 'desc')

/** One table's order, spelled `column:direction` in the address bar. */
export const TableSort = Schema.String.pipe(
  Schema.decodeTo(SortValue, {
    decode: SchemaGetter.transform((text: string) =>
      SortValue.make({ column: text.slice(0, Math.max(0, text.lastIndexOf(':'))), direction: directionOf(text) }),
    ),
    encode: SchemaGetter.transform((sort: SortValue) => `${sort.column}:${sort.direction}`),
  }),
)
export type TableSort = typeof TableSort.Type

/** One sortable column: the key the header and the URL carry, the words it shows, and the value it orders the rows by. */
export interface SortColumn<Row> {
  readonly key: string
  readonly label: string
  /** The way a first click sorts it: a figure biggest first, a name A to Z. */
  readonly first: SortDirection
  /** The value to order by; a row with none (`null` or and empty text) goes last whichever way the order runs. */
  readonly value: (row: Row) => string | number | null
}

const missing = (value: string | number | null) => value === null || value === ''

/**
 * One column's order, then the order the read gave the rest — a stable sort, so equal values keep the read's own
 * sequence and a table never shuffles under a click. Rows with no value for the column go last both ways: a number
 * nobody measured is not the smallest one.
 */
const compare = <Row>(column: SortColumn<Row>, left: Row, right: Row, direction: number): number => {
  const a = column.value(left)
  const b = column.value(right)
  if (missing(a)) return missing(b) ? 0 : 1
  if (missing(b)) return -1
  if (typeof a === 'number' && typeof b === 'number') return (a - b) * direction
  return String(a).localeCompare(String(b)) * direction
}

/** The rows in the order `sort` names, or as they came when it names no column the table draws. */
const orderBy = <Row>(rows: ReadonlyArray<Row>, columns: ReadonlyArray<SortColumn<Row>>, sort: TableSort): ReadonlyArray<Row> => {
  const column = columns.find(candidate => candidate.key === sort.column)
  if (column === undefined) return rows
  const direction = sort.direction === 'asc' ? 1 : -1
  return [...rows].sort((left, right) => compare(column, left, right, direction))
}

/**
 * What a click on one header asks for: the same column turns the order around, and a column nobody sorted by yet
 * starts the way it is read. `null` when the table draws no such column.
 */
const toggled = (options: {
  readonly sort: TableSort
  readonly columns: ReadonlyArray<{ readonly key: string; readonly first: SortDirection }>
  readonly column: string
}): TableSort | null => {
  const column = options.columns.find(candidate => candidate.key === options.column)
  if (column === undefined) return null
  return column.key === options.sort.column
    ? { column: column.key, direction: options.sort.direction === 'asc' ? 'desc' : 'asc' }
    : { column: column.key, direction: column.first }
}

/** The arrow a sorted column shows, and the words a header reads with it. */
const arrowOf = (sort: TableSort, column: string): '' | ' ↑' | ' ↓' => (sort.column === column ? (sort.direction === 'asc' ? ' ↑' : ' ↓') : '')

/** How a Usage table orders its rows, turns its order on a click, and marks the sorted column. */
export class UsageSort {
  static readonly orderBy = orderBy
  static readonly toggled = toggled
  static readonly arrowOf = arrowOf
}
