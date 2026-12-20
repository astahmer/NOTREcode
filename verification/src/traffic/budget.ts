import { Effect, Schema } from 'effect'

/** A ceiling on WebSocket calls and logical bytes received: at the ceiling is still in budget. */
const Ceiling = Schema.Struct({ calls: Schema.Number, receivedBytes: Schema.Number })

type Ceiling = typeof Ceiling.Type

/**
 * One recorded scenario's budget (`verification/bench/web-traffic/budgets.json`): the whole window, each operation the
 * baseline recorded, and the ceiling any operation the baseline never saw must stay under.
 */
const ScenarioBudget = Schema.Struct({
  recorder: Schema.String,
  totals: Ceiling,
  operations: Schema.Record(Schema.String, Ceiling),
  unlisted: Ceiling,
})

const TrafficBudgets = Schema.Record(Schema.String, ScenarioBudget)

type TrafficBudgets = typeof TrafficBudgets.Type

/** The fields of the recorder's `summary.json` (`WebTraffic.summaryJson`) the judge reads. */
const TrafficSummary = Schema.Struct({
  windowSeconds: Schema.Number,
  operations: Schema.Array(Schema.Struct({ operation: Schema.String, calls: Schema.Number, receivedBytes: Schema.Number })),
})

type TrafficSummary = typeof TrafficSummary.Type

class TrafficBudgetFailure extends Schema.TaggedError<TrafficBudgetFailure>()('TrafficBudgetFailure', {
  message: Schema.String,
}) {}

/** One judged number: what was measured against its ceiling. */
interface BudgetRow {
  readonly subject: string
  readonly measure: 'calls' | 'receivedBytes'
  readonly measured: number
  readonly ceiling: number
  readonly passed: boolean
}

interface BudgetVerdict {
  readonly scenario: string
  readonly passed: boolean
  readonly rows: ReadonlyArray<BudgetRow>
  readonly red: ReadonlyArray<BudgetRow>
}

const rowsOf = (subject: string, measured: Ceiling, ceiling: Ceiling): ReadonlyArray<BudgetRow> => [
  { subject, measure: 'calls', measured: measured.calls, ceiling: ceiling.calls, passed: measured.calls <= ceiling.calls },
  {
    subject,
    measure: 'receivedBytes',
    measured: measured.receivedBytes,
    ceiling: ceiling.receivedBytes,
    passed: measured.receivedBytes <= ceiling.receivedBytes,
  },
]

const judge = Effect.fn('traffic budget judge')(function* (options: {
  readonly budgets: TrafficBudgets
  readonly scenario: string
  readonly summary: TrafficSummary
}) {
  const budget = options.budgets[options.scenario]
  if (budget === undefined)
    return yield* new TrafficBudgetFailure({
      message: `no budget for scenario "${options.scenario}" (known: ${Object.keys(options.budgets).join(', ')})`,
    })
  const totals = options.summary.operations.reduce(
    (sum, operation) => ({ calls: sum.calls + operation.calls, receivedBytes: sum.receivedBytes + operation.receivedBytes }),
    { calls: 0, receivedBytes: 0 },
  )
  const rows = [
    ...rowsOf('total', totals, budget.totals),
    ...options.summary.operations.flatMap(operation =>
      rowsOf(
        operation.operation,
        { calls: operation.calls, receivedBytes: operation.receivedBytes },
        budget.operations[operation.operation] ?? budget.unlisted,
      ),
    ),
  ]
  const red = rows.filter(row => !row.passed)

  return { scenario: options.scenario, passed: red.length === 0, rows, red } satisfies BudgetVerdict
})

const render = (verdict: BudgetVerdict): string =>
  [
    `web-traffic budget, scenario ${verdict.scenario}: ${verdict.passed ? 'within budget' : `${verdict.red.length} row(s) over budget`}`,
    ...verdict.rows
      .filter(row => !row.passed || row.subject === 'total')
      .map(row => `${row.passed ? 'ok  ' : 'RED '} ${row.subject} ${row.measure} ${row.measured} / ${row.ceiling}`),
  ].join('\n')

/** The web-traffic budget judge: a recorder `summary.json` against one scenario of `budgets.json`. */
export class TrafficBudget {
  static readonly decodeBudgets = Schema.decodeUnknownEffect(Schema.fromJsonString(TrafficBudgets))
  static readonly decodeSummary = Schema.decodeUnknownEffect(Schema.fromJsonString(TrafficSummary))
  static readonly judge = judge
  static readonly render = render
}
