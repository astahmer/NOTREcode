import {
  type Budget,
  BudgetMetric,
  BudgetScope,
  BudgetWindow,
  type BudgetEntry,
  type BudgetStatus,
  budgetMetrics,
  budgetScopes,
  budgetWindows,
  budgetsGet,
  type HeldRun,
  budgetsList,
  budgetsOverride,
  budgetsRemove,
  budgetsResume,
  budgetsSet,
  budgetsStatus,
} from '../contracts.ts'
import { runsGet } from '@notrecode/runs/contracts'
import { Clock, Effect, Option, Record, Schema, Terminal } from 'effect'
import { Caller, type CallerShape, Output, defineCliCommand, failure, padToWidth, render } from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { TextKit } from '@notrecode/runtime-contracts/text'

const amounts = {
  costMicros: value => `$${(value / 1_000_000).toFixed(value < 10_000_000 ? 4 : 2)}`,
  tokens: value => `${value} tokens`,
  calls: value => `${value} calls`,
  wallMillis: value => `${Math.round(value / 1000)}s`,
  quotaPercent: value => `${value}%`,
  quotaShare: value => `${value}%`,
} satisfies Record.ReadonlyRecord<BudgetMetric, (value: number) => string>

const amount = (metric: BudgetMetric, value: number) => amounts[metric](value)

/**
 * The figure a table cell shows, the unit it counts named once by the row's `METRIC`: money keeps its `$` (so a column of
 * costs reads as money) and time its seconds, while a count is a bare number a column can right-align.
 */
const figure = (metric: BudgetMetric, value: number) => (metric === 'costMicros' || metric === 'wallMillis' ? amounts[metric](value) : `${value}`)

/** The one command that defines a budget, short enough to fit the hint line of an 80-column terminal. */
const firstBudget = 'notre budgets set c --scope project --metric calls --window day --limit 10'

/** The terminal's width in cells: 80 when it cannot be read (a pipe, a CI job, a terminal reporting 0). */
const terminalWidth = Effect.gen(function* () {
  const terminal = yield* Terminal.Terminal
  const columns = yield* terminal.columns.pipe(Effect.orElseSucceed(() => 0))

  return columns > 0 ? columns : 80
})

/** One column of a table: its heading, and whether its cells are numbers, which read right-aligned. */
interface Column {
  readonly label: string
  readonly right?: boolean
}

/**
 * Rows under their headings in the cells a terminal has: every column as wide as its widest cell, two spaces between
 * columns, a number right-aligned so a magnitude compares by eye, the words left so they read as words.
 *
 * A row too wide for the width is never cut — an id, a command and a path have to stay copyable — and stacks instead as
 * one `label  value` block per row, each value wrapped under its own start. Two tables of this group share the layout, so
 * `notre budgets` and `notre budgets list` put the same fact in the same column.
 */
const grid = (options: {
  readonly columns: ReadonlyArray<Column>
  readonly rows: ReadonlyArray<ReadonlyArray<string | undefined>>
  readonly width: number
}): ReadonlyArray<string> => {
  const cells = options.rows.map(row => options.columns.map((_, index) => row[index] ?? ''))
  if (cells.length === 0) return []
  const widths = options.columns.map((column, index) =>
    Math.max(presentation.cellWidth(column.label), ...cells.map(row => presentation.cellWidth(row[index] ?? ''))),
  )
  const total = widths.reduce((sum, width) => sum + width, 0) + 2 * (options.columns.length - 1)
  const line = (row: ReadonlyArray<string>) =>
    row
      .map((cell, index) => padToWidth(cell, widths[index] ?? 0, options.columns[index]?.right === true ? 'right' : 'left'))
      .join('  ')
      .trimEnd()
  if (total <= options.width) return [line(options.columns.map(column => column.label)), ...cells.map(line)]
  return cells.flatMap((row, index) => [
    ...(index === 0 ? [] : ['']),
    ...presentation.keyValues(
      options.columns.map((column, position) => ({ key: column.label.toLowerCase(), value: row[position] ?? '' })),
      { indent: '  ', width: Math.max(1, options.width - 2) },
    ),
  ])
}

