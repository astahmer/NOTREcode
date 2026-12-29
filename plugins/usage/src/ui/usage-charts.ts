import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { UsageFormat } from './usage-format.ts'

/**
 * The Usage page's charts, ported from dshfiles' `charts.tsx` and `usage-spend-map.tsx` (MIT, `@dshfiles/usage`), which
 * draw TanStack Charts in React: here they are plain elements any Effect UI view draws, so the page loads no chart
 * library and the charts ship in the Usage island's own lazy chunk.
 *
 * Bars and the calendar are HTML boxes sized in percent, so their labels stay crisp at any width; a line is one SVG
 * polyline with a non-scaling stroke under HTML dots, so a phone's narrow chart never squashes a dot or a label.
 */

/** A series' colour: the six graph lanes, then the quiet `Other`. Each sets `color`; a mark paints `currentColor`. */
const toneClasses = [
  css.class({ color: 'graph-1' }),
  css.class({ color: 'graph-2' }),
  css.class({ color: 'graph-3' }),
  css.class({ color: 'graph-4' }),
  css.class({ color: 'graph-5' }),
  css.class({ color: 'graph-6' }),
  css.class({ color: 'fg-subtle' }),
] as const

/** The tone of the `index`-th series; `Other` (or anything past six) takes the quiet one. */
const toneOf = (index: number): string => toneClasses[Math.min(index, toneClasses.length - 1)] ?? ''

/** The tone `Other` always takes, whatever its index. */
const otherTone = toneClasses[6]

const styles = {
  figure: css.class({ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', columnGap: 1, margin: 0, minWidth: 0 }),
  axis: css.class({
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'space-between',
    height: '160px',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'right',
    transform: 'translateY(-0.5em)',
  }),
  // Round labels at their own height: the column is as wide as its widest label ("100%").
  ticks: css.class({
    position: 'relative',
    height: '160px',
    minWidth: '4.5ch',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'right',
  }),
  tick: css.class({ position: 'absolute', right: 0, transform: 'translateY(-50%)', lineHeight: 1, whiteSpace: 'nowrap' }),
  plot: css.class({
    position: 'relative',
    height: '160px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    // The four grid lines: one quarter of the plot apart, in the border colour.
    $raw: { backgroundImage: 'linear-gradient(to bottom, var(--notre-color-border) 1px, transparent 1px)', backgroundSize: '100% 25%' },
  }),
  // A plot with round ticks: no quarter lines, its grid lines are one per tick (see gridLine).
  plotRound: css.class({ position: 'relative', height: '160px', borderBottomWidth: '1px', borderBottomStyle: 'solid', borderBottomColor: 'border' }),
  // One line per round tick, at the label's height, behind the data (it comes first in the plot).
  gridLine: css.class({ position: 'absolute', left: 0, right: 0, height: '1px', transform: 'translateY(-50%)', backgroundColor: 'border' }),
  columns: css.class({ position: 'absolute', inset: 0, display: 'flex', alignItems: 'flex-end', gap: 0.25 }),
  // Hundreds of columns: a gap between each would take more room than a phone's plot has, and leave the bars none.
  denseColumns: css.class({ position: 'absolute', inset: 0, display: 'flex', alignItems: 'flex-end' }),
  column: css.class({
    display: 'flex',
    flexDirection: 'column-reverse',
    flex: '1 1 0',
    minWidth: 0,
    height: '100%',
    justifyContent: 'flex-start',
    alignItems: 'center',
    _hover: { backgroundColor: 'bg-hover' },
  }),
  stackWrap: css.class({ display: 'flex', flexDirection: 'column-reverse', width: '72%', maxWidth: '56px', minWidth: '2px', height: '100%' }),
  denseStackWrap: css.class({ display: 'flex', flexDirection: 'column-reverse', width: '100%', height: '100%' }),
  segment: css.class({
    width: '100%',
    backgroundColor: 'currentColor',
    flex: 'none',
    '&:last-child': { borderTopLeftRadius: 'xs', borderTopRightRadius: 'xs' },
  }),
  labels: css.class({ gridColumn: '2', display: 'flex', gap: 0.25, paddingTop: 0.5, color: 'fg-subtle', fontSize: 'xs', minWidth: 0 }),
  label: css.class({ flex: '1 1 0', minWidth: 0, overflow: 'hidden', textAlign: 'center', whiteSpace: 'nowrap', textOverflow: 'clip' }),
  groupLabels: css.class({ gridColumn: '2', display: 'flex', paddingTop: 0.5, color: 'fg-subtle', fontSize: 'xs', minWidth: 0 }),
  groupLabel: css.class({ flexBasis: 0, minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap' }),
  legend: css.class({
    gridColumn: '1 / -1',
    display: 'flex',
    flexWrap: 'wrap',
    columnGap: 2,
    rowGap: 0.5,
    margin: 0,
    marginTop: 1,
    padding: 0,
    listStyle: 'none',
    fontSize: 'xs',
    color: 'fg-muted',
  }),
  legendItem: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, minWidth: 0 }),
  legendDot: css.class({ width: '8px', height: '8px', borderRadius: 'full', backgroundColor: 'currentColor', flex: 'none' }),
  legendName: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '24ch' }),
  svg: css.class({ position: 'absolute', inset: 0, width: '100%', height: '100%', overflow: 'visible' }),
  dot: css.class({
    position: 'absolute',
    width: '6px',
    height: '6px',
    transform: 'translate(-50%, 50%)',
    borderRadius: 'full',
    backgroundColor: 'currentColor',
  }),
  empty: css.class({ display: 'grid', placeItems: 'center', height: '160px', color: 'fg-subtle', fontSize: 'sm' }),
}

