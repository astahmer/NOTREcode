import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { TextKit } from '@notrecode/runtime-contracts/text'

/** What one row totals, in the order `g` walks it: the model, the provider that served it, the account that paid, the project the work belongs to, and the thread that holds it. */
const GroupBy = Schema.Literals(['model', 'provider', 'account', 'project', 'thread'])
type GroupBy = typeof GroupBy.Type

const cycle = ['model', 'provider', 'account', 'project', 'thread'] as const satisfies ReadonlyArray<GroupBy>

/**
 * The grouping on screen, which is the one thing this screen remembers: `g` moves it and the read that follows reads it
 * back, so the choice outlives the result view and a reopen. Nothing else holds it; the report itself is the operation's.
 */
let at = 0
const grouping = (): GroupBy => cycle[at % cycle.length] ?? 'model'
const advance = (): GroupBy => {
  at = (at + 1) % cycle.length
  return grouping()
}

const UsageGroup = Schema.Struct({
  key: Schema.NullOr(Schema.String),
  calls: Schema.Int,
  inputTokens: Schema.Int,
  outputTokens: Schema.Int,
  cachedTokens: Schema.Int,
  costMicros: Schema.Int,
  estimatedCalls: Schema.Int,
})

const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(4)}`
const tokens = (count: number) => (count < 1_000 ? String(count) : `${(count / 1_000).toFixed(1)}k`)

/**
 * Cache reads as a share of the whole prompt, capped at 100: a CLI can report cached tokens outside the prompt.
 * `null` when no prompt tokens were reported at all: a share of nothing is not 0%, it is a number nobody measured.
 */
const hitPercent = (group: Schema.Schema.Type<typeof UsageGroup>): number | null => {
  const prompt = Math.max(group.inputTokens, group.cachedTokens)
  return prompt === 0 ? null : Math.min(100, Math.round((group.cachedTokens / prompt) * 100))
}

/** The cache column: the share a measured prompt has, or the words that say its denominator is missing. */
const cacheShare = (group: Schema.Schema.Type<typeof UsageGroup>) => {
  const share = hitPercent(group)
  return share === null ? 'no prompt tokens' : `${share}% cached`
}

/** One screen row's right column: it has about 47 columns at 80 wide, so the cache hit stays in the result view. */
const summary = (group: Schema.Schema.Type<typeof UsageGroup>) =>
  `${TextKit.plural({ count: group.calls, one: 'call' })} · ${tokens(group.inputTokens)} in · ${tokens(group.outputTokens)} out · ${dollars(group.costMicros)}${group.estimatedCalls === 0 ? '' : ' · est.'}`

/** The same numbers in the wide result view, where the cache hit reads as a share of the prompt. */
const detailed = (group: Schema.Schema.Type<typeof UsageGroup>) =>
  `${TextKit.plural({ count: group.calls, one: 'call' })} · ${tokens(group.inputTokens)} in · ${tokens(group.outputTokens)} out · ${cacheShare(group)} · ${dollars(group.costMicros)}${group.estimatedCalls === 0 ? '' : ` · ${group.estimatedCalls} estimated`}`

const nameOf = (key: string | null, dimension: string) => key ?? `(no ${dimension})`

/**
 * The rows, in the grouping the last read asked for: every row carries it as its section, which is what the title reads
 * back, so the screen says `Usage · by account · 2` instead of leaving the reader to guess what a row is.
 */
const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const by = grouping()
  return ScreenSpecs.decode(Schema.Struct({ groups: Schema.Array(UsageGroup) }), output).groups.map(group => ({
    key: group.key ?? '',
    label: nameOf(group.key, by),
    detail: summary(group),
    section: `by ${by}`,
    data: {},
  }))
}

/** The same report the rows come from, in the wide view: one line per group with the cache hit, whose share of the prompt only fits there. */
const reportText = (output: Schema.Json): string => {
  const by = grouping()
  const groups = ScreenSpecs.decode(Schema.Struct({ groups: Schema.Array(UsageGroup) }), output).groups
  if (groups.length === 0) return 'no usage recorded yet: a model call records it (usage.record), or run a turn.'
  const calls = groups.reduce((total, group) => total + group.calls, 0)
  const cost = groups.reduce((total, group) => total + group.costMicros, 0)
  const counted = `${groups.length} ${groups.length === 1 ? by : `${by}s`}`
  return [`by ${by} · ${counted} · ${calls} calls · ${dollars(cost)}`, ...groups.map(group => `${nameOf(group.key, by)} · ${detailed(group)}`)].join('\n')
}

/** Tokens and cost already recorded: `g` walks the groupings and `t` reads the same report wide, with the cache hit. */
const usageScreen: ScreenSpec = {
  id: 'usage',
  title: 'Usage',
  slash: 'usage',
  load: { operation: 'usage.report', input: () => ({ groupBy: grouping() }) },
  rows,
  actions: [
    {
      key: 'g',
      label: 'Group by',
      operation: 'usage.report',
      input: () => ({ groupBy: advance() }),
      confirm: false,
      after: 'reload',
    },
    {
      key: 't',
      label: 'Details',
      operation: 'usage.report',
      input: () => ({ groupBy: grouping() }),
      confirm: false,
      after: 'result',
      format: reportText,
    },
  ],
}

export default usageScreen