/**
 * When a window rolls over, as the row reads it under `RESETS`: `25m`, `6h`, `3d`. A window with no end (run, rolling and
 * total windows) has no reset, so the cell stays empty rather than naming a moment the read does not have; a window that
 * ended while the row is read is `due`.
 */
const resets = (now: number, windowEnd: number | null): string => {
  if (windowEnd === null) return ''
  const seconds = Math.floor((windowEnd - now) / 1_000)
  if (seconds <= 0) return 'due'
  if (seconds < 60) return '<1m'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/** What a budget covers: the scope alone when it counts each subject on its own, `thread:<id>` when it names one. */
const scopeCell = (scope: BudgetScope, subject: string | null | undefined) => `${scope}${subject === null || subject === undefined ? '' : `:${subject}`}`

/** How long the window is: a rolling one counts its minutes, a calendar one is its own name, `total` never resets. */
const windowCell = (budget: Budget) => (budget.window === 'rolling' ? `rolling ${budget.rollingMinutes ?? 0}m` : budget.window)

const thresholdsCell = (budget: Budget) => `alert ${budget.alertPercent ?? 80}% pause ${budget.pausePercent ?? 100}% ${budget.onExceed ?? 'deny'}`

/** The metric, and for a quota budget the account whose windows count. */
const metricCell = (budget: Budget) => `${budget.metric}${budget.account === undefined ? '' : `@${budget.account}`}`

/** What a state means, in the shared vocabulary's roles: the glyph repeats the word instead of replacing it. */
const stateRole = (state: BudgetStatus['state']): 'ok' | 'warning' | 'error' =>
  state === 'ok' ? 'ok' : state === 'alert' || state === 'unknown' ? 'warning' : 'error'

/**
 * What each budget counts, what it has spent of it, and when the window rolls over. Both reads of this group draw it, so
 * `notre budgets list` (the definitions) and `notre budgets` (the spend) put a fact in one column.
 */
const spendColumns: ReadonlyArray<Column> = [
  { label: 'BUDGET' },
  { label: 'SCOPE' },
  { label: 'METRIC' },
  { label: 'SPENT', right: true },
  { label: 'LIMIT', right: true },
  { label: 'LEFT', right: true },
  { label: 'RESETS' },
]

/** The spend table with the state word on the end: what a status read adds to a definition. */
const statusColumns: ReadonlyArray<Column> = [...spendColumns, { label: 'STATE' }]

/** One status row, in `statusColumns` order. */
const statusCells = (status: BudgetStatus, now: number) => [
  status.id,
  scopeCell(status.scope, status.subject),
  status.metric,
  status.state === 'unknown' ? 'unknown' : figure(status.metric, status.spent),
  figure(status.metric, status.limit),
  status.state === 'unknown' ? '' : figure(status.metric, status.remaining),
  resets(now, status.windowEnd),
  presentation.statusLabel(stateRole(status.state), { word: status.state }),
]

/** How a held run continues: a paused one resumes, one whose call was refused retries from the call that failed. */
const resumeHint = (held: HeldRun) => (held.mode === 'paused' ? `notre runs resume ${held.runId}` : `notre runs retry ${held.runId}`)

/**
 * Held runs are what a person has to answer for: they come before the table, each naming the budget it counts against, why
 * it stopped and the one command that continues it, so nothing is left as a bare runner id in a cell.
 */
const heldLines = (statuses: ReadonlyArray<BudgetStatus>, width: number) => {
  const held = statuses.flatMap(status => status.held.map(run => ({ status, run })))
  if (held.length === 0) return []
  return [
    presentation.statusLabel('warning', { word: 'needs you' }),
    ...held.flatMap(({ status, run }, index) => [
      ...(index === 0 ? [] : ['']),
      ...presentation.keyValues(
        [
          { key: 'budget', value: status.id },
          { key: 'run', value: `${run.runId} (${run.mode})` },
          { key: 'why', value: run.reason },
          { key: 'next', value: resumeHint(run) },
        ],
        { indent: '  ', width },
      ),
    ]),
    '',
  ]
}

/** `20th`, `1st`, `2nd`: a count of windows as a person says it. */
const ordinalSuffixes = new Map([
  [1, 'st'],
  [2, 'nd'],
  [3, 'rd'],
])
const ordinal = (count: number) => {
  const rest = count % 100
  if (rest >= 11 && rest <= 13) return `${count}th`
  return `${count}${ordinalSuffixes.get(count % 10) ?? 'th'}`
}

/** The block a person reads for one budget: what it counts, when it stops, and where the definition came from. */
/** `from 2026-12-07 09:00 until 2026-12-08 09:00` in UTC, the way the calendar windows read. */
const periodCell = (budget: Budget, computedUntil: number | null) => {
  const at = (millis: number) => new Date(millis).toISOString().slice(0, 16).replace('T', ' ')
  const windows = budget.windows
  const end =
    windows === undefined
      ? budget.until === undefined
        ? null
        : `until ${at(budget.until)}`
      : computedUntil === null
        ? `until the ${ordinal(windows)} reset`
        : `until ${at(computedUntil)} (${ordinal(windows)} reset)`
  return [budget.from === undefined ? null : `from ${at(budget.from)}`, end].filter(part => part !== null).join(' ')
}

/** An ISO date or time a person types (`2026-12-07`, `2026-12-07T09:00Z`) as epoch milliseconds. */
const parseMoment = (flag: string, value: string | undefined) => {
  if (value === undefined) return Effect.succeed(undefined)
  const millis = Date.parse(value)
  return Number.isNaN(millis)
    ? Effect.fail(failure(`--${flag} ${value} is not a date`, `Give an ISO date or time, e.g. --${flag} 2026-12-07T09:00Z.`, 'invalid_value'))
    : Effect.succeed(millis)
}

const definitionLines = (
  entry: BudgetEntry,
  width: number,
  options: { readonly indent: string; readonly id: boolean; readonly computedUntil: number | null },
) =>
  presentation.keyValues(
    [
      ...(options.id ? [{ key: 'budget', value: entry.budget.id }] : []),
      { key: 'state', value: entry.budget.enabled === false ? 'off' : 'on' },
      { key: 'scope', value: scopeCell(entry.budget.scope, entry.budget.subject) },
      { key: 'metric', value: metricCell(entry.budget) },
      { key: 'window', value: windowCell(entry.budget) },
      { key: 'limit', value: amount(entry.budget.metric, entry.budget.limit) },
      { key: 'thresholds', value: thresholdsCell(entry.budget) },
      ...(entry.budget.from === undefined && entry.budget.until === undefined && entry.budget.windows === undefined
        ? []
        : [{ key: 'period', value: periodCell(entry.budget, options.computedUntil) }]),
      { key: 'source', value: entry.source },
    ],
    { indent: options.indent, width },
  )

/** One definition, on the status row it has: a budget counts each subject on its own, and one still off has no spend. */
interface SpendRow {
  readonly budget: Budget
  readonly status: BudgetStatus | undefined
}

/** Each definition paired with the status rows it holds, fullest first — the budget nearest its limit is the one read first. */
const spendRows = (entries: ReadonlyArray<BudgetEntry>, statuses: ReadonlyArray<BudgetStatus>): ReadonlyArray<SpendRow> => {
  const byId = new Map<string, Array<BudgetStatus>>()
  for (const status of statuses) byId.set(status.id, [...(byId.get(status.id) ?? []), status])
  return entries
    .flatMap((entry): ReadonlyArray<SpendRow> => {
      const found = byId.get(entry.budget.id) ?? []
      return found.length === 0 ? [{ budget: entry.budget, status: undefined }] : found.map(status => ({ budget: entry.budget, status }))
    })
    .toSorted((left, right) => (right.status?.percent ?? -1) - (left.status?.percent ?? -1))
}

/** One list row: the definition and, when it holds spend, the figures it has reached. */
const spendRowCells = (row: SpendRow, now: number) =>
  row.status === undefined
    ? [row.budget.id, scopeCell(row.budget.scope, row.budget.subject), row.budget.metric, '', figure(row.budget.metric, row.budget.limit), '', '']
    : [
        row.budget.id,
        scopeCell(row.budget.scope, row.status.subject ?? row.budget.subject),
        row.budget.metric,
        figure(row.budget.metric, row.status.spent),
        figure(row.budget.metric, row.status.limit),
        figure(row.budget.metric, row.status.remaining),
        resets(now, row.status.windowEnd),
      ]

/**
 * Budgets are on once one is defined: a read that finds none says what is missing and names the one command that defines
 * one, instead of a resolution error. The probe reads the list, so it answers the same on a server that does not serve
 * budgets (`--remote` makes the call there).
 */
const requireBudgets = (caller: CallerShape) =>
  caller.invoke(budgetsList, {}).pipe(
    Effect.asVoid,
    Effect.catchIf(
      error => error.code === 'not_found',
      () => failure('no budget defined (budgets are off)', firstBudget, 'operation_failed'),
    ),
  )

/** The state each resumed run reached, and why the others could not resume, as one block under aligned keys. */
const resumedLines = (
  caller: CallerShape,
  outcome: { readonly resumed: ReadonlyArray<string>; readonly failed: ReadonlyArray<{ readonly runId: string; readonly error: string }> },
  width: number,
) =>
  Effect.map(
    Effect.forEach(outcome.resumed, runId =>
      Effect.map(
        Effect.option(caller.invoke(runsGet, { runId })),
        run => `${runId} ${Option.match(run, { onNone: () => 'unknown', onSome: found => found.state })}`,
      ),
    ),
    states =>
      presentation.keyValues(
        [
          ...(states.length === 0 ? [] : [{ key: 'resumed', value: states.join(', ') }]),
          ...outcome.failed.map(notResumed => ({ key: 'not resumed', value: `${notResumed.runId}: ${notResumed.error}` })),
        ],
        { indent: '  ', width },
      ),
  )

interface StatusFilter {
  id?: string
  thread?: string
}

const showStatus = Effect.fn('show status')(function* (options: { readonly id: string | undefined; readonly thread: string | undefined }) {
  const caller = yield* Caller
  const out = yield* Output
  const width = yield* terminalWidth
  yield* requireBudgets(caller)
  const filter: StatusFilter = {}
  if (options.id !== undefined) filter.id = options.id
  if (options.thread !== undefined) filter.thread = options.thread
  const statuses = yield* caller.invoke(budgetsStatus, filter)
  const now = yield* Clock.currentTimeMillis
  const lines = [
    ...heldLines(statuses, width),
    ...(statuses.length === 0
      ? presentation.emptyState({
          subject: 'no budget has spend to report yet',
          scope: 'on this installation',
          next: { command: firstBudget, why: 'the first call it counts shows here' },
        })
      : grid({ columns: statusColumns, rows: statuses.map(status => statusCells(status, now)), width })),
  ]
  yield* render(
    statuses,
    Effect.forEach(lines, line => out.line(line), { discard: true }),
  )
})

const listDefinitions = Effect.fn('definitions list')(function* () {
  const caller = yield* Caller
  const out = yield* Output
  const width = yield* terminalWidth
  yield* requireBudgets(caller)
  const entries = yield* caller.invoke(budgetsList, {})
  const statuses = yield* caller.invoke(budgetsStatus, {})
  const now = yield* Clock.currentTimeMillis
  const rows = spendRows(entries, statuses)
  const lines =
    rows.length === 0
      ? presentation.emptyState({ subject: 'no budget defined', scope: 'on this installation', next: { command: firstBudget } })
      : grid({ columns: spendColumns, rows: rows.map(row => spendRowCells(row, now)), width })
  yield* render(
    entries,
    Effect.forEach(lines, line => out.line(line), { discard: true }),
  )
})

const showDefinition = Effect.fn('show definition')(function* (id: string) {
  const caller = yield* Caller
  const out = yield* Output
  const width = yield* terminalWidth
  yield* requireBudgets(caller)
  const view = yield* caller.invoke(budgetsGet, { id })
  const now = yield* Clock.currentTimeMillis
  const lines = [
    ...definitionLines(view.entry, width, { indent: '', id: true, computedUntil: view.statuses[0]?.until ?? null }),
    ...(view.statuses.length === 0 ? [] : ['', ...grid({ columns: statusColumns, rows: view.statuses.map(status => statusCells(status, now)), width })]),
  ]
  yield* render(
    view,
    Effect.forEach(lines, line => out.line(line), { discard: true }),
  )
})

interface SetFlags {
  readonly id: string
  readonly scope: string | undefined
  readonly subject: string | undefined
  readonly metric: string | undefined
  readonly window: string | undefined
  readonly rollingMinutes: number | undefined
  readonly limit: number | undefined
  readonly alertPercent: number | undefined
  readonly pausePercent: number | undefined
  readonly onExceed: string | undefined
  readonly account: string | undefined
  readonly quotaWindow: string | undefined
  readonly notify: string | undefined
  readonly enabled: boolean | undefined
  readonly from: string | undefined
  readonly until: string | undefined
  readonly windows: number | undefined
  readonly resume: boolean
}

/** Creating a budget is the opt-in: `notre budgets set` turns the built-in on first, live, instead of asking for a separate step. */
const ensureBudgets = Effect.fn('budgets ensure')(function* (caller: CallerShape) {
  const listed = yield* Effect.result(caller.invoke(budgetsList, {}))
  if (listed._tag === 'Success') return false
  // With no budget defined the built-in is off, so `budgets.list` is not served at all; any other failure is real.
  if (listed.failure.code !== 'not_found') return yield* Effect.fail(listed.failure)
  yield* caller.invokeEncoded('plugins.enable', { id: 'budgets' })

  return true
})

/**
 * The flags over the current definition, decoded by `budgets.set`'s own input Schema: a call that runs here and one that
 * runs on the server refuse the same value with the same message. The issue tree under the Schema's message is the
 * decoder's bookkeeping (`at ["budget"]`), so the person reads the sentence and not the path into it.
 */
const setInput = (input: { readonly budget: unknown; readonly resume: boolean }) =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(budgetsSet.input))({ ...input, wait: true }).pipe(
    Effect.mapError(error =>
      failure(
        `invalid input for ${budgetsSet.id}: ${error.message.split('\n')[0] ?? error.message}`,
        'Run `notre budgets set --help` for the flags it takes; `notre ops describe budgets.set` prints the exact input.',
        'invalid_value',
      ),
    ),
  )

