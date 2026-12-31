import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Context, Effect, Schema, Stream } from 'effect'
import { runsInspect, tracesGet, tracesList } from '../traces-contracts.ts'
import { type InspectorEvent, RunInspection, TraceDetail, type TraceSpan, TraceSummary } from '../traces-schemas.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/** The list's status filter: every stored trace (the default), or only the ones a span failed in. */
const TraceStatus = Schema.Literals(['all', 'error'])
type TraceStatus = typeof TraceStatus.Type

/** How the list reads: one row per trace, or one row per operation with its repeats summed up (Honeycomb's group by name). */
const TraceGroup = Schema.Literals(['traces', 'operations'])
type TraceGroup = typeof TraceGroup.Type

/** The traces view's own URL state (`p.tracing.<panel>.trace`, `.status`, `.op`, `.group`): the open trace and the list's filters. */
export const tracesUrl = PanelUrl.make({
  plugin: 'tracing',
  fields: { trace: Schema.String, status: TraceStatus, op: Schema.String, group: TraceGroup },
  defaults: { trace: '', status: 'all', op: '', group: 'traces' },
})

/**
 * Traces, the tracing plugin's panel kind and Settings section (`ui-metadata.ts`): the local trace store (`traces.list`,
 * `traces.get`) as a list and a span waterfall, and the run inspector (`runs.inspect`), over the page's connection. It
 * reads its own data, so the page hands it no props, and its empty list's Start a thread runs the page's `thread.new`.
 */
export const TracesMessage = UiSchema.TaggedEnum({
  Loaded: { traces: Schema.Array(TraceSummary) },
  Failed: { message: Schema.String },
  Opened: { traceId: Schema.String },
  /** The view opened, or the address bar moved (Back or Forward): the trace and the filters it names, or the list when it names none. */
  OpenedByUrl: { trace: Schema.String, status: TraceStatus, op: Schema.String, group: TraceGroup },
  /** The list's status filter: every stored trace, or only the ones a span failed in. */
  ChoseStatus: { status: Schema.Literals(['all', 'error']) },
  /** The list's operation filter: the operation id a trace started from, or `''` for every operation. */
  ChoseOperation: { operation: Schema.String },
  /** One row per trace, or one per operation. */
  ChoseGroup: { group: TraceGroup },
  /** A By operation row: the list of that operation's traces. */
  ChoseGroupRow: { operation: Schema.String },
  /** A run picked from the runs the list holds: its inspection. */
  ChoseRun: { runId: Schema.String },
  /** Back to every trace: the one way out of a filter that matches nothing. */
  ClearedFilters: {},
  /** One span's fold: its children are drawn, or rolled up into its row. */
  ToggledFold: { spanId: Schema.String },
  /** Every branch off the slowest path at once, or all of them back when they are already folded. */
  ToggledFolds: {},
  ReceivedTrace: { trace: TraceDetail },
  ReceivedInspection: { inspection: RunInspection },
  Closed: {},
  StartThread: {},
  Refresh: {},
})

/** What the island tells the page: its empty list's "Start a thread" runs the page's `thread.new` (`RunCommand`). */
export const TracesEvents = IslandEvents

/** The spans the tree draws: a folded span's descendants are left out, which is what makes a deep trace readable. */
const visibleSpans = (tree: ReadonlyArray<TraceSpan>, folded: ReadonlyArray<string>) => {
  const hiddenAt: Array<number> = []
  const rows: Array<{ readonly span: TraceSpan; readonly index: number }> = []
  for (const [index, span] of tree.entries()) {
    while (hiddenAt.length > 0 && span.depth <= (hiddenAt[hiddenAt.length - 1] ?? 0)) hiddenAt.pop()
    if (hiddenAt.length > 0) continue
    rows.push({ span, index })
    if (folded.includes(span.spanId)) hiddenAt.push(span.depth)
  }
  return rows
}

/** The deepest level the tree indents for: past it a span keeps the same offset, so a phone never runs out of room. */
const maxIndentLevel = 8

/** A span's offset from the tree's left edge, in px: 8 a level, which is what fits a 390 px phone. */
const indentOf = (depth: number): number => Math.min(depth, maxIndentLevel) * 8

/** How many spans `tree[index]` holds directly: the readout on its fold. */
const childCountAt = (tree: ReadonlyArray<TraceSpan>, index: number): number => {
  const depth = tree[index]?.depth ?? 0
  let count = 0
  for (let at = index + 1; at < tree.length; at += 1) {
    const candidate = tree[at]
    if (candidate === undefined || candidate.depth <= depth) break
    if (candidate.depth === depth + 1) count += 1
  }
  return count
}

/**
 * The slowest chain from the root down, one span per level: the branch a person opens a trace to read. `traces.get`
 * answers a depth-first list with each span's `depth`, so the chain is found by walking it, never by trusting ids.
 */