/** One stacked series: a label, a tone and one value per column. */
interface Stack {
  readonly key: string
  readonly label: string
  readonly tone: string
  readonly values: ReadonlyArray<number>
}

/** One line: a value per column, `null` where nothing was measured (the line breaks there). */
export interface Line {
  readonly key: string
  readonly label: string
  readonly tone: string
  readonly values: ReadonlyArray<number | null>
}

/** Up to this many columns, each has its own label under it. */
const maxLabels = 8

/** Past `maxLabels`, this many labels at most share the axis, so a date stays whole on a 390 px screen. */
const maxGroups = 5

/** Past this many columns the bars touch, without a gap. */
const maxSpaced = 60

const legend = <M>(h: Html.H<M>, items: ReadonlyArray<{ readonly key: string; readonly label: string; readonly tone: string }>) =>
  h.ul
    .attr('data-part', 'chart-legend')
    .class(styles.legend)
    .children(
      items.map(item =>
        h.li
          .key(item.key)
          .class(styles.legendItem, item.tone)
          .children(
            h.span.attr('aria-hidden', 'true').class(styles.legendDot),
            h.span.class(styles.legendName).attr('data-tip', item.label).children(item.label),
          ),
      ),
    )

const axis = <M>(h: Html.H<M>, top: number, format: (value: number) => string, bottom = 0) =>
  h.div
    .attr('aria-hidden', 'true')
    .class(styles.axis)
    .children([4, 3, 2, 1, 0].map(step => h.span.key(String(step)).children(format(bottom + ((top - bottom) * step) / 4))))

/** Round labels, each set at its own height on the plot's scale (they are not evenly spaced when the steps are round). */
const ticksAxis = <M>(h: Html.H<M>, ticks: ReadonlyArray<number>, tickTop: (value: number) => number, format: (value: number) => string) =>
  h.div
    .attr('aria-hidden', 'true')
    .attr('data-part', 'chart-ticks')
    .class(styles.ticks)
    .children(
      ticks.map(value =>
        h.span
          .key(String(value))
          .class(styles.tick)
          .style({ top: `${tickTop(value)}%` })
          .children(format(value)),
      ),
    )

/** The names under a chart: one per column, or one per group of neighbours, starting where the group's first column does. */
const xLabels = <M>(h: Html.H<M>, columns: ReadonlyArray<string>) => {
  const row = h.div.attr('aria-hidden', 'true').attr('data-part', 'chart-labels')
  if (columns.length <= maxLabels)
    return row.class(styles.labels).children(columns.map((label, index) => h.span.key(String(index)).class(styles.label).children(label)))
  const groups = Math.min(maxGroups, Math.floor(columns.length / 2))
  const startOf = (group: number) => Math.floor((group * columns.length) / groups)

  return row.class(styles.groupLabels).children(
    Array.from({ length: groups }, (_, group) =>
      h.span
        .key(String(group))
        .class(styles.groupLabel)
        .style({ flexGrow: String(startOf(group + 1) - startOf(group)) })
        .children(columns[startOf(group)] ?? ''),
    ),
  )
}

/**
 * Stacked bars, one column per bucket, the first stack at the bottom (dshfiles' "Usage over time", "Tokens", "Requests
 * and failures"). Each column's `title` lists its stacks, so a hover reads the numbers a bar only suggests.
 */