/** Flags over the current definition: `notre budgets set daily --limit 9000` raises an existing budget and keeps the rest. */
const save = Effect.fn('budgets save')(function* (flags: SetFlags) {
  const caller = yield* Caller
  const out = yield* Output
  const width = yield* terminalWidth
  const enabled = yield* ensureBudgets(caller)
  const current = Option.map(yield* Effect.option(caller.invoke(budgetsGet, { id: flags.id })), view => view.entry.budget)
  const from = yield* parseMoment('from', flags.from)
  // A rule that counts a share or a number of windows needs a starting moment: without --from, it starts now.
  const currentFrom = Option.getOrNull(Option.flatMap(current, budget => Option.fromUndefinedOr(budget.from)))
  const shareRule = flags.metric === 'quotaShare' || Option.match(current, { onNone: () => false, onSome: budget => budget.metric === 'quotaShare' })
  const start = from ?? currentFrom ?? (shareRule || flags.windows !== undefined ? yield* Clock.currentTimeMillis : undefined)
  const given = Record.filter(
    {
      scope: flags.scope,
      subject: flags.subject,
      metric: flags.metric,
      window: flags.window,
      rollingMinutes: flags.rollingMinutes,
      limit: flags.limit,
      alertPercent: flags.alertPercent,
      pausePercent: flags.pausePercent,
      onExceed: flags.onExceed,
      account: flags.account,
      quotaWindow: flags.quotaWindow,
      notify: flags.notify,
      enabled: flags.enabled,
      windows: flags.windows,
      from: start,
      until: yield* parseMoment('until', flags.until),
    },
    value => value !== undefined,
  )
  const budget = { ...Option.getOrElse(current, () => ({})), ...given, id: flags.id }
  const decoded = yield* caller.invoke(budgetsSet, yield* setInput({ budget, resume: flags.resume }))
  const lines = [
    ...(enabled ? ['enabled budgets'] : []),
    `${decoded.previous === null ? 'created' : 'updated'} ${decoded.entry.budget.id}`,
    ...definitionLines(decoded.entry, width, { indent: '  ', id: false, computedUntil: null }),
    ...(yield* resumedLines(caller, decoded, width)),
  ]
  yield* render(
    decoded,
    Effect.forEach(lines, line => out.line(line), { discard: true }),
  )
})