const slowestPath = (tree: ReadonlyArray<TraceSpan>): ReadonlyArray<string> => {
  const first = tree[0]
  if (first === undefined) return []
  const top = Math.min(...tree.map(span => span.depth))
  let root = tree.findIndex(span => span.depth === top)
  for (const [index, span] of tree.entries()) {
    if (span.depth === top && span.durationMs > (tree[root]?.durationMs ?? 0)) root = index
  }
  const path: Array<string> = []
  let at = root
  while (at !== -1) {
    const span = tree[at]
    if (span === undefined) break
    path.push(span.spanId)
    let slowest = -1
    for (let index = at + 1; index < tree.length; index += 1) {
      const candidate = tree[index]
      if (candidate === undefined || candidate.depth <= span.depth) break
      if (candidate.depth === span.depth + 1 && candidate.durationMs > (tree[slowest]?.durationMs ?? -1)) slowest = index
    }
    at = slowest
  }
  return path
}

/**
 * The spans one click folds away: every span holding several spans off the slowest path, so a six-level trace becomes the
 * branch a person opened it to read. A trace arrives with every span drawn — a fold never hides a call on its own — and
 * a span holding one span is left out, because hiding a single row buys nothing.
 */
const slowestBranches = (tree: ReadonlyArray<TraceSpan>): ReadonlyArray<string> => {
  const open = slowestPath(tree)
  return tree.flatMap((span, index) => (childCountAt(tree, index) > 1 && !open.includes(span.spanId) ? [span.spanId] : []))
}

/** Whether every branch off the slowest path is already folded: the one state where the control opens them again. */
const branchesFolded = (tree: ReadonlyArray<TraceSpan>, folded: ReadonlyArray<string>): boolean => {
  const branches = slowestBranches(tree)
  return branches.length > 0 && branches.every(spanId => folded.includes(spanId))
}

/** What a trace is grouped and filtered by: the operation it started from, else its root span's name (`policies check`). */
const operationOf = (trace: TraceSummary) => (trace.operationId === null || trace.operationId === '' ? trace.name : trace.operationId)

/** The operations the list can be narrowed to: the ones its traces came from, and whichever the URL already names. */
const operationChoices = (traces: ReadonlyArray<TraceSummary>, chosen: string): ReadonlyArray<string> => {
  const found = new Set(traces.map(operationOf))
  const sorted = [...found].sort()
  return chosen !== '' && !found.has(chosen) ? [chosen, ...sorted] : sorted
}

/** The traces the status and operation filters draw. */
const filteredTraces = (traces: ReadonlyArray<TraceSummary>, status: TraceStatus, operation: string): ReadonlyArray<TraceSummary> =>
  traces.filter(trace => (status === 'all' || trace.errors > 0) && (operation === '' || operationOf(trace) === operation))

/**
 * A root span's name as a kind and a name: `op ui.contributions` reads `op` then `ui.contributions`, `policies check`
 * reads `policies` then `check`; a name of one word has no kind.
 */
const kindAndName = (name: string): { readonly kind: string; readonly name: string } => {
  const space = name.indexOf(' ')
  return space <= 0 ? { kind: '', name } : { kind: name.slice(0, space), name: name.slice(space + 1) }
}