const barChart = <M>(
  h: Html.H<M>,
  options: {
    readonly id: string
    readonly label: string
    readonly columns: ReadonlyArray<string>
    readonly stacks: ReadonlyArray<Stack>
    readonly format: (value: number) => string
  },
) => {
  const totals = options.columns.map((_, index) => options.stacks.reduce((total, stack) => total + (stack.values[index] ?? 0), 0))
  const top = UsageFormat.niceMax(Math.max(0, ...totals))
  const dense = options.columns.length > maxSpaced
  return h.figure
    .attr('id', options.id)
    .attr('role', 'img')
    .attr('aria-label', options.label)
    .class(styles.figure)
    .children(
      axis(h, top, options.format),
      h.div.class(styles.plot).children(
        h.div.class(dense ? styles.denseColumns : styles.columns).children(
          options.columns.map((column, index) =>
            h.div
              .key(String(index))
              .attr('data-part', 'chart-column')
              .attr(
                'data-tip',
                [
                  `${column}: ${options.format(totals[index] ?? 0)}`,
                  ...options.stacks.flatMap(stack => ((stack.values[index] ?? 0) > 0 ? [`${stack.label} ${options.format(stack.values[index] ?? 0)}`] : [])),
                ].join('\n'),
              )
              .class(styles.column)
              .children(
                h.div.class(dense ? styles.denseStackWrap : styles.stackWrap).children(
                  options.stacks.map(stack => {
                    const value = stack.values[index] ?? 0
                    return value <= 0
                      ? null
                      : h.div
                          .key(stack.key)
                          .class(styles.segment, stack.tone)
                          .style({ height: `${(value / top) * 100}%` })
                  }),
                ),
              ),
          ),
        ),
      ),
      xLabels(h, options.columns),
      options.stacks.length > 1 && legend(h, options.stacks),
    )
}

/** Lines over the same columns (dshfiles' "Cache hit ratio" and "Latency percentiles"); `max` fixes the top line. */
const lineChart = <M>(
  h: Html.H<M>,
  options: {
    readonly id: string
    readonly label: string
    readonly columns: ReadonlyArray<string>
    readonly lines: ReadonlyArray<Line>
    readonly format: (value: number) => string
    readonly max?: number
    /** The bottom line; default 0. A chart of values all near one level starts above zero, so their differences show. */
    readonly min?: number
    /** Round values the axis labels at their own height; default: five evenly spaced labels from the bottom to the top. */
    readonly ticks?: ReadonlyArray<number>
  },
) => {
  const measured = options.lines.flatMap(line => line.values.flatMap(value => (value === null ? [] : [value])))
  if (measured.length === 0) return h.div.attr('id', options.id).class(styles.empty).children('Nothing measured in this window.')
  const top = options.max ?? UsageFormat.niceMax(Math.max(...measured))
  const bottom = options.min ?? 0
  const width = options.columns.length
  /** A column's centre in the plot's 0–100 box. */
  const xOf = (index: number) => ((index + 0.5) / width) * 100
  const yOf = (value: number) => 100 - ((value - bottom) / (top - bottom)) * 100
  /** A value's `top` on the plot, in percent: the labels and the grid lines of round ticks share it. */
  const tickTop = (value: number) => ((top - value) / (top - bottom)) * 100
  // With round ticks the grid lines sit at the labels' heights; without them the plot keeps its quarter lines.
  const gridLines =
    options.ticks?.map(value =>
      h.div
        .key(String(value))
        .class(styles.gridLine)
        .attr('data-part', 'chart-grid')
        .style({ top: `${tickTop(value)}%` }),
    ) ?? []
  return h.figure
    .attr('id', options.id)
    .attr('role', 'img')
    .attr('aria-label', options.label)
    .class(styles.figure)
    .children(
      options.ticks === undefined ? axis(h, top, options.format, bottom) : ticksAxis(h, options.ticks, tickTop, options.format),
      h.div.class(options.ticks === undefined ? styles.plot : styles.plotRound).children(
        gridLines,
        h
          .el('svg')
          .attr('viewBox', '0 0 100 100')
          .attr('preserveAspectRatio', 'none')
          .attr('aria-hidden', 'true')
          .attr('class', styles.svg)
          .children(
            options.lines.map(line => {
              // A gap in the measurements breaks the line: each unbroken run is its own polyline.
              const runs: Array<Array<string>> = [[]]
              line.values.forEach((value, index) => {
                if (value === null) runs.push([])
                else runs.at(-1)?.push(`${xOf(index)},${yOf(value)}`)
              })
              return h
                .el('g')
                .key(line.key)
                .attr('class', line.tone)
                .children(
                  runs
                    .filter(run => run.length > 1)
                    .map((run, index) =>
                      h
                        .el('polyline')
                        .key(String(index))
                        .attrs({
                          points: run.join(' '),
                          fill: 'none',
                          stroke: 'currentColor',
                          'stroke-width': '1.5',
                          'stroke-linejoin': 'round',
                          'stroke-linecap': 'round',
                          'vector-effect': 'non-scaling-stroke',
                        }),
                    ),
                )
            }),
          ),
        options.lines.flatMap(line =>
          line.values.map((value, index) =>
            value === null
              ? null
              : h.span
                  .key(`${line.key}-${index}`)
                  .attr('data-tip', `${options.columns[index] ?? ''} · ${line.label}: ${options.format(value)}`)
                  .class(styles.dot, line.tone)
                  .style({ left: `${xOf(index)}%`, bottom: `${100 - yOf(value)}%` }),
          ),
        ),
      ),
      xLabels(h, options.columns),
      legend(h, options.lines),
    )
}