const removeDefinition = Effect.fn('definition remove')(function* (options: { readonly id: string; readonly confirm: boolean }) {
  const caller = yield* Caller
  const out = yield* Output
  const width = yield* terminalWidth
  yield* requireBudgets(caller)
  if (!options.confirm)
    return yield* failure(
      `removing budget ${options.id} needs --confirm`,
      `Run \`notre budgets remove ${options.id} --confirm\`; its spend history stays.`,
      'missing_required',
    )
  // Waits: a one-shot `notre` that forked the resumes would exit before they ran.
  const removed = yield* caller.invoke(budgetsRemove, { id: options.id, confirm: true, wait: true })
  const lines = [`removed ${removed.removed.budget.id}`, ...(yield* resumedLines(caller, removed, width))]
  yield* render(
    removed,
    Effect.forEach(lines, line => out.line(line), { discard: true }),
  )
})

const grantedLine = (id: string, granted: { readonly scope: 'call' | 'run'; readonly granted: number; readonly runs: ReadonlyArray<string> }) =>
  granted.scope === 'call'
    ? `allowed ${TextKit.plural({ count: granted.granted, one: 'more call' })} through ${id}`
    : `allowed every call of run ${granted.runs.join(', ')} through ${id}`

const grantOverride = Effect.fn('grant override')(function* (options: {
  readonly id: string
  readonly scope: 'call' | 'run' | undefined
  readonly subject: string | undefined
  readonly calls: number | undefined
  readonly runId: string | undefined
}) {
  const caller = yield* Caller
  const out = yield* Output
  const width = yield* terminalWidth
  yield* requireBudgets(caller)
  const granted = yield* caller.invoke(budgetsOverride, {
    id: options.id,
    ...(options.scope === undefined ? {} : { scope: options.scope }),
    ...(options.subject === undefined ? {} : { subject: options.subject }),
    ...(options.calls === undefined ? {} : { calls: options.calls }),
    ...(options.runId === undefined ? {} : { runId: options.runId }),
    wait: true,
  })
  const lines = [grantedLine(options.id, granted), ...(yield* resumedLines(caller, granted, width))]
  yield* render(
    granted,
    Effect.forEach(lines, line => out.line(line), { discard: true }),
  )
})

