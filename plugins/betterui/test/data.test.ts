// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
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

const mark = (kind: string) => Locator.attr('data-betterui-mark', kind)
const preview = Locator.attr('data-betterui-preview')
const rows = Locator.attr('data-betterui-row')

type Steps = Effect.Success<ReturnType<typeof mount>>
const textOf = (s: Steps, locator: Locator.Locator): string => Locator.textOf(s.get(locator))
const rowTexts = (s: Steps): ReadonlyArray<string> => s.all(rows).map(row => Locator.textOf(row))

describe('betterui data components', () => {
  it.effect('Metric: the value, the delta with its direction in words, and the caption are text', () =>
    Effect.gen(function* () {
      const s = yield* mount([C('Metric', 'Revenue', 12480, '+12%', 'vs last month'), C('Metric', 'Churn', '3.1%', -0.4)])
      const [revenue, churn] = s.all(Locator.attr('data-betterui-metric')).map(node => Locator.textOf(node))
      assert.include(revenue, 'Revenue')
      assert.include(revenue, '12,480')
      assert.include(revenue, 'up')
      assert.include(revenue, '+12%')
      assert.include(revenue, 'vs last month')
      assert.include(churn, '3.1%')
      assert.include(churn, 'down')
      assert.include(churn, '−0.4%')
      s.expect(Locator.attr('data-betterui-delta', 'up')).toHaveCount(1).expect(Locator.attr('data-betterui-delta', 'down')).toHaveCount(1)
    }),
  )

  it.effect('Metrics: one cell per metric, a trend as a sparkline with its values as text', () =>
    Effect.gen(function* () {
      const s = yield* mount(C('Metrics', [C('Stat', 'Users', 1200, '+4%', [3, 5, 4, 8]), C('Metric', 'Orders', 87), C('Metric', 'Refunds', 2)]))
      s.expect(Locator.attr('data-betterui-metrics'))
        .toHaveAttribute('data-cols', '3')
        .expect(Locator.attr('data-betterui-metric'))
        .toHaveCount(3)
        .expect(Locator.attr('data-betterui-chart', 'sparkline'))
        .toHaveCount(1)
      assert.include(textOf(s, Locator.attr('data-betterui-metrics')), '1,200')
      assert.include(textOf(s, Locator.attr('data-betterui-chart', 'sparkline')), '3, 5, 4, 8')
    }),
  )

  it.effect('Progress, Ring and Gauge: the level as text, the bar a real progressbar', () =>
    Effect.gen(function* () {
      const s = yield* mount([C('Progress', 'Upload', 42), C('Ring', 'Disk', 73), C('Gauge', 'CPU', 91)])
      s.expect(Locator.attr('role', 'progressbar')).toHaveAttribute('aria-valuenow', '42')
      assert.include(textOf(s, Locator.attr('data-betterui-progress')), 'Upload')
      assert.include(textOf(s, Locator.attr('data-betterui-progress')), '42%')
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
      const line = Locator.attr('data-betterui-chart', 'line')
      s.expect(Locator.inside(line, mark('point')))
        .toHaveCount(10)
        .expect(Locator.inside(line, mark('line')))
        .toHaveCount(2)
        .expect(Locator.inside(line, Locator.attr('data-betterui-legend')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-betterui-chart', 'area'), mark('point')))
        .toHaveCount(5)
        .expect(Locator.inside(line, Locator.tag('title')))
        .toHaveText('Visits')
      const values = textOf(s, Locator.inside(line, Locator.attr('data-betterui-values')))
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
      s.expect(Locator.inside(Locator.attr('data-betterui-chart', 'bar'), mark('bar')))
        .toHaveCount(3)
        .expect(Locator.inside(Locator.attr('data-betterui-chart', 'stacked'), mark('bar')))
        .toHaveCount(3)
      assert.include(textOf(s, Locator.attr('data-betterui-chart', 'bar')), '150')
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
        .expect(Locator.inside(Locator.attr('data-betterui-chart', 'scatter'), mark('point')))
        .toHaveCount(4)
        .expect(mark('cell'))
        .toHaveCount(5)
      assert.include(textOf(s, Locator.attr('data-betterui-chart', 'donut')), 'Free')
      assert.include(textOf(s, Locator.attr('data-betterui-chart', 'donut')), '60')
      assert.include(textOf(s, Locator.attr('data-betterui-chart', 'funnel')), '1,000')
      assert.include(textOf(s, Locator.attr('data-betterui-chart', 'heatmap')), '6')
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
      s.expect(Locator.inside(Locator.attr('data-betterui-chart', 'barlist'), mark('bar')))
        .toHaveCount(3)
        .expect(Locator.inside(Locator.attr('data-betterui-chart', 'sharebar'), mark('segment')))
        .toHaveCount(2)
      const list = textOf(s, Locator.attr('data-betterui-chart', 'barlist'))
      assert.include(list, '/docs')
      assert.include(list, '210')
      assert.include(list, '1.2k')
      const share = textOf(s, Locator.attr('data-betterui-chart', 'sharebar'))
      assert.include(share, 'Chrome')
      assert.include(share, '75%')
      assert.include(textOf(s, Locator.attr('data-betterui-chart', 'sparkline')), '1, 4, 2, 6')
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
      const table = textOf(s, Locator.attr('data-betterui-table'))
      for (const cell of ['Region', 'North', 'South', '10', '20', '7', 'Total', '15', '27']) assert.include(table, cell)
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
      s.expect(rows).toHaveCount(2).expect(Locator.attr('data-betterui-pages')).toHaveText('1 / 2')
      assert.deepStrictEqual(
        rowTexts(s).map(r => r.slice(0, 3)),
        ['Ada', 'Lin'],
      )

      s.click(Locator.attr('data-betterui-page', 'next'))
      assert.isTrue(rowTexts(s)[0]?.startsWith('Grace'))
      s.expect(Locator.attr('data-betterui-pages')).toHaveText('2 / 2').expect(Locator.attr('data-betterui-page', 'next')).toBeDisabled()

      s.click(Locator.attr('data-betterui-sort', '1'))
      s.expect(Locator.attr('data-betterui-pages')).toHaveText('1 / 2')
      assert.isTrue(rowTexts(s)[0]?.startsWith('Ada'))
      s.click(Locator.attr('data-betterui-sort', '1'))
      assert.isTrue(rowTexts(s)[0]?.startsWith('Grace'))
      s.expect(Locator.attr('aria-sort', 'descending')).toExist()

      s.type(Locator.attr('data-betterui-search'), 'ber')
      s.expect(rows).toHaveCount(1).expect(Locator.attr('data-betterui-count')).toHaveText('1 of 4 rows')
      assert.isTrue(rowTexts(s)[0]?.startsWith('Ken'))
    }),
  )

  it.effect('DataTable: Copy CSV logs exactly the filtered and sorted rows, across pages', () =>
    Effect.gen(function* () {
      const s = yield* mount(dataTable)
      s.click(Locator.attr('data-betterui-sort', '1')).click(Locator.attr('data-betterui-sort', '1')).click(Locator.attr('data-betterui-copy'))
      const csv = 'Name,Age,City\r\nGrace,85,Arlington\r\nKen,81,Berkeley\r\nLinus,54,Portland\r\nAda,36,London'
      s.expect(preview).toHaveAttribute('data-betterui-log', JSON.stringify({ copy: csv }))
    }),
  )

  it.effect('DataTable: search, sort and pages still work on a locked card', () =>
    Effect.gen(function* () {
      const s = yield* mount(dataTable, { locked: true })
      s.click(Locator.attr('data-betterui-page', 'next'))
      assert.isTrue(rowTexts(s)[0]?.startsWith('Grace'))
      s.click(Locator.attr('data-betterui-sort', '0'))
      assert.isTrue(rowTexts(s)[0]?.startsWith('Ada'))
      s.type(Locator.attr('data-betterui-search'), 'port')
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
      const product = textOf(s, Locator.attr('data-betterui-product'))
      assert.include(product, 'Desk lamp')
      assert.include(product, '$49')
      assert.include(product, 'Rated 4.5 out of 5, 120 reviews')
      s.click(Locator.attr('data-betterui-buy'))
      s.expect(preview).toHaveAttribute('data-betterui-log', JSON.stringify({ act: null, fallback: 'Add to cart', label: 'Add to cart' }))
      const ticker = textOf(s, Locator.attr('data-betterui-ticker'))
      assert.include(ticker, 'ACME')
      assert.include(ticker, '1,234.5')
      assert.include(ticker, '+2.1%')
      assert.include(ticker, 'Acme Corp')
      s.expect(Locator.inside(Locator.attr('data-betterui-ticker'), Locator.attr('data-betterui-chart', 'sparkline'))).toExist()
      const weather = textOf(s, Locator.attr('data-betterui-weather'))
      for (const part of ['Paris', '21°', 'Cloudy', 'Mon', '22° / 14°', 'Rain', 'Tue', '25° / 15°', 'Sunny']) assert.include(weather, part)
    }),
  )

  it.effect('a locked card disables the buy button', () =>
    Effect.gen(function* () {
      const s = yield* mount(C('ProductCard', 'Desk lamp', '', 49, null, 'Buy'), { locked: true })
      s.expect(Locator.attr('data-betterui-buy')).toBeDisabled()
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
      s.expect(Locator.attr('data-betterui-metric'))
        .toHaveCount(2)
        .expect(Locator.attr('data-betterui-chart'))
        .toHaveCount(0)
        .expect(Locator.attr('data-betterui-table'))
        .toHaveCount(0)
        .expect(Locator.attr('data-betterui-ticker'))
        .toBeAbsent()
        .expect(Locator.attr('data-betterui-weather'))
        .toBeAbsent()
    }),
  )
})