const mapStyles = {
  // A narrow pane (the Usage page is a container) keeps only the rows: there is no room for the fan beside them.
  map: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(96px, 160px) 64px minmax(0, 1fr)',
    alignItems: 'stretch',
    '@container usage (inline-size < 36rem)': { gridTemplateColumns: 'minmax(0, 1fr)' },
  }),
  source: css.class({
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    gap: 0.25,
    minWidth: 0,
    '@container usage (inline-size < 36rem)': { display: 'none' },
  }),
  sourceValue: css.class({ fontSize: 'xl', fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums' }),
  sourceName: css.class({ fontSize: 'sm', fontWeight: 'medium' }),
  sourceNote: css.class({ fontSize: 'xs', color: 'fg-subtle' }),
  curves: css.class({ width: '100%', overflow: 'visible', alignSelf: 'start', '@container usage (inline-size < 36rem)': { display: 'none' } }),
  curve: css.class({ opacity: 0.7 }),
  rows: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, margin: 0, padding: 0, listStyle: 'none', minWidth: 0 }),
  row: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, max-content) minmax(24px, 1fr) auto',
    alignItems: 'center',
    columnGap: 1,
    boxSizing: 'border-box',
    height: '36px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    fontSize: 'sm',
    phone: { height: '44px' },
  }),
  name: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 'medium' }),
  track: css.class({ height: '8px', borderRadius: 'sm', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  fill: css.class({ height: '100%', borderRadius: 'sm', backgroundColor: 'currentColor' }),
  figures: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  figuresStrong: css.class({ color: 'fg', fontWeight: 'medium' }),
}

/** One row of the map: its mark (a brand or nothing), its name, its value and the text after the bar. */
interface MapRow<M> {
  readonly key: string
  readonly mark: View.Content<M> | null
  readonly name: string
  readonly value: number
  readonly amount: string
  readonly share: string
}

/** Row height plus the gap between rows, in pixels: the curves end on each row's middle. */
const rowPitch = 42

/**
 * dshfiles' "Where it went" (`usage-spend-map.tsx`): the window's total on the left, a curve to each row, and the rows
 * as bars against the largest one. A phone keeps only the rows: there is no room for the fan beside them.
 */
const whereItWent = <M>(
  h: Html.H<M>,
  options: {
    readonly id: string
    readonly total: string
    readonly name: string
    readonly note: string
    readonly rows: ReadonlyArray<MapRow<M>>
    readonly more: { readonly count: number; readonly amount: string; readonly share: string } | null
  },
) => {
  const rows = options.rows.length + (options.more === null ? 0 : 1)
  const height = rows * rowPitch - 6
  const middle = height / 2
  const largest = Math.max(0, ...options.rows.map(row => row.value))
  return h.div
    .attr('id', options.id)
    .class(mapStyles.map)
    .children(
      h.div
        .class(mapStyles.source)
        .children(
          h.span.class(mapStyles.sourceValue).children(options.total),
          h.span.class(mapStyles.sourceName).children(options.name),
          h.span.class(mapStyles.sourceNote).children(options.note),
        ),
      h
        .el('svg')
        .attr('viewBox', `0 0 64 ${Math.max(height, 1)}`)
        .attr('preserveAspectRatio', 'none')
        .attr('aria-hidden', 'true')
        .attr('class', mapStyles.curves)
        .attr('height', String(height))
        .children(
          Array.from({ length: rows }, (_, index) => {
            const y = index * rowPitch + 18
            return h
              .el('path')
              .key(String(index))
              .attrs({
                d: `M0 ${middle} C 32 ${middle}, 32 ${y}, 64 ${y}`,
                fill: 'none',
                stroke: 'currentColor',
                'stroke-width': '1.25',
                'vector-effect': 'non-scaling-stroke',
              })
              .attr('class', `${mapStyles.curve} ${index < options.rows.length ? toneOf(index) : (otherTone ?? '')}`)
          }),
        ),
      h.ul
        .attr('aria-label', options.name)
        .class(mapStyles.rows)
        .children(
          options.rows.map((row, index) =>
            h.li
              .key(row.key)
              .attr('data-part', 'usage-share')
              .attr('data-key', row.key)
              .class(mapStyles.row)
              .children(
                row.mark ?? h.span,
                h.span.class(mapStyles.name).attr('data-tip', row.name).children(row.name),
                h.span
                  .class(mapStyles.track)
                  .children(
                    h.span
                      .class(mapStyles.fill, toneOf(index))
                      .style({ display: 'block', width: `${largest === 0 ? 0 : Math.max(1, (row.value / largest) * 100)}%` }),
                  ),
                h.span.class(mapStyles.figures).children(h.span.class(mapStyles.figuresStrong).children(row.amount), ` · ${row.share}`),
              ),
          ),
          options.more !== null &&
            h.li
              .key('(more)')
              .attr('data-part', 'usage-share-more')
              .class(mapStyles.row)
              .children(
                h.span,
                h.span.class(mapStyles.name).children(`${options.more.count} more`),
                h.span.class(mapStyles.track),
                h.span.class(mapStyles.figures).children(h.span.class(mapStyles.figuresStrong).children(options.more.amount), ` · ${options.more.share}`),
              ),
        ),
    )
}

const calendarStyles = {
  grid: css.class({ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 52px))', gap: 0.5, margin: 0, padding: 0, listStyle: 'none' }),
  head: css.class({ textAlign: 'center', color: 'fg-subtle', fontSize: 'xs', paddingBottom: 0.5 }),
  cell: css.class({
    position: 'relative',
    display: 'grid',
    placeItems: 'center',
    aspectRatio: '1',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    overflow: 'hidden',
  }),
  heat: css.class({ position: 'absolute', inset: 0, backgroundColor: 'accent' }),
  day: css.class({ position: 'relative' }),
  strong: css.class({ color: 'accent-fg' }),
}

/** One day of the calendar: its start, the day of month, its share of the busiest day (0–1) and its hover text. */
interface CalendarDay {
  readonly start: number
  readonly day: string
  readonly weekday: number
  readonly heat: number
  readonly title: string
}

/**
 * dshfiles' daily calendar: one cell per day under a weekday header, the busiest filled in the accent and the rest in
 * proportion. Cells before the first day of the window are blank, so each column is one weekday.
 */
const calendar = <M>(h: Html.H<M>, options: { readonly id: string; readonly weekdays: ReadonlyArray<string>; readonly days: ReadonlyArray<CalendarDay> }) => {
  const lead = options.days[0]?.weekday ?? 0
  return h.ol
    .attr('id', options.id)
    .attr('aria-label', 'Daily calendar')
    .class(calendarStyles.grid)
    .children(
      options.weekdays.map((name, index) => h.li.key(`head-${index}`).attr('aria-hidden', 'true').class(calendarStyles.head).children(name)),
      Array.from({ length: lead }, (_, index) => h.li.key(`lead-${index}`).attr('aria-hidden', 'true')),
      options.days.map(day =>
        h.li
          .key(String(day.start))
          .attr('data-part', 'usage-day')
          .attr('data-tip', day.title)
          .attr('aria-label', day.title)
          .class(calendarStyles.cell)
          .children(
            !(day.heat <= 0) &&
              h.span
                .attr('aria-hidden', 'true')
                .class(calendarStyles.heat)
                .style({ opacity: String(0.15 + day.heat * 0.85) }),
            h.span.class(calendarStyles.day, day.heat > 0.55 ? calendarStyles.strong : '').children(day.day),
          ),
      ),
    )
}

/** The Usage page’s charts and their series tones. */
export class UsageCharts {
  static readonly toneOf = toneOf
  static readonly otherTone = otherTone
  static readonly barChart = barChart
  static readonly lineChart = lineChart
  static readonly whereItWent = whereItWent
  static readonly calendar = calendar
  static readonly toneClasses = toneClasses
}
