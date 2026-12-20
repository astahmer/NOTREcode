import { KernelClient } from '@notrecode/web-plugin/client'
import { Clock, Effect, Schema } from 'effect'

/**
 * The budget rules on accounts as the account card and the AI accounts panel say them: one sentence per rule, its state
 * and numbers from `budgets.status`, never computed here. Both are read by id: budgets depends on this plugin, never the
 * reverse, and a server without budgets answers nothing.
 */

const BudgetRule = Schema.Struct({
  id: Schema.String,
  metric: Schema.String,
  limit: Schema.Number,
  account: Schema.optionalKey(Schema.String),
  quotaWindow: Schema.optionalKey(Schema.String),
  from: Schema.optionalKey(Schema.Number),
  until: Schema.optionalKey(Schema.Number),
  windows: Schema.optionalKey(Schema.Number),
  enabled: Schema.optionalKey(Schema.Boolean),
})
type BudgetRule = typeof BudgetRule.Type
const BudgetEntries = Schema.Array(Schema.Struct({ budget: BudgetRule }))
type BudgetEntries = typeof BudgetEntries.Type

const RuleStatus = Schema.Struct({
  id: Schema.String,
  spent: Schema.Number,
  state: Schema.String,
  until: Schema.NullOr(Schema.Number),
  windows: Schema.NullOr(Schema.Struct({ seen: Schema.Number, of: Schema.Number })),
})
type RuleStatus = typeof RuleStatus.Type
const RuleStatuses = Schema.Array(RuleStatus)

/** One rule on one account, as a line: `exhausted` takes the danger ink. */
export const AccountRule = Schema.Struct({ account: Schema.String, words: Schema.String, exhausted: Schema.Boolean })
export type AccountRule = typeof AccountRule.Type

const windowNames = new Map([
  ['five_hour', 'Session'],
  ['session', 'Session'],
  ['seven_day', 'Weekly'],
  ['weekly', 'Weekly'],
  ['monthly', 'Monthly'],
])

const quotaMetrics = new Set(['quotaPercent', 'quotaShare'])

/** `Mon, Dec 8, 09:00` in the reader's own zone. */
const ruleMoment = (millis: number) =>
  new Date(millis).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

const usageWords = (status: RuleStatus) => (status.state === 'unknown' ? 'usage unknown' : `${status.spent}% used`)

/**
 * One rule as a person says it: `Keeps 10% of Weekly until Mon 09:00`, `20% of Weekly · 6% used`, `Uses all of Session
 * for 2 windows · 1 of 2 · until 15:00`. A rule outside its period (off, not started, over) has no status: it reads
 * without usage.
 */
const ruleWords = (input: {
  readonly rule: BudgetRule
  readonly status: RuleStatus | undefined
  readonly now: number
  readonly moment: (millis: number) => string
}) => {
  const rule = input.rule
  const status = input.status
  const window = rule.quotaWindow === undefined ? 'the fullest window' : (windowNames.get(rule.quotaWindow) ?? rule.quotaWindow)
  const share = rule.metric === 'quotaShare'
  const kept = Math.max(0, 100 - rule.limit)
  const amount = share ? `${rule.limit}% of ${window}` : `${kept === 0 ? 'Uses all' : `Keeps ${kept}%`} of ${window}`
  const until = status?.until ?? rule.until ?? null
  const starts = rule.from !== undefined && rule.from > input.now ? `from ${input.moment(rule.from)}` : null
  const off = rule.enabled === false ? ' (off)' : ''
  if (rule.windows === undefined) {
    const period = [starts, until === null ? null : `until ${input.moment(until)}`].filter(part => part !== null)
    const usage = share && status !== undefined ? [usageWords(status)] : []
    return { words: `${[[amount, ...period].join(' '), ...usage].join(' · ')}${off}`, exhausted: status?.state === 'exhausted' }
  }
  const counted = `${amount} ${share ? 'over' : 'for'} ${rule.windows} windows${starts === null ? '' : ` ${starts}`}`
  const progress =
    status === undefined
      ? []
      : share
        ? [usageWords(status)]
        : [...(status.windows === null ? [] : [`${status.windows.seen} of ${status.windows.of}`]), ...(until === null ? [] : [`until ${input.moment(until)}`])]
  return { words: `${[counted, ...progress].join(' · ')}${off}`, exhausted: status?.state === 'exhausted' }
}

/** The quota rules that hold an account, each joined to its status by id. */
const accountRules = (input: {
  readonly entries: BudgetEntries
  readonly statuses: ReadonlyArray<RuleStatus>
  readonly now: number
  readonly moment: (millis: number) => string
}): ReadonlyArray<AccountRule> =>
  input.entries.flatMap(({ budget }) => {
    if (!quotaMetrics.has(budget.metric) || budget.account === undefined) return []
    const status = input.statuses.find(each => each.id === budget.id)
    return [{ account: budget.account, ...ruleWords({ rule: budget, status, now: input.now, moment: input.moment }) }]
  })

/** `budgets.list` and `budgets.status`, joined: no rule when budgets is off, no usage when its status cannot be read. */
const readAccountRules = Effect.fn('ai-accounts rules read')(
  function* () {
    const client = yield* KernelClient
    const [entries, statuses, now] = yield* Effect.all(
      [
        client.invokeById('budgets.list', {}, { readOnly: true }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(BudgetEntries))),
        client.invokeById('budgets.status', {}, { readOnly: true }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(RuleStatuses)),
          Effect.orElseSucceed(() => []),
        ),
        Clock.currentTimeMillis,
      ],
      { concurrency: 'unbounded' },
    )

    return accountRules({ entries, statuses, now, moment: ruleMoment })
  },
  Effect.orElseSucceed((): ReadonlyArray<AccountRule> => []),
)

export class RuleWords {
  static readonly words = ruleWords
  static readonly accountRules = accountRules
  static readonly read = readAccountRules
}