const resumeRuns = Effect.fn('resume runs')(function* (options: { readonly id: string; readonly subject: string | undefined }) {
  const caller = yield* Caller
  const out = yield* Output
  const width = yield* terminalWidth
  yield* requireBudgets(caller)
  const result = yield* caller.invoke(budgetsResume, {
    id: options.id,
    ...(options.subject === undefined ? {} : { subject: options.subject }),
    wait: true,
  })
  const resumed = yield* resumedLines(caller, result, width)
  const lines =
    resumed.length === 0 && result.released.length === 0
      ? presentation.emptyState({
          subject: `budget ${options.id} holds no run`,
          next: { command: `notre budgets override ${options.id}`, why: 'lets the next call through' },
        })
      : [...resumed, ...(result.released.length === 0 ? [] : [`released ${result.released.join(', ')} (no longer paused or failed)`])]
  yield* render(
    result,
    Effect.forEach(lines, line => out.line(line), { discard: true }),
  )
})

const noFields = Schema.Struct({})
const budgetId = Schema.Struct({ id: Schema.String.annotate({ description: 'Budget id (`notre budgets list`).' }) })
/** The flag help lists the contract's literals, so `--help` and the operation schema never disagree. */
const choices = (values: ReadonlyArray<string>) => values.join(' | ')
const subject = Schema.optionalKey(
  Schema.String.annotate({
    description: 'The project, thread, agent, participant, trigger or root run id; omitted: the budget applies to each one on its own.',
  }),
)
const text = (description: string) => Schema.optionalKey(Schema.String.annotate({ description }))
const integer = (description: string) => Schema.optionalKey(Schema.Int.annotate({ description }))
const toggle = (description: string) => Schema.optionalKey(Schema.Boolean.annotate({ description }))

