import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { Button, Progress } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { srOnly } from '@notrecode/web-plugin/design'
import { Coerce } from '../../lang/coerce.ts'
import type { Value } from '../../lang/types.ts'
import type { RenderContext, Renderers } from '../render-types.ts'
import { Chart, chartRenderers, markTones, textTones, type Tone } from './charts.ts'
import { tableRenderers } from './table.ts'

const { formatNumber, isAction, isComponent, isOptions, list, number, text, unbind } = Coerce

/**
 * Figures, meters, lists of shares, products, tickers and the weather, ported from `rune-betterui` `components.js`
 * (MIT); the charts live in `charts.ts` and the tables in `table.ts`. A figure is mono with tabular digits, a rise or
 * fall is a glyph and a word in its tone (colour only reinforces it), and every mark paints through a token class.
 */

type Node<M> = View.Content<M>
type Options = { readonly [key: string]: Value }

const styles = {
  metrics: css.class({
    display: 'grid',
    columnGap: 3,
    rowGap: 2.5,
    gridTemplateColumns: 'repeat(auto-fit, minmax(max(132px, calc((100% - 72px) / 4)), 1fr))',
    '&[data-cols="1"]': { gridTemplateColumns: 'minmax(0, 1fr)' },
    '&[data-cols="2"]': { gridTemplateColumns: 'repeat(auto-fit, minmax(max(132px, calc((100% - 24px) / 2)), 1fr))' },
    '&[data-cols="3"]': { gridTemplateColumns: 'repeat(auto-fit, minmax(max(132px, calc((100% - 48px) / 3)), 1fr))' },
  }),
  metric: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  metricLabel: css.class({ color: 'fg-muted', fontSize: 'xs', lineHeight: 'snug' }),
  metricLine: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 1, rowGap: 0.25, minWidth: 0 }),
  metricValue: css.class({
    color: 'fg',
    fontSize: 'xl',
    fontWeight: 'medium',
    fontFamily: 'mono',
    fontVariantNumeric: 'tabular-nums',
    lineHeight: 'tight',
    overflowWrap: 'anywhere',
  }),
  delta: css.class({
    display: 'inline-flex',
    alignItems: 'baseline',
    gap: 0.25,
    fontSize: 'xs',
    fontWeight: 'medium',
    fontFamily: 'mono',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  }),
  caption: css.class({ color: 'fg-muted', fontSize: 'xs', lineHeight: 'snug' }),
  progress: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  progressHead: css.class({ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 1, fontSize: 'md' }),
  progressLabel: css.class({ color: 'fg', minWidth: 0 }),
  progressValue: css.class({ color: 'fg-muted', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  track: css.class({ display: 'block', width: '100%', height: '6px', borderRadius: 'xs', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  fill: css.class({ display: 'block', height: '100%', backgroundColor: 'currentColor' }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, margin: 0, padding: 0, listStyle: 'none', minWidth: 0 }),
  listTitle: css.class({ margin: 0, color: 'fg', fontSize: 'base', fontWeight: 'medium' }),
  listItem: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  listHead: css.class({ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 1, fontSize: 'md' }),
  listLabel: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg' }),
  listValue: css.class({ color: 'fg', fontWeight: 'medium', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  shareBar: css.class({ display: 'flex', gap: 0.25, height: '8px', borderRadius: 'xs', overflow: 'hidden', backgroundColor: 'bg-muted' }),
  shareSegment: css.class({ display: 'block', height: '100%', minWidth: '2px', backgroundColor: 'currentColor' }),
  legend: css.class({ display: 'flex', flexWrap: 'wrap', columnGap: 1.75, rowGap: 0.5, margin: 0, padding: 0, listStyle: 'none' }),
  legendItem: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75 }),
  dot: css.class({ flex: 'none', width: '8px', height: '8px', borderRadius: 'full', backgroundColor: 'currentColor' }),
  legendLabel: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  legendValue: css.class({ color: 'fg', fontSize: 'xs', fontWeight: 'medium', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums' }),
  stack: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  product: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, maxWidth: '360px' }),
  productImage: css.class({ display: 'block', width: '100%', aspectRatio: '4 / 3', objectFit: 'cover', borderRadius: 'md', backgroundColor: 'bg-muted' }),
  productName: css.class({ margin: 0, color: 'fg', fontSize: 'base', fontWeight: 'medium', lineHeight: 'snug' }),
  productFoot: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1 }),
  price: css.class({ color: 'fg', fontSize: 'lg', fontWeight: 'medium', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums' }),
  rating: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  ticker: css.class({ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }),
  tickerWords: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1 1 auto', minWidth: 0 }),
  symbol: css.class({ color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium', fontFamily: 'mono' }),
  tickerPrice: css.class({ color: 'fg', fontSize: 'lg', fontWeight: 'medium', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums' }),
  trend: css.class({ flex: '0 1 120px', minWidth: '72px' }),
  weatherHead: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }),
  city: css.class({ margin: 0, color: 'fg', fontSize: 'base', fontWeight: 'medium' }),
  temp: css.class({ color: 'fg', fontSize: 'xl', fontWeight: 'medium', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums' }),
  forecast: css.class({
    display: 'grid',
    gridAutoFlow: 'column',
    gridAutoColumns: 'minmax(56px, 1fr)',
    gap: 1,
    margin: 0,
    padding: 0,
    listStyle: 'none',
    overflowX: 'auto',
  }),
  day: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.25, minWidth: 0, textAlign: 'center' }),
  dayName: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  dayTemp: css.class({ color: 'fg', fontSize: 'md', fontWeight: 'medium', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
}

const seriesInks = [
  css.class({ color: 'graph-1' }),
  css.class({ color: 'graph-2' }),
  css.class({ color: 'graph-3' }),
  css.class({ color: 'graph-4' }),
  css.class({ color: 'graph-5' }),
  css.class({ color: 'graph-6' }),
] as const
const inkAt = (index: number): string => seriesInks[index % seriesInks.length] ?? seriesInks[0]

// ---------------------------------------------------------------- figures

/** A figure as the card shows it: numbers from 1,000 up grouped, text as written. */
const figure = (value: Value | undefined): string => {
  const v = unbind(value)
  return typeof v === 'number' ? (Math.abs(v) >= 1000 ? Chart.grouped(v) : formatNumber(v)) : text(v)
}

/**
 * A change as a glyph and its words: `▲ +12%` in the success ink, `▼ −3` in the danger ink, a flat one muted. A number
 * reads as a percentage (`12` → `+12%`).
 */
const deltaOf = <M>(h: Html.H<M>, value: Value | undefined) => {
  const d = unbind(value)
  const s = text(d).trim()
  if (s === '' || (d !== null && typeof d === 'object')) return null
  const down = /^[-−▼↓]/.test(s) || (typeof d === 'number' && d < 0)
  const up = !down && (/^[+▲↑]/.test(s) || (typeof d === 'number' && d > 0))
  const words = typeof d === 'number' ? `${d > 0 ? '+' : d < 0 ? '−' : ''}${formatNumber(Math.abs(d))}%` : s.replace(/^[▲▼↑↓]\s*/, '').replace(/^-/, '−')
  const tone: Tone = up ? 'success' : down ? 'danger' : 'neutral'
  return h.span
    .class(styles.delta, textTones[tone])
    .attr('data-notreui-delta', up ? 'up' : down ? 'down' : 'flat')
    .children(
      h.span.attr('aria-hidden', 'true').children(up ? '▲' : down ? '▼' : '–'),
      h.span.class(srOnly).children(up ? 'up ' : down ? 'down ' : 'unchanged '),
      words,
    )
}

const trendOf = <M>(h: Html.H<M>, values: ReadonlyArray<number>, label: string) => {
  if (values.length < 2) return null
  const rising = (values[values.length - 1] ?? 0) >= (values[0] ?? 0)
  return Chart.sparklineSvg(h, values, rising ? markTones.accent : markTones.danger, `${label} trend: ${values.map(formatNumber).join(', ')}`)
}

const metricOf = <M>(h: Html.H<M>, args: ReadonlyArray<Value>) => {
  const a = args.map(unbind)
  const label = text(a[0])
  const value = figure(a[1])
  if (label === '' && value === '') return null
  const delta = Chart.isList(a[2]) ? null : a[2]
  const trendRaw = Chart.isList(a[3]) ? a[3] : Chart.isList(a[2]) ? a[2] : null
  const note = typeof a[3] === 'string' ? a[3] : isOptions(a[3]) ? text(unbind(a[3]['caption'] ?? a[3]['note'])) : ''
  const trend = trendRaw === null ? [] : list(trendRaw).map(number)
  return h.div
    .class(styles.metric)
    .attr('data-notreui-metric', '')
    .children(
      h.span.class(styles.metricLabel).children(label),
      h.div.class(styles.metricLine).children(h.span.class(styles.metricValue).attr('data-notreui-value', '').children(value), deltaOf(h, delta)),
      note !== '' && h.span.class(styles.caption).children(note),
      trendOf(h, trend, label),
    )
}

const metricsOf = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>) => {
  const { h } = ctx
  const first = unbind(args[0])
  const items: ReadonlyArray<Value> = isOptions(first) ? Object.entries(first).map(([k, v]) => [k, v]) : list(first)
  const isMetric = (v: Value) => isComponent(v) && (v.name === 'Metric' || v.name === 'Stat')
  const metricArgs = (v: Value): ReadonlyArray<Value> | null => (isMetric(v) && isComponent(v) ? v.args : Chart.isList(v) ? v : null)
  const cells = items.flatMap((item, index): ReadonlyArray<Node<M> | string> => {
    const v = unbind(item)
    const fields = metricArgs(v)
    if (fields !== null) {
      const drawn = metricOf(h, fields)
      return drawn === null ? [] : [drawn.key(String(index))]
    }
    return ctx.render(v, String(index))
  })
  if (cells.length === 0) return null
  const longest = items.reduce<number>((max, item) => {
    const fields = metricArgs(unbind(item))
    return fields === null ? max : Math.max(max, figure(fields[1]).length)
  }, 0)
  let per = cells.length <= 4 ? cells.length : cells.length === 6 ? 3 : 4
  if (per >= 4 && longest >= 8) per = 2
  else if (per === 3 && longest >= 11) per = 2
  return h.div.class(styles.metrics).attr('data-cols', String(per)).attr('data-notreui-metrics', '').children(cells)
}

// ---------------------------------------------------------------- meters

const progressOf = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>) => {
  const { h } = ctx
  const level = Chart.levelOf(args)
  if (level === null) return null
  const tone = markTones[Chart.toneNamed(level.tone) ?? 'accent']
  return Progress(h, {
    key: ctx.path,
    props: { value: level.pct, min: 0, max: 100, valueText: level.valueText },
    view: progress =>
      progress
        .root(h.div.class(styles.progress).attr('data-notreui-progress', ''))
        .children(
          h.div
            .class(styles.progressHead)
            .children(
              progress.label(h.span.class(level.label === null ? srOnly : styles.progressLabel)).children(level.label ?? 'Progress'),
              progress.value(h.span.class(styles.progressValue)).children(level.valueText),
            ),
          progress.track(h.div.class(styles.track)).children(progress.indicator(h.div.class(styles.fill, tone))),
        ),
  })
}

const barListOf = <M>(h: Html.H<M>, args: ReadonlyArray<Value>) => {
  const first = unbind(args[0])
  const title = typeof first === 'string' ? first : null
  const pairs = Chart.pairsOf(title === null ? first : args[1])
  if (pairs.length === 0) return null
  const max = Math.max(1, ...pairs.map(p => p.value))
  return h.div
    .class(styles.stack)
    .attr('data-notreui-chart', 'barlist')
    .children(
      title !== null && h.div.class(styles.listTitle).children(title),
      h.ul.class(styles.list).children(
        pairs.map((pair, i) => {
          const named = Chart.toneNamed(pair.extra)
          return h.li
            .key(String(i))
            .class(styles.listItem)
            .children(
              h.div
                .class(styles.listHead)
                .children(
                  h.span.class(styles.listLabel).children(pair.label),
                  h.span.class(styles.listValue).children(typeof pair.raw === 'string' && pair.raw.trim() !== '' ? pair.raw : figure(pair.value)),
                ),
              h.span
                .class(styles.track)
                .attr('aria-hidden', 'true')
                .children(
                  h.span
                    .class(styles.fill, named === null ? (i === 0 ? markTones.accent : inkAt(0)) : markTones[named])
                    .attr('data-notreui-mark', 'bar')
                    .style({ width: `${Math.max(0, Math.min(100, (pair.value / max) * 100))}%` }),
                ),
            )
        }),
      ),
    )
}

const shareBarOf = <M>(h: Html.H<M>, args: ReadonlyArray<Value>) => {
  const { title, rest } = Chart.titled(args)
  const pairs = Chart.pairsOf(rest[0])
  if (pairs.length === 0) return null
  const total = pairs.reduce((sum, p) => sum + Math.max(0, p.value), 0)
  const share = (v: number) => (total > 0 ? (Math.max(0, v) / total) * 100 : 0)
  const inks = pairs.map((pair, i) => {
    const named = Chart.toneNamed(pair.extra)
    return named === null ? inkAt(i) : markTones[named]
  })
  return h.div
    .class(styles.stack)
    .attr('data-notreui-chart', 'sharebar')
    .children(
      title !== null && h.div.class(styles.listTitle).children(title),
      h.div
        .class(styles.shareBar)
        .attr('aria-hidden', 'true')
        .children(
          pairs.map((pair, i) =>
            share(pair.value) <= 0
              ? null
              : h.span
                  .key(String(i))
                  .class(styles.shareSegment, inks[i] ?? inkAt(i))
                  .attr('data-notreui-mark', 'segment')
                  .style({ flex: `${share(pair.value)} 1 0` }),
          ),
        ),
      h.ul.class(styles.legend).children(
        pairs.map((pair, i) =>
          h.li
            .key(String(i))
            .class(styles.legendItem, inks[i] ?? inkAt(i))
            .children(
              h.span.class(styles.dot).attr('aria-hidden', 'true'),
              h.span.class(styles.legendLabel).children(pair.label),
              h.span.class(styles.legendValue).children(`${Math.round(share(pair.value))}%`),
            ),
        ),
      ),
    )
}

// ---------------------------------------------------------------- product, ticker, weather

const optionsAt = (args: ReadonlyArray<Value>, index: number): Options => {
  const v = unbind(args[index])
  return isOptions(v) ? v : {}
}

const stars = (rating: number): string => {
  const full = Math.floor(Math.max(0, Math.min(5, rating)))
  return '★'.repeat(full) + '☆'.repeat(5 - full)
}

const productOf = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>) => {
  const { h } = ctx
  const name = text(unbind(args[0]))
  const src = text(unbind(args[1])).trim()
  if (name === '' && src === '') return null
  let opts = optionsAt(args, 4)
  let actionArg: Value | undefined = args[4]
  if (opts['action'] !== undefined || opts['label'] !== undefined || opts['buyLabel'] !== undefined) actionArg = args[5]
  else opts = optionsAt(args, 5)
  const priceRaw = unbind(args[2])
  const price = typeof priceRaw === 'number' ? (priceRaw % 1 === 0 ? `$${Chart.grouped(priceRaw)}` : `$${priceRaw.toFixed(2)}`) : text(priceRaw)
  const ratingRaw = unbind(args[3])
  let rating = ''
  let ratingLabel = ''
  if (typeof ratingRaw === 'number' || (typeof ratingRaw === 'string' && /^\d+(\.\d+)?$/.test(ratingRaw.trim()))) {
    const n = Math.max(0, Math.min(5, number(ratingRaw)))
    rating = `${stars(n)} ${formatNumber(n)}`
    ratingLabel = `Rated ${formatNumber(n)} out of 5`
  } else if (Chart.isList(ratingRaw) && ratingRaw.length > 0) {
    const n = Math.max(0, Math.min(5, number(ratingRaw[0])))
    const reviews = text(unbind(ratingRaw[1]))
    rating = `${stars(n)} ${formatNumber(n)}${reviews === '' ? '' : ` (${reviews} reviews)`}`
    ratingLabel = `Rated ${formatNumber(n)} out of 5${reviews === '' ? '' : `, ${reviews} reviews`}`
  } else if (ratingRaw !== null && ratingRaw !== undefined && ratingRaw !== '' && !Chart.isList(ratingRaw)) rating = text(ratingRaw)
  const actionRaw = actionArg === undefined ? opts['action'] : actionArg
  const action = unbind(actionRaw)
  let actionNode: ReadonlyArray<Node<M> | string> = []
  if (isComponent(action)) actionNode = ctx.render(action, 'action')
  else if (action !== null && action !== undefined && action !== '') {
    const label = text(unbind(opts['label'] ?? opts['buyLabel'])) || (typeof action === 'string' ? action : 'Buy')
    const press = isAction(action) ? ctx.act({ action, fallback: name, label }) : ctx.act({ action: null, fallback: text(action) || name, label })
    actionNode = [
      Button(h, { props: { disabled: ctx.locked }, onPress: press })
        .class(buttonClasses.primarySm)
        .attr('data-notreui-buy', '')
        .children(label),
    ]
  }
  const imageOk = /^https?:\/\//i.test(src) || /^data:image\//i.test(src)
  return h.article
    .class(styles.product)
    .attr('data-notreui-product', '')
    .children(
      imageOk && h.img.class(styles.productImage).attr('src', src).attr('alt', name).attr('loading', 'lazy'),
      h.div.class(styles.productName).children(name),
      rating !== '' &&
        h.span
          .class(styles.rating)
          .children(ratingLabel === '' ? rating : [h.span.attr('aria-hidden', 'true').children(rating), h.span.class(srOnly).children(ratingLabel)]),
      h.div.class(styles.productFoot).children(price !== '' && h.span.class(styles.price).children(price), actionNode),
    )
}

const tickerOf = <M>(h: Html.H<M>, args: ReadonlyArray<Value>) => {
  const symbolArg = unbind(args[0])
  let symbol = text(symbolArg)
  let sub = ''
  if (Chart.isList(symbolArg)) {
    symbol = text(unbind(symbolArg[0]))
    sub = text(unbind(symbolArg[1]))
  } else if (isOptions(symbolArg)) {
    symbol = text(unbind(symbolArg['symbol'] ?? symbolArg['name']))
    sub = text(unbind(symbolArg['title'] ?? symbolArg['label']))
  }
  const opts = optionsAt(args, 4)
  if (sub === '' && opts['name'] !== undefined) sub = text(unbind(opts['name']))
  const priceRaw = unbind(args[2 - 1])
  const price = typeof priceRaw === 'number' ? Chart.grouped(priceRaw) : text(priceRaw)
  if (symbol === '' && price === '') return null
  const trendRaw = unbind(args[3])
  const trend = Chart.isList(trendRaw) ? trendRaw.map(number) : []
  return h.div
    .class(styles.ticker)
    .attr('data-notreui-ticker', '')
    .children(
      h.div
        .class(styles.tickerWords)
        .children(
          symbol !== '' && h.span.class(styles.symbol).children(symbol),
          h.div.class(styles.metricLine).children(price !== '' && h.span.class(styles.tickerPrice).children(price), deltaOf(h, args[2])),
          sub !== '' && h.span.class(styles.caption).children(sub),
        ),
      trend.length > 1 && h.div.class(styles.trend).children(trendOf(h, trend, symbol)),
    )
}

/** A temperature with its degree sign: `21` → `21°`; text that already names a unit stays as written. */
const temperature = (value: Value | undefined): string => {
  const v = unbind(value)
  if (v === null || v === undefined || v === '') return ''
  const s = typeof v === 'number' ? formatNumber(v) : text(v).trim()
  return /^[-−]?[\d.,]+$/.test(s) ? `${s}°` : s
}

const weatherOf = <M>(h: Html.H<M>, args: ReadonlyArray<Value>) => {
  const city = text(unbind(args[0]))
  const temp = temperature(args[1])
  const state = text(unbind(args[2]))
  if (city === '' && temp === '' && state === '') return null
  const days = list(unbind(args[3])).map(item => {
    const v = unbind(item)
    if (Chart.isList(v)) {
      const third = unbind(v[2])
      const fourth = unbind(v[3])
      return {
        day: text(unbind(v[0])),
        hi: temperature(v[1]),
        lo: typeof third === 'string' ? '' : temperature(third),
        state: typeof fourth === 'string' ? fourth : typeof third === 'string' ? third : '',
      }
    }
    if (isOptions(v)) {
      return {
        day: text(unbind(v['day'] ?? v['name'])),
        hi: temperature(v['max'] ?? v['temp'] ?? v['temperature']),
        lo: temperature(v['min']),
        state: text(unbind(v['state'] ?? v['condition'] ?? v['icon'])),
      }
    }
    return { day: text(v), hi: '', lo: '', state: '' }
  })
  return h.section
    .class(styles.stack)
    .attr('data-notreui-weather', '')
    .attr('aria-label', city === '' ? 'Weather' : `Weather in ${city}`)
    .children(
      h.div
        .class(styles.weatherHead)
        .children(
          h.div
            .class(styles.tickerWords)
            .children(city !== '' && h.div.class(styles.city).children(city), state !== '' && h.span.class(styles.caption).children(state)),
          temp !== '' && h.span.class(styles.temp).children(temp),
        ),
      days.length > 0 &&
        h.ul
          .class(styles.forecast)
          .attr('aria-label', 'Forecast')
          .children(
            days.map((day, i) =>
              h.li
                .key(String(i))
                .class(styles.day)
                .children(
                  h.span.class(styles.dayName).children(day.day),
                  day.hi !== '' && h.span.class(styles.dayTemp).children(day.lo === '' ? day.hi : `${day.hi} / ${day.lo}`),
                  day.state !== '' && h.span.class(styles.caption).children(day.state),
                ),
            ),
          ),
    )
}

export const dataRenderers: Renderers = {
  ...chartRenderers,
  ...tableRenderers,
  Metric: (ctx, args) => metricOf(ctx.h, args),
  Metrics: (ctx, args) => metricsOf(ctx, args),
  Progress: (ctx, args) => progressOf(ctx, args),
  BarList: (ctx, args) => barListOf(ctx.h, args),
  ShareBar: (ctx, args) => shareBarOf(ctx.h, args),
  ProductCard: (ctx, args) => productOf(ctx, args),
  Ticker: (ctx, args) => tickerOf(ctx.h, args),
  Weather: (ctx, args) => weatherOf(ctx.h, args),
}