/** A duration a person reads at a glance: `0.4 ms`, `12 ms`, `1.27 s`. */
const duration = (value: number) => (value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${ms(value)} ms`)

/** One row of the By operation view: the operation, how often it ran, its typical (median) and slowest run, its failures. */
interface TraceGroupRow {
  readonly operation: string
  readonly sample: TraceSummary
  readonly count: number
  readonly typical: number
  readonly slowest: number
  readonly failed: number
}

/** The traces grouped by operation, slowest first: repeats of one read become one row instead of fifty. */
const groupsOf = (traces: ReadonlyArray<TraceSummary>): ReadonlyArray<TraceGroupRow> => {
  const byOperation = new Map<string, Array<TraceSummary>>()
  for (const trace of traces) byOperation.set(operationOf(trace), [...(byOperation.get(operationOf(trace)) ?? []), trace])
  return [...byOperation.entries()]
    .flatMap(([operation, group]) => {
      const sample = group[0]
      if (sample === undefined) return []
      const durations = group.map(trace => trace.durationMs).toSorted((a, b) => a - b)
      return [
        {
          operation,
          sample,
          count: group.length,
          typical: durations[Math.floor((durations.length - 1) / 2)] ?? 0,
          slowest: durations.at(-1) ?? 0,
          failed: group.filter(trace => trace.errors > 0).length,
        },
      ]
    })
    .toSorted((a, b) => b.slowest - a.slowest)
}

/** The runs the list holds, newest first, each once: what the run picker offers. */
const runsOf = (traces: ReadonlyArray<TraceSummary>) => {
  const seen = new Set<string>()
  return traces.flatMap(trace => {
    if (trace.runId === null || seen.has(trace.runId)) return []
    seen.add(trace.runId)
    return [{ value: trace.runId, label: `${kindAndName(trace.name).name} · ${time(trace.startedAt)}` }]
  })
}

/**
 * The newest traces. Opening Settings alone stores about 50 traces of the page's own reads, so a window of 50 buried
 * the turn traced just before it.
 */
const listTraces = (client: Context.Service.Shape<typeof KernelClient>) =>
  client.invoke(tracesList, { limit: 200 }).pipe(
    Effect.map(result => TracesMessage.Loaded({ traces: result.traces })),
    Effect.catch(error => Effect.succeed(TracesMessage.Failed({ message: describeError(error) }))),
  )

export class LoadTraces extends Command.Service<LoadTraces>()('traces-island/LoadTraces', {
  args: {},
  success: TracesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => listTraces(client)
    }),
  )
}

export class OpenTrace extends Command.Service<OpenTrace>()('traces-island/OpenTrace', {
  args: { traceId: Schema.String },
  success: TracesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ traceId }: { readonly traceId: string }) =>
        client.invoke(tracesGet, { traceId }).pipe(
          Effect.map(trace => TracesMessage.ReceivedTrace({ trace })),
          Effect.catch(error => Effect.succeed(TracesMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

export class InspectRun extends Command.Service<InspectRun>()('traces-island/InspectRun', {
  args: { runId: Schema.String },
  success: TracesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ runId }: { readonly runId: string }) =>
        client.invoke(runsInspect, { runId }).pipe(
          Effect.map(inspection => TracesMessage.ReceivedInspection({ inspection })),
          Effect.catch(error => Effect.succeed(TracesMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * One journal entry as the inspector shows it: the base line plus what the run recorded beyond it — the attempt
 * count when there was more than one, the first line of a skip/timeout/error detail, and the child run it started.
 */
export const inspectionLine = (entry: InspectorEvent) => {
  const base = `${entry.offset} ${entry.kind} ${entry.name} — ${entry.status}${entry.duration === null ? '' : ` (${entry.duration})`}`
  const attempts = entry.attempts > 1 ? ` ×${entry.attempts}` : ''
  const detail = entry.detail === null || entry.detail === '' ? '' : ` · ${entry.detail.split('\n')[0]}`
  const child = entry.childRunId === null || entry.childRunId === undefined ? '' : ` → ${entry.childRunId}`
  return `${base}${attempts}${detail}${child}`
}

/**
 * The list's columns (dshfiles' trace list): started, kind and name, the duration bar, spans, failures. They measure the
 * list, not the window: in a narrow Settings column, a docked half or a phone the name, the duration and the failures stay.
 */
const columns = {
  gridTemplateColumns: '5.5rem minmax(0, 1fr) minmax(8rem, 14rem) 3.5rem 3.5rem',
  '@container (inline-size < 40rem)': { gridTemplateColumns: 'minmax(0, 1fr) 4.5rem 2.5rem' },
} as const
/** By operation: runs, the operation, typical · slowest with its bar, failures; narrow keeps the last three. */
const groupColumns = {
  gridTemplateColumns: '4.5rem minmax(0, 1fr) minmax(10rem, 16rem) 4.5rem',
  '@container (inline-size < 40rem)': { gridTemplateColumns: 'minmax(0, 1fr) 6.5rem 3rem' },
} as const

const styles = {
  tableWrap: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, containerType: 'inline-size' }),
  table: css.class({
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    overflow: 'hidden',
  }),
  head: css.class(columns, {
    display: 'grid',
    alignItems: 'center',
    columnGap: 1.5,
    minHeight: '32px',
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg-muted',
    color: 'fg-subtle',
    fontSize: 'xs',
  }),
  row: css.class(columns, {
    display: 'grid',
    alignItems: 'center',
    columnGap: 1.5,
    width: '100%',
    minHeight: '36px',
    paddingBlock: 0.5,
    paddingInline: 1.5,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
    phone: { minHeight: 'tap' },
  }),
  item: css.class({ '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' } }),
  grouped: css.class(groupColumns),
  /** A column a narrow list has no room for. */
  wideOnly: css.class({ '@container (inline-size < 40rem)': { display: 'none' } }),
  end: css.class({ textAlign: 'right' }),
  rootCell: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  kind: css.class({
    flex: 'none',
    paddingInline: 0.5,
    borderRadius: 'xs',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
  }),
  durationCell: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  durationTrack: css.class({
    flex: '1 1 auto',
    height: '6px',
    borderRadius: 'full',
    backgroundColor: 'bg-muted',
    '@container (inline-size < 40rem)': { display: 'none' },
  }),
  durationFill: css.class({
    height: '100%',
    minWidth: '2px',
    borderRadius: 'full',
    backgroundColor: 'accent',
    '&[data-status="error"]': { backgroundColor: 'danger' },
  }),
  durationText: css.class({ flex: '1 0 auto', minWidth: '4rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontSize: 'xs' }),
  errors: css.class({
    display: 'inline-flex',
    justifyContent: 'center',
    minWidth: '20px',
    paddingInline: 0.5,
    borderRadius: 'xs',
    backgroundColor: 'danger',
    color: 'bg-raised',
    fontSize: 'xs',
    fontWeight: 'medium',
  }),
  zero: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  groupMeta: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  picker: css.class({ display: 'flex', minWidth: '10rem', maxWidth: '16rem', flex: '1 1 10rem' }),
  name: css.class({ fontFamily: 'mono', fontSize: 'sm' }),
  meta: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', minWidth: 0 }),
  failed: css.class({ color: 'danger-ink' }),
  heading: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  bar: css.class({ display: 'flex', gap: 1, alignItems: 'end', flexWrap: 'wrap' }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: 1, minWidth: '12rem', fontSize: 'xs', color: 'fg-muted' }),
  input: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontFamily: 'mono',
    fontSize: 'sm',
    _focus: { borderColor: 'border-strong' },
    phone: { minHeight: 'tap' },
  }),
  waterfall: css.class({ margin: 0, padding: 0, listStyle: 'none', fontSize: 'sm' }),
  span: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1.2fr) minmax(0, 1fr) 4.5rem',
    alignItems: 'center',
    columnGap: 1,
    minHeight: '26px',
    phone: { gridTemplateColumns: 'minmax(0, 1fr) 4.5rem' },
  }),
  /** A span's name cell: the tree's indent and its fold, then the name it can truncate. */
  nameCell: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }),
  /** The fold of a span that holds others: a caret and how many, which is all a collapsed span shows of its subtree. */
  fold: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    minHeight: '20px',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    '&::before': { content: '"▸"', marginRight: 0.25 },
    '&[aria-expanded="true"]::before': { content: '"▾"' },
    _hover: { backgroundColor: 'bg-muted' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { minHeight: 'tap' },
  }),
  track: css.class({ position: 'relative', height: '10px', borderRadius: 'full', backgroundColor: 'bg-muted', phone: { display: 'none' } }),
  fill: css.class({
    position: 'absolute',
    insetBlock: 0,
    minWidth: '2px',
    borderRadius: 'full',
    backgroundColor: 'accent',
    '&[data-status="error"]': { backgroundColor: 'danger' },
  }),
  ms: css.class({ textAlign: 'right', color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  lines: css.class({ margin: 0, paddingLeft: 2, fontSize: 'sm', '& li + li': { marginTop: 0.5 } }),
}

const TracesDef = Html.component({
  name: 'Traces',
  model: Schema.Struct({
    available: Schema.Literals(['loading', 'on']),
    traces: Schema.Array(TraceSummary),
    /** The open trace's span tree, or the run inspection; one detail at a time. */
    selected: Schema.NullOr(TraceDetail),
    inspection: Schema.NullOr(RunInspection),
    busy: Schema.Boolean,
    error: Schema.String,
    /** The list's filters: the address bar's, so a reload and Back draw the list a link names. */
    status: TraceStatus,
    operation: Schema.String,
    group: TraceGroup,
    /** The span ids whose children are rolled up: nothing on arrival, the branches off the slowest path on one click. */
    folded: Schema.Array(Schema.String),
  }),
  message: TracesMessage,
  events: TracesEvents,
})

const spans = (count: number) => TextKit.plural({ count: count, one: 'span' })

const ms = (value: number) => (value < 10 ? value.toFixed(1) : String(Math.round(value)))

const time = (epoch: number) => new Date(epoch).toISOString().slice(11, 19)

/** A root's kind chip and its name, the name truncating first. */
const rootCell = TracesDef.fragment((h, options: { readonly name: string; readonly marker: string }) => {
  const split = kindAndName(options.name)
  return h.span
    .class(styles.rootCell)
    .attr('data-tip', options.name)
    .children(
      split.kind !== '' && h.span.class(styles.kind).attr('data-trace-kind', options.marker).children(split.kind),
      h.span.class(classes(styles.name, truncate)).attr('data-trace-name', options.marker).children(split.name),
    )
})

/** A duration on the list's axis: a bar as long as its share of the slowest, then the number. */
const durationCell = TracesDef.fragment((h, options: { readonly value: number; readonly longest: number; readonly failed: boolean; readonly marker: string }) =>
  h.span.class(styles.durationCell).children(
    h.span
      .class(styles.durationTrack)
      .attr('aria-hidden', 'true')
      .children(
        h.span
          .class(styles.durationFill)
          .attr('data-trace-bar', options.marker)
          .attr('data-status', options.failed ? 'error' : 'ok')
          .style({ width: `${Math.max(2, Math.round((options.value / Math.max(options.longest, 1)) * 100))}%` }),
      ),
    h.span.class(styles.durationText).attr('data-trace-duration', options.marker).children(duration(options.value)),
  ),
)

const errorsCell = TracesDef.fragment((h, options: { readonly count: number; readonly marker: string }) =>
  h.span
    .class(styles.end)
    .children(
      options.count === 0
        ? h.span.class(styles.zero).children('0')
        : h.span.class(styles.errors).attr('data-trace-errors', options.marker).children(String(options.count)),
    ),
)

const tableHead = TracesDef.fragment((h, grouped: boolean) =>
  h.div
    .attr('aria-hidden', 'true')
    .class(classes(styles.head, grouped && styles.grouped))
    .children(
      h.span.class(styles.wideOnly).children(grouped ? 'Runs' : 'Started'),
      h.span.children('Operation'),
      h.span.children(grouped ? 'Typical / slowest' : 'Duration'),
      !grouped && h.span.class(classes(styles.wideOnly, styles.end)).children('Spans'),
      h.span.class(styles.end).children('Failed'),
    ),
)

const traceRow = TracesDef.fragment((h, trace: TraceSummary, longest: number) =>
  h.li
    .key(trace.traceId)
    .class(styles.item)
    .children(
      h.button
        .attr('type', 'button')
        .class(styles.row)
        .attr('data-trace', trace.traceId)
        .attr('data-run', trace.runId ?? '')
        .attr('aria-label', `${trace.name}, ${duration(trace.durationMs)}${trace.errors === 0 ? '' : `, ${trace.errors} failed`}`)
        .on('click', () => TracesMessage.Opened({ traceId: trace.traceId }))
        .children(
          h.span.class(classes(styles.meta, styles.wideOnly)).children(time(trace.startedAt)),
          rootCell(h, { name: trace.name, marker: trace.traceId }),
          durationCell(h, { value: trace.durationMs, longest, failed: trace.errors > 0, marker: trace.traceId }),
          h.span.class(classes(styles.meta, styles.wideOnly, styles.end)).children(String(trace.spans)),
          errorsCell(h, { count: trace.errors, marker: trace.traceId }),
        ),
    ),
)

/** One operation of the By operation view: its runs summed up; a click lists them. */
const groupRow = TracesDef.fragment((h, group: TraceGroupRow, longest: number) =>
  h.li
    .key(group.operation)
    .class(styles.item)
    .children(
      h.button
        .attr('type', 'button')
        .class(classes(styles.row, styles.grouped))
        .attr('data-trace-group', group.operation)
        .attr('aria-label', `${group.operation}: ${group.count} traces, slowest ${duration(group.slowest)}`)
        .on('click', () => TracesMessage.ChoseGroupRow({ operation: group.operation }))
        .children(
          h.span.class(classes(styles.meta, styles.wideOnly)).children(TextKit.plural({ count: group.count, one: 'trace' })),
          rootCell(h, { name: group.sample.name, marker: group.operation }),
          h.span.class(styles.durationCell).children(
            h.span
              .class(styles.durationTrack)
              .attr('aria-hidden', 'true')
              .children(h.span.class(styles.durationFill).style({ width: `${Math.max(2, Math.round((group.slowest / Math.max(longest, 1)) * 100))}%` })),
            h.span.class(styles.groupMeta).children(`${duration(group.typical)} / ${duration(group.slowest)}`),
          ),
          group.failed === 0
            ? h.span.class(classes(styles.zero, styles.end)).children('0')
            : h.span.class(styles.end).children(h.span.class(styles.errors).children(String(group.failed))),
        ),
    ),
)

/** One row per span: a fold, the indented name, a bar placed on the trace's time axis, the duration flush right. */
const waterfall = TracesDef.fragment(
  (
    h,
    options: {
      readonly id: string
      readonly tree: ReadonlyArray<TraceSpan>
      readonly total: number
      readonly folded: ReadonlyArray<string>
    },
  ) => {
    const total = Math.max(options.total, 0.001)
    return h.ul
      .attr('id', options.id)
      .class(styles.waterfall)
      .children(
        ...visibleSpans(options.tree, options.folded).map(({ span, index }) => {
          const children = childCountAt(options.tree, index)
          const open = !options.folded.includes(span.spanId)
          return h.li
            .key(span.spanId)
            .class(styles.span)
            .attr('data-span', span.spanId)
            .attr('data-depth', `${span.depth}`)
            .attr('data-indent', `${indentOf(span.depth)}`)
            .attr('data-status', span.status)
            .children(
              h.span
                .class(styles.nameCell)
                .attr('data-span-cell', '')
                // The tree's indent is measured, not styled: 8 px a level, capped so a deep trace stays on a phone.
                .style({ paddingLeft: `${indentOf(span.depth)}px` })
                .children(
                  ...(children === 0
                    ? []
                    : [
                        h.button
                          .attr('type', 'button')
                          .class(styles.fold)
                          .attr('data-span-fold', span.spanId)
                          .attr('aria-expanded', open ? 'true' : 'false')
                          .attr('aria-label', `${open ? 'Fold' : 'Open'} ${span.name}: ${spans(children)} inside`)
                          .on('click', () => TracesMessage.ToggledFold({ spanId: span.spanId }))
                          .children(spans(children)),
                      ]),
                  h.span
                    .class(classes(styles.name, truncate, span.status === 'error' && styles.failed))
                    .attr('data-tip', span.name)
                    .attr('data-tip-when', 'cut')
                    .attr('data-span-name', '')
                    .children(span.name),
                ),
              h.span
                .class(styles.track)
                .attr('aria-hidden', 'true')
                .children(
                  h.span
                    .class(styles.fill)
                    .attr('data-status', span.status)
                    .style({
                      left: `${Math.min(100, (span.offsetMs / total) * 100)}%`,
                      width: `${Math.max(0, Math.min(100, (span.durationMs / total) * 100))}%`,
                    })
                    .children(),
                ),
              h.span
                .class(styles.ms)
                .attr('data-span-ms', '')
                .children(`${ms(span.durationMs)} ms`),
            )
        }),
      )
  },
)

/**
 * The list's toolbar, above it (Honeycomb's query bar, Jaeger's search): which traces, how they read, the operation, a run
 * to inspect picked from the runs the list holds, and Refresh. Status, view and operation are the address bar's.
 */
const filterBar = TracesDef.fragment(
  (
    h,
    options: {
      readonly status: TraceStatus
      readonly group: TraceGroup
      readonly operation: string
      readonly traces: ReadonlyArray<TraceSummary>
    },
  ) => {
    const runs = runsOf(options.traces)
    return h.div
      .attr('id', 'traces-filters')
      .class(panelClasses.toolbar)
      .children(
        PanelParts.segmented(h, {
          label: 'Show',
          value: options.status,
          options: [
            { value: 'all', label: 'All' },
            { value: 'error', label: 'Failed' },
          ],
          onPick: value => TracesMessage.ChoseStatus({ status: value === 'error' ? 'error' : 'all' }),
          marker: 'data-traces-status',
        }),
        PanelParts.segmented(h, {
          label: 'Show as',
          value: options.group,
          options: [
            { value: 'traces', label: 'Traces' },
            { value: 'operations', label: 'By operation' },
          ],
          onPick: value => TracesMessage.ChoseGroup({ group: value === 'operations' ? 'operations' : 'traces' }),
          marker: 'data-traces-group',
        }),
        h.div.class(styles.picker).children(
          SelectField(h, {
            key: 'traces-operation',
            props: {
              id: 'traces-operation',
              label: 'Operation',
              value: options.operation,
              placeholder: 'All operations',
              options: [
                { value: '', label: 'All operations' },
                ...operationChoices(options.traces, options.operation).map(operation => ({ value: operation, label: operation })),
              ],
              wide: true,
            },
            onEmit: { Changed: ({ value }) => TracesMessage.ChoseOperation({ operation: value }) },
          }),
        ),
        runs.length !== 0 &&
          h.div.class(styles.picker).children(
            SelectField(h, {
              key: 'traces-run',
              props: { id: 'traces-run', label: 'Inspect a run', value: '', placeholder: 'Inspect a run…', options: runs, wide: true },
              onEmit: { Changed: ({ value }) => TracesMessage.ChoseRun({ runId: value }) },
            }),
          ),
        Button(h, { props: { type: 'button' }, onPress: TracesMessage.Refresh() })
          .attr('id', 'traces-refresh')
          .class(buttonClasses.secondarySm)
          .children('Refresh'),
      )
  },
)

const traceDetail = TracesDef.fragment((h, options: { readonly trace: TraceDetail; readonly folded: ReadonlyArray<string> }) => {
  const trace = options.trace
  return h.div
    .attr('id', 'trace-detail')
    .class(styles.section)
    .children(
      h.div.class(styles.bar).children(
        h.h3.class(styles.heading).children(`${trace.name} · ${ms(trace.durationMs)} ms`),
        // A deep trace is one click from the branch it was opened for; a shallow one has nothing to fold.
        ...(slowestBranches(trace.tree).length === 0
          ? []
          : [
              Button(h, { props: { type: 'button' }, onPress: TracesMessage.ToggledFolds() })
                .attr('id', 'trace-fold-branches')
                .class(buttonClasses.secondarySm)
                .children(branchesFolded(trace.tree, options.folded) ? 'Open every span' : 'Fold branches'),
            ]),
        Button(h, { props: { type: 'button' }, onPress: TracesMessage.Closed() })
          .attr('id', 'trace-back')
          .class(buttonClasses.secondarySm)
          .children('Back'),
      ),
      h.p
        .class(styles.meta)
        .children(
          [spans(trace.spans), trace.errors === 0 ? '' : `${trace.errors} failed`, trace.planIdentity === null ? '' : `plan ${trace.planIdentity}`]
            .filter(part => part !== '')
            .join(' · '),
        ),
      trace.runId !== null &&
        Button(h, { props: { type: 'button' }, onPress: TracesMessage.ChoseRun({ runId: trace.runId }) })
          .attr('id', 'trace-inspect-run')
          .attr('data-tip', trace.runId)
          .class(buttonClasses.secondarySm)
          .children('Inspect its run'),
      waterfall(h, { id: 'trace-spans', tree: trace.tree, total: trace.durationMs, folded: options.folded }),
    )
})

const inspectionView = TracesDef.fragment((h, inspection: RunInspection) =>
  h.div
    .attr('id', 'run-inspection')
    .class(styles.section)
    .children(
      h.div.class(styles.bar).children(
        h.h3
          .class(styles.heading)
          .children(`${inspection.run.kind} · ${inspection.run.state}${inspection.duration === null ? '' : ` · ${inspection.duration}`}`),
        Button(h, { props: { type: 'button' }, onPress: TracesMessage.Closed() })
          .attr('id', 'inspection-back')
          .class(buttonClasses.secondarySm)
          .children('Back'),
      ),
      h.p.class(classes(styles.meta, truncate)).children(`run ${inspection.run.runId}${inspection.run.reason === null ? '' : ` · ${inspection.run.reason}`}`),
      h.h3.class(styles.heading).children('Timeline'),
      inspection.timeline.length === 0
        ? h.p.class(panelClasses.note).children('No journal entries.')
        : h.ol
            .attr('id', 'inspection-timeline')
            .class(styles.lines)
            .children(...inspection.timeline.map((entry, index) => h.li.key(`${index}`).children(inspectionLine(entry)))),
      h.h3.class(styles.heading).children('Spans'),
      ...(inspection.traces.length === 0
        ? [h.p.class(panelClasses.note).children('No stored trace touched this run: tracing was off while it ran.')]
        : inspection.traces.map((trace, index) => waterfall(h, { id: `inspection-spans-${index}`, tree: trace.tree, total: trace.durationMs, folded: [] }))),
      h.h3.class(styles.heading).children('Decisions'),
      inspection.decisions.length === 0
        ? h.p.class(panelClasses.note).children('No guard verdict recorded for these calls.')
        : h.ul
            .attr('id', 'inspection-decisions')
            .class(styles.lines)
            .children(
              ...inspection.decisions.map(entry =>
                h.li
                  .key(`${entry.sequence}`)
                  .children(
                    `${entry.verdict._tag} by ${entry.contribution} on ${entry.operationId}${'reason' in entry.verdict ? `: ${entry.verdict.reason}` : ''}`,
                  ),
              ),
            ),
      h.h3.class(styles.heading).children('Usage'),
      inspection.usage === null || inspection.usage.length === 0
        ? h.p.class(panelClasses.note).children('No usage recorded in the run thread.')
        : h.ul
            .attr('id', 'inspection-usage')
            .class(styles.lines)
            .children(
              ...inspection.usage.map(group =>
                h.li
                  .key(group.key ?? 'none')
                  .children(
                    `${group.key ?? 'unknown'} · ${group.calls} calls · ${group.inputTokens + group.outputTokens} tokens · $${(group.costMicros / 1_000_000).toFixed(4)}`,
                  ),
              ),
            ),
      ...inspection.missing.map(missing => h.p.class(panelClasses.note).children(`Not joined: ${missing}`)),
    ),
)

export const TracesNoDeps = TracesDef.make({
  // A link may name the trace it wants open, and the filters it wants the list narrowed to: both load with the list.
  init: $ =>
    $.set({
      available: 'loading',
      traces: [],
      selected: null,
      inspection: null,
      busy: false,
      error: '',
      status: 'all',
      operation: '',
      group: 'traces',
      folded: [],
    }).run(
      tracesUrl.load(values => TracesMessage.OpenedByUrl(values)),
      LoadTraces.make(),
    ),
  update: {
    Refresh: $ => $.evolve({ error: '' }).run(LoadTraces.make()),
    StartThread: $ => $.emit(TracesEvents.RunCommand({ command: 'thread.new', input: {} })),
    Loaded: ($, { traces }) => $.evolve({ available: 'on', traces, busy: false, error: '' }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    Opened: ($, { traceId }) => $.evolve({ busy: true, error: '' }).run(tracesUrl.save({ trace: traceId }, 'push'), OpenTrace.make({ traceId })),
    OpenedByUrl: ($, { trace, status, op, group }) =>
      trace === ''
        ? $.evolve({ selected: null, inspection: null, busy: false, status, operation: op, group, folded: [] })
        : $.evolve({ busy: true, error: '', status, operation: op, group }).run(OpenTrace.make({ traceId: trace })),
    // A default is no parameter at all, so a link carries only the narrowing.
    ChoseStatus: ($, { status }) => $.evolve({ status }).run(tracesUrl.save({ status })),
    ChoseOperation: ($, { operation }) => $.evolve({ operation }).run(tracesUrl.save({ op: operation })),
    ChoseGroup: ($, { group }) => $.evolve({ group }).run(tracesUrl.save({ group })),
    ChoseGroupRow: ($, { operation }) => $.evolve({ operation, group: 'traces' }).run(tracesUrl.save({ op: operation, group: 'traces' })),
    ChoseRun: ($, { runId }) => (runId === '' ? $ : $.evolve({ busy: true, error: '' }).run(InspectRun.make({ runId }))),
    ClearedFilters: $ => $.evolve({ status: 'all', operation: '' }).run(tracesUrl.save({ status: 'all', op: '' })),
    ToggledFold: ($, { spanId }) =>
      $.evolve({
        folded: $.model.folded.includes(spanId) ? $.model.folded.filter(id => id !== spanId) : [...$.model.folded, spanId],
      }),
    ToggledFolds: $ => {
      const tree = $.model.selected?.tree ?? []
      const branches = slowestBranches(tree)
      return $.evolve({ folded: branchesFolded(tree, $.model.folded) ? [] : branches })
    },
    ReceivedTrace: ($, { trace }) => $.evolve({ busy: false, selected: trace, inspection: null, folded: [] }),
    ReceivedInspection: ($, { inspection }) => $.evolve({ busy: false, inspection, selected: null }),
    Closed: $ => $.evolve({ selected: null, inspection: null }).run(tracesUrl.save({ trace: '' }), LoadTraces.make()),
  },
  subscriptions: () => [
    // A trace's waterfall is a place a link can name, so Back and Forward are that choice again.
    Subscription.make('traceUrl', tracesUrl.changes.pipe(Stream.map(values => TracesMessage.OpenedByUrl(values)))),
  ],
  view: (h, model) => {
    const filtered = filteredTraces(model.traces, model.status, model.operation)
    const unread = model.available === 'loading' && model.error !== '' && model.selected === null && model.inspection === null
    const body = (() => {
      if (model.selected !== null) return [traceDetail(h, { trace: model.selected, folded: model.folded })]
      if (model.inspection !== null) return [inspectionView(h, model.inspection)]
      const longest = Math.max(1, ...filtered.map(trace => trace.durationMs))
      // The list's one state: empty, filtered to nothing, grouped by operation, or one row per trace.
      const listBody = () => {
        // A failed first read waits for nothing and knows of no trace: it says why, and Retry reads again.
        if (unread)
          return PanelParts.failedRead(h, { title: 'Couldn’t read the traces. Nothing was removed.', reason: model.error, retry: TracesMessage.Refresh() })
        if (model.traces.length === 0)
          return h.div.attr('id', 'traces-empty-block').children(
            h.p
              .attr('id', 'traces-empty')
              .class(panelClasses.note)
              .children(model.available === 'loading' ? 'Loading traces…' : 'No stored traces yet: run something.'),
            // The list is empty: one thread is what puts a trace in it.
            ...(model.available === 'loading'
              ? []
              : [
                  Button(h, { props: { type: 'button' }, onPress: TracesMessage.StartThread() })
                    .attr('id', 'traces-start-thread')
                    .class(buttonClasses.primarySm)
                    .children('Start a thread'),
                ]),
          )
        if (filtered.length === 0)
          return h.div
            .attr('id', 'traces-no-match-block')
            .class(styles.bar)
            .children(
              h.p.attr('id', 'traces-no-match').class(panelClasses.note).children('No stored trace matches these filters.'),
              // A filter that matches nothing is one click from every trace: never a dead end.
              Button(h, { props: { type: 'button' }, onPress: TracesMessage.ClearedFilters() })
                .attr('id', 'traces-clear-filters')
                .class(buttonClasses.secondarySm)
                .children('Clear filters'),
            )
        if (model.group === 'operations')
          return h.div.class(styles.tableWrap).children(
            tableHead(h, true),
            h.ul
              .attr('id', 'traces-groups')
              .class(styles.table)
              .children(...groupsOf(filtered).map(group => groupRow(h, group, longest))),
          )
        return h.div.class(styles.tableWrap).children(
          tableHead(h, false),
          h.ul
            .attr('id', 'traces-list')
            .class(styles.table)
            .children(...filtered.map(trace => traceRow(h, trace, longest))),
        )
      }
      return [
        ...(model.traces.length === 0 ? [] : [filterBar(h, { status: model.status, group: model.group, operation: model.operation, traces: model.traces })]),
        listBody(),
      ]
    })()
    return h.section
      .attr('id', 'traces')
      .attr('data-panel-page', '')
      .class(panelClasses.page)
      .children(
        PanelParts.header(h, { title: 'Traces', subtitle: 'Spans of turns, tool calls and operations, newest first.' }),
        ...body,
        model.error === '' || unread
          ? h.p.attr('id', 'traces-error')
          : h.p.attrs({ id: 'traces-error', role: 'alert' }).class(panelClasses.error).children(model.error),
      )
  },
})

/** Traces on Effect UI: its Commands read and inspect through the page's connection, provided by the island at mount. */
export const Traces = TracesNoDeps.pipe(Component.provide([LoadTraces.layer, OpenTrace.layer, InspectRun.layer]))

export default { component: Traces, events: TracesEvents } satisfies IslandModule
