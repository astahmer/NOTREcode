// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { css } from '@notrecode/design/css'
import type { Value } from '../src/lang/types.ts'
import { csvOf } from '../src/ui/components/table.ts'
import { previewOf } from '../src/ui/preview.ts'

/**
 * The data components drawn through the preview, with real values: what a person reads is text (never only a shape),
 * every chart draws one mark per value it was given, the DataTable's search, sort and pages are presentation state that
 * still turns on a locked card, Copy CSV hands over exactly the rows shown, and data a renderer cannot read drops that
 * component alone.
 */

const C = (name: string, ...args: ReadonlyArray<Value>): Value => ({ _tag: 'Component', name, args })

const mount = (root: Value, options: { readonly locked?: boolean } = {}) => HtmlScene.make(previewOf(root, options), {})

const mark = (kind: string) => Locator.attr('data-notreui-mark', kind)
const preview = Locator.attr('data-notreui-preview')
const rows = Locator.attr('data-notreui-row')

type Steps = Effect.Success<ReturnType<typeof mount>>
const textOf = (s: Steps, locator: Locator.Locator): string => Locator.textOf(s.get(locator))
const rowTexts = (s: Steps): ReadonlyArray<string> => s.all(rows).map(row => Locator.textOf(row))

describe('notreui data components', () => {
  it.effect('Metric: the value, the delta with its direction in words, and the caption are text', () =>
    Effect.gen(function* () {
      const s = yield* mount([C('Metric', 'Revenue', 12480, '+12%', 'vs last month'), C('Metric', 'Churn', '3.1%', -0.4)])
      const [revenue, churn] = s.all(Locator.attr('data-notreui-metric')).map(node => Locator.textOf(node))
      assert.include(revenue, 'Revenue')
      assert.include(revenue, '12,480')
      assert.include(revenue, 'up')
      assert.include(revenue, '+12%')
      assert.include(revenue, 'vs last month')
      assert.include(churn, '3.1%')
      assert.include(churn, 'down')
      assert.include(churn, '−0.4%')
      s.expect(Locator.attr('data-notreui-delta', 'up')).toHaveCount(1).expect(Locator.attr('data-notreui-delta', 'down')).toHaveCount(1)
    }),
  )

  it.effect('Metrics: one cell per metric, a trend as a sparkline with its values as text', () =>
    Effect.gen(function* () {
      const s = yield* mount(C('Metrics', [C('Stat', 'Users', 1200, '+4%', [3, 5, 4, 8]), C('Metric', 'Orders', 87), C('Metric', 'Refunds', 2)]))
      s.expect(Locator.attr('data-notreui-metrics'))
        .toHaveAttribute('data-cols', '3')
        .expect(Locator.attr('data-notreui-metric'))
        .toHaveCount(3)
        .expect(Locator.attr('data-notreui-chart', 'sparkline'))
        .toHaveCount(1)
      assert.include(textOf(s, Locator.attr('data-notreui-metrics')), '1,200')
      assert.include(textOf(s, Locator.attr('data-notreui-chart', 'sparkline')), '3, 5, 4, 8')
    }),
  )

  it.effect('Progress, Ring and Gauge: the level as text, the bar a real progressbar', () =>
    Effect.gen(function* () {
      const s = yield* mount([C('Progress', 'Upload', 42), C('Ring', 'Disk', 73), C('Gauge', 'CPU', 91)])
      s.expect(Locator.attr('role', 'progressbar')).toHaveAttribute('aria-valuenow', '42')
      assert.include(textOf(s, Locator.attr('data-notreui-progress')), 'Upload')
      assert.include(textOf(s, Locator.attr('data-notreui-progress')), '42%')
      s.expect(mark('arc')).toHaveCount(2)
      assert.include(textOf(s, preview), '73%')
      assert.include(textOf(s, preview), '91%')
    }),
  )

  it.effect('LineChart and AreaChart: a point per value, a line per series, a legend once there are two', () =>
    Effect.gen(function* () {
      const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']
      const s = yield* mount([
        C('LineChart', 'Visits', labels, [C('Series', 'Web', [12, 18, 9, 22, 30]), C('Series', 'App', [4, 6, 8, 7, 11])]),
        C('AreaChart', labels, [1, 2, 3, 4, 5]),
      ])
      const line = Locator.attr('data-notreui-chart', 'line')
      s.expect(Locator.inside(line, mark('point')))
        .toHaveCount(10)
        .expect(Locator.inside(line, mark('line')))
        .toHaveCount(2)
        .expect(Locator.inside(line, Locator.attr('data-notreui-legend')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-notreui-chart', 'area'), mark('point')))
        .toHaveCount(5)
        .expect(Locator.inside(line, Locator.tag('title')))
        .toHaveText('Visits')
      const values = textOf(s, Locator.inside(line, Locator.attr('data-notreui-values')))
      assert.include(values, 'Web')
      assert.include(values, '22')
      assert.include(values, 'Thu')
    }),
  )

  it.effect('BarChart, StackedBarChart: one bar per value, a stack skips a zero', () =>
    Effect.gen(function* () {
      const s = yield* mount([
        C('ColumnChart', 'Sales', { Q1: 120, Q2: 90, Q3: 150 }),
        C('StackedBarChart', ['Jan', 'Feb'], [C('Series', 'New', [5, 0]), C('Series', 'Returning', [3, 4])]),
      ])
      s.expect(Locator.inside(Locator.attr('data-notreui-chart', 'bar'), mark('bar')))
        .toHaveCount(3)
        .expect(Locator.inside(Locator.attr('data-notreui-chart', 'stacked'), mark('bar')))
        .toHaveCount(3)
      assert.include(textOf(s, Locator.attr('data-notreui-chart', 'bar')), '150')
    }),
  )

  it.effect('chart inks: automatic inks skip a graph ink the program named, only the first area series is filled', () =>
    Effect.gen(function* () {
      const labels = ['Mon', 'Tue', 'Wed']
      const s = yield* mount([
        C('LineChart', labels, [C('Series', 'Web', [1, 2, 3], 'graph-2'), C('Series', 'App', [3, 2, 1])]),
        C('AreaChart', labels, [C('Series', 'This week', [1, 2, 3]), C('Series', 'Last week', [2, 2, 2])]),
        C('AreaChart', labels, [4, 5, 6]),
      ])
      const groups = s.all(Locator.inside(Locator.attr('data-notreui-chart', 'line'), Locator.tag('g'))).map(node => node.attrs?.['class'] ?? '')
      const [web, app] = groups.filter(c => c !== '')
      assert.notStrictEqual(app, web, 'App took the ink Web named')
      const fills = s
        .all(Locator.inside(Locator.attr('data-notreui-chart', 'area'), Locator.tag('path')))
        .map(node => node.attrs?.['fill-opacity'])
        .filter(v => v !== undefined)
      assert.deepStrictEqual(fills, ['0.22', '0.22'], 'one fill per area chart, so fills never overlap')
      const dashes = s.all(Locator.inside(Locator.attr('data-notreui-chart', 'area'), mark('line'))).map(node => node.attrs?.['stroke-dasharray'])
      assert.deepStrictEqual(dashes, [undefined, '6 4', undefined], 'the unfilled series is dashed')
      const keys = s.all(Locator.attr('data-notreui-key')).map(node => node.attrs?.['data-notreui-key'])
      assert.deepStrictEqual(keys, ['line', 'line', 'area', 'dash'], 'each legend key looks like its series')
    }),
  )

  it.effect('a smooth line never draws a value the data does not have: each curve stays between its two points', () =>
    Effect.gen(function* () {
      const s = yield* mount(C('LineChart', ['a', 'b', 'c', 'd', 'e'], [0, 10, 10, 0, 5]))
      const d = s.get(mark('line')).attrs?.['d'] ?? ''
      const segments = [...d.matchAll(/C[\d.-]+ ([\d.-]+) [\d.-]+ ([\d.-]+) [\d.-]+ ([\d.-]+)/gu)]
      assert.strictEqual(segments.length, 4)
      let from = Number(/^M[\d.-]+ ([\d.-]+)/u.exec(d)?.[1])
      for (const [, c1, c2, to] of segments) {
        const lo = Math.min(from, Number(to)) - 0.01
        const hi = Math.max(from, Number(to)) + 0.01
        for (const c of [Number(c1), Number(c2)]) assert.isTrue(c >= lo && c <= hi, `control ${c} outside ${lo}..${hi} in ${d}`)
        from = Number(to)
      }
    }),
  )

  it.effect('past six entries, bar and donut charts fold the rest into one neutral entry', () =>
    Effect.gen(function* () {
      const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
      const s = yield* mount([
        C(
          'DonutChart',
          'Share',
          names.map((n, i) => [n, i + 1]),
        ),
        C(
          'BarChart',
          ['Q1'],
          names.map((n, i) => C('Series', n, [i + 1])),
        ),
        C(
          'StackedBarChart',
          ['Q1'],
          names.slice(0, 7).map((n, i) => C('Series', n, [i + 1])),
        ),
      ])
      s.expect(Locator.inside(Locator.attr('data-notreui-chart', 'donut'), mark('segment')))
        .toHaveCount(7)
        .expect(Locator.inside(Locator.attr('data-notreui-chart', 'bar'), mark('bar')))
        .toHaveCount(7)
        .expect(Locator.inside(Locator.attr('data-notreui-chart', 'stacked'), mark('bar')))
        .toHaveCount(7)
      const donut = textOf(s, Locator.attr('data-notreui-chart', 'donut'))
      assert.include(donut, 'Other (2)G, H', 'the folded entries are named on screen, under the row')
      assert.include(textOf(s, Locator.inside(Locator.attr('data-notreui-chart', 'donut'), Locator.attr('data-notreui-values'))), 'Other (2): G, H')
      const titled = s.all(Locator.inside(Locator.attr('data-notreui-chart', 'donut'), Locator.tag('li'))).map(row => row.attrs?.['data-tip'])
      assert.deepStrictEqual(
        titled.filter(t => t !== undefined),
        ['Other (2): G, H'],
        'only the Other row has a tooltip',
      )
      assert.include(donut, '15', 'G and H sum to 15')
      assert.include(textOf(s, Locator.attr('data-notreui-chart', 'bar')), 'Other (2)')
      const stacked = textOf(s, Locator.attr('data-notreui-chart', 'stacked'))
      assert.include(stacked, 'G', 'a seventh series alone keeps its name')
      assert.notInclude(stacked, 'Other')
    }),
  )

  it.effect('DonutChart: the shares it prints add up to 100%', () =>
    Effect.gen(function* () {
      const s = yield* mount(
        C('DonutChart', [
          ['A', 1],
          ['B', 1],
          ['C', 1],
        ]),
      )
      const shares = s
        .all(Locator.inside(Locator.attr('data-notreui-chart', 'donut'), Locator.tag('li')))
        .map(row => Number(/(\d{1,2})%$/u.exec(Locator.textOf(row))?.[1]))
      assert.strictEqual(
        shares.reduce((a, b) => a + b, 0),
        100,
        `shares ${shares.join(', ')}`,
      )
    }),
  )

  it.effect('DonutChart, FunnelChart, ScatterChart, Heatmap: their marks and their numbers as text', () =>
    Effect.gen(function* () {
      const s = yield* mount([
        C('PieChart', 'Plan', [
          ['Free', 60],
          ['Pro', 30],
          ['Team', 10],
          ['Gone', 0],
        ]),
        C('FunnelChart', 'Signup', [
          ['Visit', 1000],
          ['Sign up', 400],
          ['Paid', 80],
        ]),
        C('ScatterChart', [
          [1, 2],
          [3, 4],
          [5, 1],
          [2, 2],
        ]),
        C(
          'Heatmap',
          ['A', 'B'],
          ['x', 'y', 'z'],
          [
            [1, 2, 3],
            [4, null, 6],
          ],
        ),
      ])
      s.expect(mark('segment'))
        .toHaveCount(3)
        .expect(mark('stage'))
        .toHaveCount(3)
        .expect(Locator.inside(Locator.attr('data-notreui-chart', 'scatter'), mark('point')))
        .toHaveCount(4)
        .expect(mark('cell'))
        .toHaveCount(5)
      assert.include(textOf(s, Locator.attr('data-notreui-chart', 'donut')), 'Free')
      assert.include(textOf(s, Locator.attr('data-notreui-chart', 'donut')), '60')
      assert.include(textOf(s, Locator.attr('data-notreui-chart', 'funnel')), '1,000')
      assert.include(textOf(s, Locator.attr('data-notreui-chart', 'heatmap')), '6')
    }),
  )

  it.effect('BarList, ShareBar, Sparkline: labels and values as text, one mark each', () =>
    Effect.gen(function* () {
      const s = yield* mount([
        C('BarList', 'Top pages', [
          ['/home', 420],
          ['/docs', 210],
          ['/blog', '1.2k'],
        ]),
        C('ShareBar', [
          ['Chrome', 3],
          ['Safari', 1],
        ]),
        C('Sparkline', [1, 4, 2, 6]),
      ])
      s.expect(Locator.inside(Locator.attr('data-notreui-chart', 'barlist'), mark('bar')))
        .toHaveCount(3)
        .expect(Locator.inside(Locator.attr('data-notreui-chart', 'sharebar'), mark('segment')))
        .toHaveCount(2)
      const list = textOf(s, Locator.attr('data-notreui-chart', 'barlist'))
      assert.include(list, '/docs')
      assert.include(list, '210')
      assert.include(list, '1.2k')
      const share = textOf(s, Locator.attr('data-notreui-chart', 'sharebar'))
      assert.include(share, 'Chrome')
      assert.include(share, '75%')
      assert.include(textOf(s, Locator.attr('data-notreui-chart', 'sparkline')), '1, 4, 2, 6')
    }),
  )

  it.effect('Table: every cell as text inside its own scrolling region, a total row on request', () =>
    Effect.gen(function* () {
      const s = yield* mount(
        C(
          'Table',
          ['Region', 'Q1', 'Q2'],
          [
            ['North', 10, 20],
            ['South', 5, 7],
          ],
          { total: true },
        ),
      )
      s.expect(Locator.attr('role', 'region')).toHaveAttribute('tabindex', '0')
      const table = textOf(s, Locator.attr('data-notreui-table'))
      for (const cell of ['Region', 'North', 'South', '10', '20', '7', 'Total', '15', '27']) assert.include(table, cell)
    }),
  )

  it.effect('Table and DataTable: a header takes the alignment of its column, and only that one', () =>
    Effect.gen(function* () {
      const start = css.class({ textAlign: 'start' })
      const end = css.class({ textAlign: 'end' })
      for (const name of ['Table', 'DataTable']) {
        const s = yield* mount(C(name, ['Region', 'Q1'], [['North', 10]]))
        const alignments = s.all(Locator.attr('scope', 'col')).map(node => {
          const classes = (node.attrs?.['class'] ?? '').split(' ')
          return [start, end].filter(alignment => classes.includes(alignment))
        })
        assert.deepStrictEqual(alignments, [[start], [end]], name)
      }
    }),
  )

  const people: Value = [
    ['Ada', 36, 'London'],
    ['Linus', 54, 'Portland'],
    ['Grace', 85, 'Arlington'],
    ['Ken', 81, 'Berkeley'],
  ]
  const dataTable = C('DataTable', ['Name', 'Age', 'City'], people, { pageSize: 2 })

  it.effect('DataTable: search filters rows, sort toggles the order, the pager turns', () =>
    Effect.gen(function* () {
      const s = yield* mount(dataTable)
      s.expect(rows).toHaveCount(2).expect(Locator.attr('data-notreui-pages')).toHaveText('1 / 2')
      assert.deepStrictEqual(
        rowTexts(s).map(r => r.slice(0, 3)),
        ['Ada', 'Lin'],
      )

      s.click(Locator.attr('data-notreui-page', 'next'))
      assert.isTrue(rowTexts(s)[0]?.startsWith('Grace'))
      s.expect(Locator.attr('data-notreui-pages')).toHaveText('2 / 2').expect(Locator.attr('data-notreui-page', 'next')).toBeDisabled()

      s.click(Locator.attr('data-notreui-sort', '1'))
      s.expect(Locator.attr('data-notreui-pages')).toHaveText('1 / 2')
      assert.isTrue(rowTexts(s)[0]?.startsWith('Ada'))
      s.click(Locator.attr('data-notreui-sort', '1'))
      assert.isTrue(rowTexts(s)[0]?.startsWith('Grace'))
      s.expect(Locator.attr('aria-sort', 'descending')).toExist()

      s.type(Locator.attr('data-notreui-search'), 'ber')
      s.expect(rows).toHaveCount(1).expect(Locator.attr('data-notreui-count')).toHaveText('1 of 4 rows')
      assert.isTrue(rowTexts(s)[0]?.startsWith('Ken'))
    }),
  )

  it.effect('DataTable: Copy CSV logs exactly the filtered and sorted rows, across pages', () =>
    Effect.gen(function* () {
      const s = yield* mount(dataTable)
      s.click(Locator.attr('data-notreui-sort', '1')).click(Locator.attr('data-notreui-sort', '1')).click(Locator.attr('data-notreui-copy'))
      const csv = 'Name,Age,City\r\nGrace,85,Arlington\r\nKen,81,Berkeley\r\nLinus,54,Portland\r\nAda,36,London'
      s.expect(preview).toHaveAttribute('data-notreui-log', JSON.stringify({ copy: csv }))
    }),
  )

  it.effect('DataTable: search, sort and pages still work on a locked card', () =>
    Effect.gen(function* () {
      const s = yield* mount(dataTable, { locked: true })
      s.click(Locator.attr('data-notreui-page', 'next'))
      assert.isTrue(rowTexts(s)[0]?.startsWith('Grace'))
      s.click(Locator.attr('data-notreui-sort', '0'))
      assert.isTrue(rowTexts(s)[0]?.startsWith('Ada'))
      s.type(Locator.attr('data-notreui-search'), 'port')
      s.expect(rows).toHaveCount(1)
    }),
  )

  it.effect('csvOf quotes a comma, a quote and a line break', () =>
    Effect.sync(() => {
      assert.strictEqual(
        csvOf(
          ['a', 'b'],
          [
            ['x,y', 'say "hi"'],
            ['line\nbreak', 2],
          ],
        ),
        'a,b\r\n"x,y","say ""hi"""\r\n"line\nbreak",2',
      )
    }),
  )

  it.effect('ProductCard, Ticker, Weather: their figures as text, the buy press logged', () =>
    Effect.gen(function* () {
      const s = yield* mount([
        C('ProductCard', 'Desk lamp', 'https://example.com/lamp.png', 49, [4.5, 120], 'Add to cart'),
        C('Ticker', ['ACME', 'Acme Corp'], 1234.5, '+2.1%', [10, 11, 12]),
        C('Weather', 'Paris', 21, 'Cloudy', [['Mon', 22, 14, 'Rain'], { day: 'Tue', max: 25, min: 15, condition: 'Sunny' }]),
      ])
      const product = textOf(s, Locator.attr('data-notreui-product'))
      assert.include(product, 'Desk lamp')
      assert.include(product, '$49')
      assert.include(product, 'Rated 4.5 out of 5, 120 reviews')
      s.click(Locator.attr('data-notreui-buy'))
      s.expect(preview).toHaveAttribute('data-notreui-log', JSON.stringify({ act: null, fallback: 'Add to cart', label: 'Add to cart' }))
      const ticker = textOf(s, Locator.attr('data-notreui-ticker'))
      assert.include(ticker, 'ACME')
      assert.include(ticker, '1,234.5')
      assert.include(ticker, '+2.1%')
      assert.include(ticker, 'Acme Corp')
      s.expect(Locator.inside(Locator.attr('data-notreui-ticker'), Locator.attr('data-notreui-chart', 'sparkline'))).toExist()
      const weather = textOf(s, Locator.attr('data-notreui-weather'))
      for (const part of ['Paris', '21°', 'Cloudy', 'Mon', '22° / 14°', 'Rain', 'Tue', '25° / 15°', 'Sunny']) assert.include(weather, part)
    }),
  )

  it.effect('a locked card disables the buy button', () =>
    Effect.gen(function* () {
      const s = yield* mount(C('ProductCard', 'Desk lamp', '', 49, null, 'Buy'), { locked: true })
      s.expect(Locator.attr('data-notreui-buy')).toBeDisabled()
    }),
  )

  it.effect('malformed data drops only that component', () =>
    Effect.gen(function* () {
      const s = yield* mount([
        C('Metric', 'Kept', 1),
        C('LineChart', { series: 'nope' }),
        C('Heatmap', 'not a matrix'),
        C('DataTable', 42),
        C('DonutChart', 'no data'),
        C('Ticker'),
        C('Weather'),
        C('Metric', 'Also kept', 2),
      ])
      s.expect(Locator.attr('data-notreui-metric'))
        .toHaveCount(2)
        .expect(Locator.attr('data-notreui-chart'))
        .toHaveCount(0)
        .expect(Locator.attr('data-notreui-table'))
        .toHaveCount(0)
        .expect(Locator.attr('data-notreui-ticker'))
        .toBeAbsent()
        .expect(Locator.attr('data-notreui-weather'))
        .toBeAbsent()
    }),
  )
})
