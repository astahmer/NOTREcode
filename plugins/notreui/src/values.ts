import { Coerce } from './lang/coerce.ts'
import type { Value } from './lang/types.ts'
import { Chart } from './ui/components/charts.ts'
import { isTable } from './ui/components/table.ts'

const { isComponent, isList, isOptions, list, readNumber, text, unbind } = Coerce

/**
 * The values a component would draw wrong without a word: a figure that reads as no number (`"48K"`, drawn as 0) and
 * data in no shape the component reads (drawn as nothing). Each rule asks the renderer's own parser, so every shape a
 * card accepts passes here too. Data that is only empty (`[]`, an unset `$var`) passes: a card may start that way.
 */

type Args = ReadonlyArray<Value>

const quoted = (value: Value): string => {
  const v = unbind(value)
  if (typeof v === 'string') return `"${v.length > 40 ? `${v.slice(0, 40)}…` : v}"`
  return isComponent(v) ? `${v.name}(…)` : isList(v) ? 'a list' : 'a map'
}

/** One problem naming the values among `raw` that read as no number, at most three of them. */
const unreadable = (name: string, raw: Args): ReadonlyArray<string> => {
  const bad = [...new Set(raw.filter(v => unbind(v) !== null && readNumber(v) === null).map(quoted))]
  if (bad.length === 0) return []
  const shown = bad.slice(0, 3).join(', ') + (bad.length > 3 ? ` and ${bad.length - 3} more` : '')
  return [
    `${name}: ${shown} ${bad.length === 1 ? 'is not a number and draws' : 'are not numbers and draw'} as 0. Write plain numbers, such as 48000 for "48K".`,
  ]
}

const isEmpty = (value: Value | undefined): boolean => {
  const v = unbind(value)
  return v === null || v === '' || (isList(v) && v.length === 0)
}

/** `data` in no shape `name` reads. Missing data counts; data that is there and empty does not. */
const shapeless = (name: string, data: Value | undefined, shape: string): ReadonlyArray<string> =>
  data !== undefined && isEmpty(data) ? [] : [`${name} draws nothing: it reads ${shape}.`]

const trend = (value: Value | undefined): Args => {
  const v = unbind(value)
  return isList(v) ? v : []
}

const metric = (args: Args): ReadonlyArray<string> => {
  const value = args[1]
  const v = unbind(value)
  const missing = value === undefined || (v !== null && typeof v === 'object' && !isList(v))
  return [
    ...(missing ? [`Metric${text(args[0]) === '' ? '' : ` "${text(args[0])}"`} has no value: write Metric(label, value, delta?, trend?).`] : []),
    ...(isOptions(unbind(args[2])) || isComponent(unbind(args[2])) ? ['Metric leaves its change out: write it as text or a number, such as "+12%".'] : []),
    ...unreadable('Metric trend', [...trend(args[2]), ...trend(args[3])]),
  ]
}

const level =
  (name: string) =>
  (args: Args): ReadonlyArray<string> => {
    if (Chart.levelOf(args) === null) return shapeless(name, args.length > 1 ? args[1] : args[0], `${name}(label, percent)`)
    const first = unbind(args[0])
    // The label is optional: `levelOf` reads the first argument as the percentage when it is one.
    const labelled = typeof first === 'string' && args.length > 1 && !/^[\s\d.,%+-]+$/u.test(first)
    return unreadable(name, [(labelled ? args[1] : args[0]) ?? null])
  }

const figures =
  (name: string, rawOf: (args: Args) => ReadonlyArray<Args>, shape: string) =>
  (args: Args): ReadonlyArray<string> => {
    const raw = rawOf(args).flat()
    return raw.length === 0 ? shapeless(name, Chart.titled(args).rest[0], shape) : unreadable(name, raw)
  }

const series = (name: string) => figures(name, Chart.seriesRaw, `${name}(title?, labels, [Series(name, numbers)]) or ${name}(title?, [["Mon", 3], …])`)
const pairs = (name: string) => figures(name, args => [Chart.pairsOf(Chart.titled(args).rest[0]).map(p => p.raw)], `${name}(title?, [["Label", 3], …])`)
const table =
  (name: string) =>
  (args: Args): ReadonlyArray<string> => {
    const rest = Chart.titled(args).rest
    return isTable(rest) ? [] : shapeless(name, rest[0], `${name}(["Column", …], [[cell, …], …])`)
  }

const rules = new Map<string, (args: Args) => ReadonlyArray<string>>([
  ['Metric', metric],
  // A metric may be a bare `[label, value]`; a `Metric(…)` in the list is checked on its own.
  ['Metrics', args => (isOptions(unbind(args[0])) ? [] : list(args[0]).flatMap(item => (isList(unbind(item)) ? metric(list(item)) : [])))],
  ['Progress', level('Progress')],
  ['Ring', level('Ring')],
  ['Gauge', level('Gauge')],
  ['LineChart', series('LineChart')],
  ['AreaChart', series('AreaChart')],
  ['BarChart', series('BarChart')],
  ['StackedBarChart', series('StackedBarChart')],
  ['DonutChart', pairs('DonutChart')],
  ['FunnelChart', pairs('FunnelChart')],
  ['BarList', pairs('BarList')],
  ['ShareBar', pairs('ShareBar')],
  ['Sparkline', figures('Sparkline', args => [list(Chart.titled(args).rest[0])], 'Sparkline([1, 4, 2])')],
  ['ScatterChart', figures('ScatterChart', Chart.scatterRaw, 'ScatterChart(title?, [Series(name, [[x, y], …])])')],
  ['Heatmap', figures('Heatmap', Chart.heatRaw, 'Heatmap(title?, rows, columns, [[numbers], …])')],
  ['Table', table('Table')],
  ['DataTable', table('DataTable')],
  ['Ticker', args => unreadable('Ticker trend', trend(args[3]))],
])

/** What `name` (canonical) would draw wrong of `args`, one line per problem with the way to write it. */
export const valueProblems = (name: string, args: Args): ReadonlyArray<string> => rules.get(name)?.(args) ?? []