export const status = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({ id: text('Only this budget.'), thread: text('Only the budgets a call on this thread counts against.') }),
  run: ({ flags }) => showStatus({ id: flags.id, thread: flags.thread }),
})

export const list = defineCliCommand({ args: noFields, flags: noFields, run: listDefinitions })
export const show = defineCliCommand({ args: budgetId, flags: noFields, run: ({ args }) => showDefinition(args.id) })

export const set = defineCliCommand({
  args: budgetId,
  flags: Schema.Struct({
    scope: Schema.optionalKey(BudgetScope.annotate({ description: `${choices(budgetScopes)}.` })),
    subject,
    metric: Schema.optionalKey(BudgetMetric.annotate({ description: `${choices(budgetMetrics)}.` })),
    window: Schema.optionalKey(BudgetWindow.annotate({ description: `${choices(budgetWindows)} (calendar windows are UTC).` })),
    rollingMinutes: integer('Length of a rolling window.'),
    limit: integer('In the metric unit: micro-dollars, tokens, calls, milliseconds or percent.'),
    alert: integer('Percent of the limit that sends one inbox notification per window (default 80).'),
    pause: integer('Percent of the limit that pauses running runs in scope (default 100).'),
    onExceed: Schema.optionalKey(
      Schema.Literals(['deny', 'ask']).annotate({ description: 'A call over the limit is refused (deny, default) or held for approval (ask).' }),
    ),
    account: text('quotaPercent or quotaShare: the ai-accounts account whose quota counts.'),
    quotaWindow: text('quotaPercent or quotaShare: a window id (five_hour) or kind (session, weekly).'),
    windows: integer('quotaPercent or quotaShare: how many windows the rule covers, the one current at --from counting as the first. Needs --from.'),
    notify: text('Who gets the notifications (default: the person behind the call).'),
    from: text('When the rule starts holding: an ISO date or time (2026-12-07T09:00Z); omitted, now.'),
    until: text('When the rule stops holding: an ISO date or time; omitted, never. Dated rules combine into a schedule.'),
    disable: toggle('Keep the budget but stop enforcing it.'),
    enable: toggle('Enforce a disabled budget again.'),
    noResume: toggle('Do not resume the runs the budget held.'),
  }),
  run: ({ args, flags }) =>
    save({
      id: args.id,
      scope: flags.scope,
      subject: flags.subject,
      metric: flags.metric,
      window: flags.window,
      rollingMinutes: flags.rollingMinutes,
      limit: flags.limit,
      alertPercent: flags.alert,
      pausePercent: flags.pause,
      onExceed: flags.onExceed,
      account: flags.account,
      quotaWindow: flags.quotaWindow,
      notify: flags.notify,
      enabled: flags.disable ? false : flags.enable ? true : undefined,
      from: flags.from,
      until: flags.until,
      windows: flags.windows,
      resume: !flags.noResume,
    }),
})

export const remove = defineCliCommand({
  args: budgetId,
  flags: Schema.Struct({ confirm: toggle('Required: the definition is deleted.') }),
  run: ({ args, flags }) => removeDefinition({ id: args.id, confirm: flags.confirm ?? false }),
})

export const override = defineCliCommand({
  args: budgetId,
  flags: Schema.Struct({
    subject,
    scope: Schema.optionalKey(
      Schema.Literals(['call', 'run']).annotate({
        description: 'call (default): let --calls calls through; run: let every call of a run tree through until it ends.',
      }),
    ),
    calls: integer('How many refused calls to let through (default 1).'),
    run: text('--scope run: the run whose tree goes through; omitted: each run the budget holds.'),
  }),
  run: ({ args, flags }) => grantOverride({ id: args.id, scope: flags.scope, subject: flags.subject, calls: flags.calls, runId: flags.run }),
})

export const resume = defineCliCommand({
  args: budgetId,
  flags: Schema.Struct({ subject }),
  run: ({ args, flags }) => resumeRuns({ id: args.id, subject: flags.subject }),
})
