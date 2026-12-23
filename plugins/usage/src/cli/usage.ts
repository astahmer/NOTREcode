import { Caller, cellWidth, defineCliCommand, failure, Output, padToWidth, render } from '@notrecode/cli-plugin'
import { Clock, Effect, Record, Schema } from 'effect'
import { type UsageGroup, type UsageGroupBy, UsageQuery, usageReport } from '@notrecode/runtime-contracts/usage'
import { emptyUsageLine, usageLine } from '../usage-lines.ts'

/** The groups `notre usage --by` takes, in the order the contract lists them. */
const groupBys = ['participant', 'thread', 'model', 'provider', 'account', 'project', 'hour', 'run'] as const

const durationPattern = /^(?<amount>\d+)(?<unit>[smhdw])$/u

const unitMillis = (unit: string | undefined): number | undefined => {
  switch (unit) {
    case 's':
      return 1_000
    case 'm':
      return 60_000
    case 'h':
      return 3_600_000
    case 'd':
      return 86_400_000
    case 'w':
      return 604_800_000
    default:
      return undefined
  }
}

/**
 * `--since` is a duration back from now (`7d`, `24h`, `90m`, `2w`) or a date (ISO 8601, e.g. `2026-11-01`).
 * An unreadable value is a usage error naming both accepted forms, never a silently unbounded report.
 */
const sinceFrom = Effect.fn('since from')(function* (value: string) {
  const match = durationPattern.exec(value)
  const millis = match === null ? undefined : unitMillis(match.groups?.unit)
  if (match !== null && millis !== undefined) {
    const amount = Number(match.groups?.amount)
    const now = yield* Clock.currentTimeMillis
    return now - amount * millis
  }
  const at = Date.parse(value)
  if (Number.isNaN(at))
    return yield* failure(
      `--since ${value} is not a duration or a date`,
      'Use a duration such as 7d, 24h or 90m, or an ISO date such as 2026-11-01.',
      'invalid_value',
    )

  return at
})

/**
 * The report query from the flags, decoded through the operation's own Schema: an omitted filter is left out (it must
 * match every row), and the CLI boundary is where the value is validated instead of cast.
 */
const queryOf = (fields: Record.ReadonlyRecord<string, string | number | undefined>) =>
  Schema.decodeUnknownSync(UsageQuery)(Record.filter(fields, value => value !== undefined))

/**
 * The report as a table: one row per group under a header that names what each column counts, every number right-aligned
 * over the rows printed so two magnitudes compare by eye. The cells are `usageLine`'s own, units included, so a report of
 * one row comes out as that line; the padding is measured over the rows present, never a fixed width.
 */
const reportLines = (groups: ReadonlyArray<UsageGroup>, groupBy: UsageGroupBy) => {
  const rows = groups.map(group => usageLine(group, groupBy).split('\t'))
  const columns = Math.max(...rows.map(cells => cells.length))
  const grid = rows.map(cells => [...cells, ...Array<string>(columns - cells.length).fill('')])
  // `usageLine` appends the estimated count last, and only on rows that have one: the header follows the columns present.
  const names = [groupBy, 'calls', 'in', 'out', 'cached (hit)', 'cost', 'estimated'].slice(0, columns)
  // The group is a name and reads left; every other column is a count or a cost and reads right-aligned.
  const widths = Array.from({ length: columns }, (_, column) => Math.max(...[...grid, names].map(cells => cellWidth(cells[column] ?? ''))))
  const line = (cells: ReadonlyArray<string>) =>
    cells
      .map((cell, column) => padToWidth(cell, widths[column] ?? 0, column === 0 ? 'left' : 'right'))
      .join('\t')
      .trimEnd()
  return [line(names), ...grid.map(cells => line(cells))]
}

/** `notre usage` and `notre usage report`: the same report, grouped by participant unless `--by` names another. */
const report = Effect.fn('observability report')(function* (options: {
  readonly by?: (typeof groupBys)[number] | undefined
  readonly since?: string | undefined
  readonly account?: string | undefined
  readonly project?: string | undefined
  readonly provider?: string | undefined
  readonly model?: string | undefined
}) {
  const caller = yield* Caller
  const out = yield* Output
  const from = options.since === undefined ? undefined : yield* sinceFrom(options.since)
  const groupBy = options.by ?? 'participant'
  const asked = yield* caller.invoke(
    usageReport,
    queryOf({ groupBy, from, account: options.account, project: options.project, provider: options.provider, model: options.model }),
  )
  yield* render(
    asked,
    asked.groups.length === 0 ? out.line(emptyUsageLine) : Effect.forEach(reportLines(asked.groups, groupBy), line => out.line(line), { discard: true }),
  )
})

/** The two `usage` rows share one module: `notre usage` runs the report, `notre usage report` is the same command spelled out. */
export const usageCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    by: Schema.optionalKey(
      Schema.Literals(groupBys).annotate({ description: 'Group by participant (default), thread, model, provider, account, project or hour.' }),
    ),
    since: Schema.optionalKey(
      Schema.String.annotate({ description: 'Only calls since this moment: a duration (7d, 24h, 90m, 2w) or an ISO date such as 2026-11-01.' }),
    ),
    account: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls the given account paid for.' })),
    project: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls from the given project.' })),
    provider: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls served by the given provider.' })),
    model: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls to the given model, as --by model prints it or as provider/model.' })),
  }),
  run: ({ flags }) =>
    report({ by: flags.by, since: flags.since, account: flags.account, project: flags.project, provider: flags.provider, model: flags.model }),
})
