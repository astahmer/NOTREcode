import { Command, Component, Mount, Subscription, UiSchema, type View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { meterBar } from '@notrecode/web-plugin/meter-bar'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { PanelDrawn } from '@notrecode/web-plugin/panel-drawn'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Duration, Effect, Ref, Schema, Stream } from 'effect'
import {
  HostMetrics,
  HostLimitStatus,
  type HostOwner,
  HostProcess,
  type HostSample,
  hostEndSurplus,
  hostKill,
  hostLimits,
  hostMetrics,
  hostProcesses,
  type OwnerKind,
  ProcessScope,
  ProcessSort,
  HostTarget,
  hostTargets,
  hostWatch,
} from '../contracts.ts'
import { HostWatchFeed, type WholeReading } from '../watch-feed.ts'
import { HostFormat } from './format.ts'

/**
 * The Machine panel (owner round 28 item 6; `plugins/host-monitor/README.md`). Stats' and btop's summary on
 * top — CPU, Memory, Load, Disk and Network, each a current value over its history — then what notrecode causes on the
 * machine, one row per owner, then htop's and Activity Monitor's process table: sortable columns, one filter field, a
 * notrecode / All scope, and End on the rows notrecode owns, asked once on the row as btop does. While open, drawn
 * and not paused it follows `machine.watch`, which pushes a reading every two seconds (every ten once the page went untouched
 * for 30 s); the history is the server's, so a reopened panel keeps its charts.
 *
 * Grafana's instance picker and Netdata's node filter put the machine in the header: this one, the paired hosts
 * (read through `peers.call`) and the fleet workers (read through the fleet coordinator). The pick is in the URL, so a
 * link opens the machine it names.
 */

/** The feed's pace, and its slower one once nobody has touched the page for `idleAfter`: the charts still move, at a fifth of the readings. */
const pace = { every: '2 seconds', idleEvery: '10 seconds', idleAfter: '30 seconds' } as const
/** A feed of this machine that failed is followed again after this wait; another machine's waits for Retry. */
const followAgainAfter = '10 seconds'
const rowLimit = 200
/** Owners listed under "NOTREcode on this machine"; the table's filter reaches the rest. */
const ownerRows = 20

/** The machine the panel reads, as the URL names it: '' this one, a paired host's resource, or `worker:<id>`. */
const urlFields = { host: Schema.String, scope: Schema.Union([Schema.Literal(''), ProcessScope]), sort: ProcessSort, query: Schema.String }
export const hostUrl = PanelUrl.make({
  plugin: 'host-monitor',
  fields: urlFields,
  defaults: { host: '', scope: '', sort: 'cpu', query: '' },
})

const workerKey = (id: string) => `worker:${id}`

const keyOf = (target: HostTarget): string => {
  if (target._tag === 'Local') return ''
  if (target._tag === 'Paired') return target.host
  return workerKey(target.id)
}

/** The URL key a read carries: null for this machine. */
const hostOf = (key: string): string | null => (key === '' ? null : key)

/** What machine.metrics and machine.processes take for a key: nothing for this machine, a paired host's resource, a worker's id. */
const machineOf = (key: string | null) => (key === null ? {} : key.startsWith('worker:') ? { worker: key.slice('worker:'.length) } : { host: key })

export const HostMessage = UiSchema.TaggedEnum({
  ReadUrl: urlFields,
  TargetsLoaded: { targets: Schema.Array(HostTarget) },
  PickedHost: { value: Schema.String },
  Retried: {},
  Loaded: { metrics: HostMetrics, processes: Schema.Array(HostProcess), matched: Schema.Int, scope: ProcessScope, limits: Schema.Array(HostLimitStatus) },
  Failed: { message: Schema.String },
  AccessChanged: {},
  PickedScope: { value: Schema.String },
  PickedSort: { value: ProcessSort },
  Typed: { value: Schema.String },
  ClickedOwner: { label: Schema.String },
  OpenedThread: { thread: Schema.String },
  ClickedPause: {},
  Drawn: { drawn: Schema.Boolean },
  ClickedEnd: { pid: Schema.Int },
  CancelledEnd: {},
  ConfirmedEnd: { pid: Schema.Int },
  Ended: { pid: Schema.Int, name: Schema.String },
  EndRefused: { message: Schema.String },
  ClickedEndSurplus: { command: Schema.String },
  EndedSurplus: { ended: Schema.Int, skipped: Schema.Int },
  SurplusRefused: { message: Schema.String },
})
type HostMessage = typeof HostMessage.Type

/** `scope: null` asks for the setting's scope (`host-monitor.processScope`): the answer says which it was. */
const ViewInput = Schema.Struct({ host: Schema.NullOr(Schema.String), scope: Schema.NullOr(ProcessScope), sort: ProcessSort, query: Schema.String })
type ViewInput = typeof ViewInput.Type

/** The table's ask: a scope only once the person picked one, else the setting's; a host only when it is not this one. */
const processesAsk = (input: ViewInput) => {
  const ask = { sort: input.sort, query: input.query, limit: rowLimit }
  const scoped = input.scope === null ? ask : { ...ask, scope: input.scope }
  return { ...scoped, ...machineOf(input.host) }
}

const loadedOf = ({ metrics, listed, limits }: WholeReading) =>
  HostMessage.Loaded({ metrics, processes: listed.processes, matched: listed.matched, scope: listed.scope, limits })

/** One reading at once: the machine and the processes, read together so the table and the tiles never disagree on the moment. */
const read = (client: KernelClient['Service'], input: ViewInput) =>
  Effect.all(
    [
      client.invoke(hostMetrics, machineOf(input.host)),
      client.invoke(hostProcesses, processesAsk(input)),
      // The limits count processes, so they fail when the process table is unread; the metrics already say why, and the
      // rest of the page still shows.
      input.host === null ? client.invoke(hostLimits, {}).pipe(Effect.orElseSucceed(() => ({ limits: [] }))) : Effect.succeed({ limits: [] }),
    ],
    { concurrency: 'unbounded' },
  ).pipe(
    Effect.match({
      onSuccess: ([metrics, listed, { limits }]) => loadedOf({ metrics, listed, limits }),
      onFailure: error => HostMessage.Failed({ message: describeError(error) }),
    }),
  )

export class LoadHost extends Command.Service<LoadHost>()('host-monitor/LoadHost', {
  args: ViewInput.fields,
  success: HostMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: ViewInput) => read(client, input)
    }),
  )
}

/** The machines the header offers; a failed read offers this one only, which is always there. */
export class LoadTargets extends Command.Service<LoadTargets>()('host-monitor/LoadTargets', { args: {}, success: HostMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(hostTargets, {}).pipe(
          Effect.match({
            onSuccess: answer => HostMessage.TargetsLoaded({ targets: answer.targets }),
            onFailure: () => HostMessage.TargetsLoaded({ targets: [{ _tag: 'Local', name: 'This machine' }] }),
          }),
        )
    }),
  )
}

/** `machine.kill`: the server checks the owner again and refuses anything notrecode did not start. */
export class EndProcess extends Command.Service<EndProcess>()('host-monitor/EndProcess', {
  args: { pid: Schema.Int },
  success: HostMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ pid }: { readonly pid: number }) =>
        client.invoke(hostKill, { pid, confirm: true }).pipe(
          Effect.match({
            onSuccess: ended => HostMessage.Ended({ pid: ended.pid, name: ended.name }),
            onFailure: error => HostMessage.EndRefused({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `machine.endSurplus`: ends the surplus of one spawn limit; the server re-reads ownership and refuses what it does not own. */
export class EndSurplus extends Command.Service<EndSurplus>()('host-monitor/EndSurplus', {
  args: { command: Schema.String },
  success: HostMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ command }: { readonly command: string }) =>
        client.invoke(hostEndSurplus, { command, confirm: true }).pipe(
          Effect.match({
            onSuccess: ended => HostMessage.EndedSurplus({ ended: ended.ended.length, skipped: ended.skipped.length }),
            onFailure: error => HostMessage.SurplusRefused({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const HostModel = Schema.Struct({
  /** The machine read, as `hostUrl` keys it. */
  target: Schema.String,
  /** What the header offers; null until `machine.targets` answers. */
  targets: Schema.NullOr(Schema.Array(HostTarget)),
  metrics: Schema.NullOr(HostMetrics),
  processes: Schema.Array(HostProcess),
  /** Configured spawn limits against this machine; empty when none are configured or another machine is read. */
  limits: Schema.Array(HostLimitStatus),
  matched: Schema.Int,
  error: Schema.Union([Schema.String, Schema.TaggedStruct('AccessChanged', {})]),
  notice: Schema.String,
  /** An omitted scope follows the setting even after a reading reports its effective value. */
  urlScope: urlFields.scope,
  /** Null until the first answer says which scope the setting picked. */
  scope: Schema.NullOr(ProcessScope),
  sort: ProcessSort,
  query: Schema.String,
  paused: Schema.Boolean,
  /** False while the panel waits behind a tab or is folded away: its view stays, its feed ends. */
  drawn: Schema.Boolean,
  /** The pid whose End is being asked about on its row; 0 when none. */
  confirming: Schema.Int,
  busy: Schema.Boolean,
})
type HostModel = typeof HostModel.Type

const HostDef = Html.component({ name: 'Host', model: HostModel, message: HostMessage, events: IslandEvents })

/** htop's TIME+: `1:02:03` past an hour, `2:03.4` under it. */
const cpuTime = (ms: number): string => {
  const seconds = ms / 1000
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(Math.floor(rest)).padStart(2, '0')}`
    : `${minutes}:${rest.toFixed(1).padStart(4, '0')}`
}

const ownerWords = {
  server: 'Server',
  supervisor: 'Supervisor',
  supervised: 'Process',
  harness: 'Agent CLI',
  helper: 'Helper',
  test: 'Tests',
  worker: 'Worker',
  notre: 'NOTREcode',
  child: 'Server child',
} satisfies Record<OwnerKind, string>

/** notrecode itself in the accent, an agent CLI as success, a test run as a warning, the rest quiet. */
const ownerTones = {
  server: panelClasses.chipAccent,
  supervisor: panelClasses.chipAccent,
  notre: panelClasses.chipAccent,
  harness: panelClasses.chipSuccess,
  helper: panelClasses.chip,
  test: panelClasses.chipWarning,
  supervised: panelClasses.chip,
  worker: panelClasses.chip,
  child: panelClasses.chip,
} satisfies Record<OwnerKind, string>

const styles = {
  tiles: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(168px, 100%), 1fr))',
    gap: 1.5,
    margin: 0,
    padding: 0,
    listStyle: 'none',
    phone: { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 1 },
  }),
  tile: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    minWidth: 0,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    phone: { padding: 1.25 },
  }),
  // On a phone the label sits over the value, as Stats' cards stack them, so a rate never wraps inside its tile.
  tileHead: css.class({
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 1,
    minWidth: 0,
    phone: { flexDirection: 'column', alignItems: 'flex-start', gap: 0.25 },
  }),
  tileLabel: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  tileValue: css.class({
    margin: 0,
    fontSize: 'xl',
    fontWeight: 'semibold',
    fontVariantNumeric: 'tabular-nums',
    lineHeight: 'snug',
    color: 'fg',
    whiteSpace: 'nowrap',
    phone: { fontSize: 'lg' },
  }),
  // Five tiles on a two-column phone grid: the last one, Network, takes the whole row.
  tileWide: css.class({ phone: { gridColumn: '1 / -1' } }),
  tileDetail: css.class({
    margin: 0,
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  chart: css.class({
    display: 'flex',
    alignItems: 'flex-end',
    gap: 'px',
    height: '40px',
    minWidth: 0,
    overflow: 'hidden',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  // The download half grows up from the middle line and the upload half down from it, as Stats draws its network.
  chartMirror: css.class({ display: 'flex', flexDirection: 'column', height: '40px', minWidth: 0 }),
  chartHalf: css.class({ display: 'flex', gap: 'px', flex: '1 1 0', minWidth: 0, overflow: 'hidden' }),
  chartUp: css.class({ alignItems: 'flex-end', borderBottomWidth: '1px', borderBottomStyle: 'solid', borderBottomColor: 'border' }),
  chartDown: css.class({ alignItems: 'flex-start' }),
  bar: css.class({ flex: '1 1 0', minWidth: 0, borderTopLeftRadius: 'px', borderTopRightRadius: 'px', backgroundColor: 'accent' }),
  barNotrecode: css.class({ backgroundColor: 'success' }),
  barSent: css.class({
    backgroundColor: 'warning',
    borderTopLeftRadius: 0,
    borderTopRightRadius: 0,
    borderBottomLeftRadius: 'px',
    borderBottomRightRadius: 'px',
  }),
  meter: css.class({ display: 'flex', height: '6px', borderRadius: 'xs', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  meterNotrecode: css.class({ height: '100%', backgroundColor: 'success' }),
  legend: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1.5, color: 'fg-subtle', fontSize: 'xs' }),
  swatch: css.class({ display: 'inline-block', width: '8px', height: '8px', marginRight: 0.5, borderRadius: 'px' }),
  swatchMachine: css.class({ backgroundColor: 'accent' }),
  swatchNotrecode: css.class({ backgroundColor: 'success' }),
  swatchSent: css.class({ backgroundColor: 'warning' }),
  table: css.class({
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    overflow: 'hidden',
  }),
  // Name, owner, CPU, memory, CPU time, PID, End: htop's order, the owner where htop puts USER.
  grid: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 168px) 64px 80px 80px 64px 64px',
    alignItems: 'center',
    columnGap: 1.5,
    minHeight: '36px',
    paddingInline: 1.5,
    paneNarrow: { gridTemplateColumns: 'minmax(0, 1fr) 56px 72px 56px' },
    // Too tight for a readable name beside the numbers: the name takes its own line, the numbers the next one.
    paneTight: { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', '& > :first-child': { gridColumn: '1 / -1' } },
    phone: { gridTemplateColumns: 'minmax(0, 1fr) 56px 72px 56px', paddingInline: 1.25, minHeight: '52px' },
  }),
  head: css.class({ backgroundColor: 'bg-muted', color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium', minHeight: '32px' }),
  sortButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    '&[aria-pressed="true"]': { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px', borderRadius: 'xs' },
  }),
  number: css.class({ justifySelf: 'end', textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontSize: 'sm', color: 'fg-muted' }),
  row: css.class({
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    fontSize: 'sm',
    _hover: { backgroundColor: 'bg-hover' },
  }),
  name: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, paddingBlock: 0.75 }),
  nameText: css.class({ color: 'fg', fontWeight: 'medium' }),
  command: css.class({ color: 'fg-subtle', fontSize: 'xs', fontFamily: 'mono' }),
  // The owner, CPU time and PID columns move under the name on a narrow pane and a phone.
  wide: css.class({ paneNarrow: { display: 'none' }, phone: { display: 'none' } }),
  narrowOnly: css.class({ display: 'none', paneNarrow: { display: 'flex' }, phone: { display: 'flex' } }),
  narrowMeta: css.class({ flexWrap: 'wrap', alignItems: 'center', gap: 0.75, color: 'fg-subtle', fontSize: 'xs' }),
  leftAlone: css.class({ paddingInline: 1.5, paddingBottom: 1, color: 'fg-subtle', fontSize: 'xs', overflowWrap: 'anywhere' }),
  confirm: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'danger-subtle',
    color: 'danger-ink',
    fontSize: 'sm',
  }),
  confirmText: css.class({ marginRight: 'auto', minWidth: 0, overflowWrap: 'anywhere' }),
  usageRow: css.class({
    boxSizing: 'border-box',
    display: 'grid',
    gridTemplateColumns: '112px minmax(0, 1fr) 64px 80px 40px',
    alignItems: 'center',
    columnGap: 1.5,
    width: '100%',
    minHeight: '36px',
    paddingInline: 1.5,
    border: 0,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    '&:first-child': { borderTopWidth: 0 },
    paneNarrow: { gridTemplateColumns: '96px minmax(0, 1fr) 56px 72px', paddingInline: 1.25 },
    phone: { gridTemplateColumns: '96px minmax(0, 1fr) 56px 72px', minHeight: 'tap', paddingInline: 1.25 },
  }),
  ownerRow: css.class({
    backgroundColor: 'transparent',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  /** Activity Monitor's and btop's footer: the column sums, on the table head's muted ground. */
  totalRow: css.class({ backgroundColor: 'bg-muted', fontWeight: 'medium' }),
  totalLabel: css.class({ gridColumn: 'span 2' }),
  totalNumber: css.class({ justifySelf: 'end', textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontSize: 'sm', color: 'fg' }),
  ownerCount: css.class({ paneNarrow: { display: 'none' }, phone: { display: 'none' } }),
  /** A thread row is named by its title alone: no owner chip column. */
  threadRow: css.class({
    gridTemplateColumns: 'minmax(0, 1fr) 64px 80px 40px',
    paneNarrow: { gridTemplateColumns: 'minmax(0, 1fr) 56px 72px' },
    phone: { gridTemplateColumns: 'minmax(0, 1fr) 56px 72px' },
  }),
  /** A By thread line: the row that filters the processes, and beside it the button that opens the thread in a tab. */
  threadLine: css.class({
    display: 'flex',
    alignItems: 'center',
    paddingRight: 0.75,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    '&:first-child': { borderTopWidth: 0 },
  }),
  threadLineRow: css.class({ flex: 1, minWidth: 0, borderTopWidth: 0 }),
  /** A line naming no thread keeps the button's room, so its numbers stay under the other lines'. */
  openSlot: css.class({ visibility: 'hidden' }),
  summary: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75 }),
  surplus: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'warning-subtle',
    color: 'warning-ink',
    overflow: 'hidden',
  }),
  surplusRow: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 1,
    minHeight: '36px',
    paddingBlock: 1,
    paddingInline: 1.5,
    fontSize: 'sm',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    phone: { minHeight: 'tap', paddingInline: 1.25 },
  }),
  surplusText: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
}

/** At most this many history points: one bar each, two seconds apart. */
const chartPoints = 60

/** Bars for one series, scaled to `max`; a missing point is an empty slot, never a zero claim. */
const bars = (h: Html.H<HostMessage>, options: { readonly values: ReadonlyArray<number | null>; readonly max: number; readonly tone?: string }) => {
  // A fixed window, newest at the right edge, as btop and Stats scroll their graphs: a young history fills from the right.
  const recent = options.values.slice(-chartPoints)
  const window: ReadonlyArray<number | null> = [...Array.from({ length: chartPoints - recent.length }, () => null), ...recent]
  return window.map((value, index) =>
    h.span
      .key(String(index))
      .class(classes(styles.bar, options.tone ?? false))
      .style({ height: `${value === null || options.max <= 0 ? 0 : Math.max(2, Math.min(100, (value / options.max) * 100))}%` }),
  )
}

const series = (history: ReadonlyArray<HostSample>, pick: (sample: HostSample) => number | null) => history.map(pick)

const tile = (
  h: Html.H<HostMessage>,
  options: { readonly id: string; readonly label: string; readonly value: string; readonly detail: string; readonly chart: View.Children<HostMessage>[number] },
) =>
  h.li
    .attr('data-host-tile', options.id)
    .class(classes(styles.tile, options.id === 'network' && styles.tileWide))
    .children(
      h.div.class(styles.tileHead).children(h.p.class(styles.tileLabel).children(options.label), h.p.class(styles.tileValue).children(options.value)),
      options.chart,
      h.p.class(styles.tileDetail).children(options.detail),
    )

/** Whether this reading has no process table: its rows and totals are then unknown, never none. */
const processesUnread = (metrics: HostMetrics | null): boolean => metrics?.unavailable.some(entry => entry.probe === 'processes') ?? false

const tilesView = HostDef.fragment((h, metrics: HostMetrics) => {
  const history = metrics.history
  const cores = metrics.host.cores
  const loadMax = Math.max(cores, ...history.map(sample => sample.load1 ?? 0))
  const netMax = Math.max(1, ...history.flatMap(sample => [sample.receivedPerSecond ?? 0, sample.sentPerSecond ?? 0]))
  const notrecodeCpu = history.at(-1)?.notrecodeCpuPercent ?? null
  const notrecodeMemory = history.at(-1)?.notrecodeMemoryBytes ?? null
  return h.ul
    .attr('data-host-tiles', '')
    .class(styles.tiles)
    .children(
      tile(h, {
        id: 'cpu',
        label: 'CPU',
        value: metrics.cpuPercent === null ? '—' : HostFormat.percent(metrics.cpuPercent),
        detail: `notrecode ${notrecodeCpu === null ? 'not read' : HostFormat.percent(notrecodeCpu)} · ${cores} cores`,
        chart: h.div.class(styles.chart).children(...bars(h, { values: series(history, sample => sample.cpuPercent), max: 100 })),
      }),
      tile(h, {
        id: 'memory',
        label: 'Memory',
        value: metrics.memory === null ? '—' : HostFormat.bytes(metrics.memory.usedBytes),
        detail:
          metrics.memory === null
            ? 'not readable here'
            : `of ${HostFormat.bytes(metrics.memory.totalBytes)} · notrecode ${notrecodeMemory === null ? 'not read' : HostFormat.bytes(notrecodeMemory)}`,
        chart: h.div
          .class(styles.chart)
          .children(...bars(h, { values: series(history, sample => sample.memoryUsedBytes), max: metrics.memory?.totalBytes ?? 0 })),
      }),
      tile(h, {
        id: 'load',
        label: 'Load',
        value: metrics.load === null ? '—' : metrics.load.one.toFixed(2),
        detail: metrics.load === null ? 'not readable here' : `${metrics.load.five.toFixed(2)} · ${metrics.load.fifteen.toFixed(2)} over ${cores} cores`,
        chart: h.div.class(styles.chart).children(...bars(h, { values: series(history, sample => sample.load1), max: loadMax })),
      }),
      tile(h, {
        id: 'disk',
        label: 'Disk',
        value: metrics.disk === null ? '—' : `${HostFormat.bytes(metrics.disk.availableBytes)} free`,
        detail:
          metrics.disk === null
            ? 'not readable here'
            : `of ${HostFormat.bytes(metrics.disk.totalBytes)} · ${metrics.disk.path.split('/').filter(Boolean).at(-1) ?? '/'}`,
        chart:
          metrics.disk === null
            ? h.div.class(styles.meter)
            : meterBar(h, {
                value: Math.round(((metrics.disk.totalBytes - metrics.disk.availableBytes) / Math.max(1, metrics.disk.totalBytes)) * 100),
                label: 'Disk used',
                tone: 'accent',
                size: 'md',
              }),
      }),
      tile(h, {
        id: 'network',
        label: 'Network',
        value: metrics.network === null ? '—' : `↓ ${HostFormat.bytes(metrics.network.receivedPerSecond)}/s`,
        detail: metrics.network === null ? 'rates appear after the second reading' : `↑ ${HostFormat.bytes(metrics.network.sentPerSecond)}/s`,
        chart: h.div
          .class(styles.chartMirror)
          .children(
            h.div
              .class(classes(styles.chartHalf, styles.chartUp))
              .children(...bars(h, { values: series(history, sample => sample.receivedPerSecond), max: netMax })),
            h.div
              .class(classes(styles.chartHalf, styles.chartDown))
              .children(...bars(h, { values: series(history, sample => sample.sentPerSecond), max: netMax, tone: styles.barSent })),
          ),
      }),
    )
})

const ownerChip = (h: Html.H<HostMessage>, owner: HostOwner) =>
  h.span.attr('data-owner-kind', owner.kind).class(ownerTones[owner.kind]).children(ownerWords[owner.kind])

/** CPU as a share of the whole machine, the one unit the summaries use: 131 % of one core on 10 cores is 13 %. */
const machineShare = (cpuPercent: number, cores: number): number => Math.min(100, cpuPercent / Math.max(1, cores))

/** Every row summed, the ones past the shown rows included: what the whole table costs. */
const totalRow = (
  h: Html.H<HostMessage>,
  options: {
    readonly id: string
    readonly cores: number
    readonly rows: ReadonlyArray<{ readonly cpuPercent: number; readonly memoryBytes: number; readonly processes: number }>
    readonly thread: boolean
  },
) => {
  const cpu = options.rows.reduce((sum, usage) => sum + usage.cpuPercent, 0)
  const memory = options.rows.reduce((sum, usage) => sum + usage.memoryBytes, 0)
  const processes = options.rows.reduce((sum, usage) => sum + usage.processes, 0)
  return h.div.class(classes(styles.threadLine, styles.totalRow)).children(
    h.div
      .attr('data-host-total', options.id)
      .class(classes(styles.usageRow, styles.totalRow, options.thread && styles.threadRow, styles.threadLineRow))
      .children(
        h.span.class(options.thread ? false : styles.totalLabel).children('Total'),
        h.span.class(styles.totalNumber).children(HostFormat.percent(machineShare(cpu, options.cores))),
        h.span.class(styles.totalNumber).children(HostFormat.bytes(memory)),
        h.span.class(classes(styles.totalNumber, styles.ownerCount)).children(String(processes)),
      ),
    openSlot(h),
  )
}

/** The open button's room on a line that names no thread. */
const openSlot = (h: Html.H<HostMessage>) => h.span.attr('aria-hidden', 'true').class(classes(buttonClasses.iconSm, styles.openSlot))

/** What notrecode causes: its share of the machine over time, then one row per owner; a row filters the table to it. */
const notrecodeView = HostDef.fragment((h, metrics: HostMetrics) => {
  const totalCpu = metrics.notrecode.reduce((sum, usage) => sum + usage.cpuPercent, 0)
  const totalMemory = metrics.notrecode.reduce((sum, usage) => sum + usage.memoryBytes, 0)
  const processes = metrics.notrecode.reduce((sum, usage) => sum + usage.processes, 0)
  const titles = new Map(metrics.threads.map(usage => [usage.thread, usage.title ?? usage.thread]))
  return h.section
    .attr('data-host-notrecode', '')
    .class(panelClasses.section)
    .children(
      h.div
        .class(panelClasses.sectionHead)
        .children(
          h.h2.class(panelClasses.sectionTitle).children(`notrecode on ${metrics.host.name}`),
          h.span
            .class(panelClasses.mono)
            .children(
              processesUnread(metrics)
                ? 'not read'
                : `${HostFormat.percent(machineShare(totalCpu, metrics.host.cores))} CPU · ${HostFormat.bytes(totalMemory)} · ${processes} ${processes === 1 ? 'process' : 'processes'}`,
            ),
        ),
      h.div
        .class(styles.summary)
        .children(
          h.div
            .class(styles.chart)
            .children(...bars(h, { values: series(metrics.history, sample => sample.notrecodeCpuPercent), max: 100, tone: styles.barNotrecode })),
          h.div
            .class(styles.legend)
            .children(
              h.span.children(h.span.attr('aria-hidden', 'true').class(classes(styles.swatch, styles.swatchNotrecode)), 'notrecode CPU, share of every core'),
            ),
        ),
      metrics.notrecode.length === 0
        ? h.p
            .class(panelClasses.note)
            .children(
              processesUnread(metrics)
                ? 'The processes of this machine could not be read, so what NOTREcode uses here is unknown.'
                : 'NOTREcode runs nothing besides this page’s server here.',
            )
        : h.div.class(styles.table).children(
            ...metrics.notrecode.slice(0, ownerRows).map(usage =>
              h.div
                .key(`${usage.owner.kind}:${usage.owner.label}:${usage.owner.thread ?? ''}`)
                .class(styles.threadLine)
                .children(
                  h.button
                    .attr('type', 'button')
                    .attr('data-owner-row', usage.owner.label)
                    .attr('aria-label', `Show the processes of ${usage.owner.label}`)
                    .class(classes(styles.usageRow, styles.ownerRow, styles.threadLineRow))
                    .on('click', () => HostMessage.ClickedOwner({ label: usage.owner.label }))
                    .children(
                      h.span.children(ownerChip(h, usage.owner)),
                      h.span
                        .class(truncate)
                        .children(
                          usage.owner.thread === null ? usage.owner.label : `${usage.owner.label} · ${titles.get(usage.owner.thread) ?? usage.owner.thread}`,
                        ),
                      h.span.class(styles.number).children(HostFormat.percent(machineShare(usage.cpuPercent, metrics.host.cores))),
                      h.span.class(styles.number).children(HostFormat.bytes(usage.memoryBytes)),
                      h.span.class(classes(styles.number, styles.ownerCount)).children(String(usage.processes)),
                    ),
                  usage.owner.thread === null
                    ? openSlot(h)
                    : openThread(h, { thread: usage.owner.thread, title: titles.get(usage.owner.thread) ?? usage.owner.thread }),
                ),
            ),
            totalRow(h, { id: 'owners', cores: metrics.host.cores, rows: metrics.notrecode, thread: false }),
          ),
    )
})

/**
 * Chrome's task manager, one row per tab: what each thread costs, its processes and the CLIs they run summed; a row
 * filters the table to that thread's processes. Heaviest first; nothing when no thread runs a process here.
 */
const threadsView = HostDef.fragment(
  (h, metrics: HostMetrics) =>
    metrics.threads.length !== 0 &&
    h.section
      .attr('data-host-threads', String(metrics.threads.length))
      .class(panelClasses.section)
      .children(
        h.div.class(panelClasses.sectionHead).children(h.h2.class(panelClasses.sectionTitle).children('By thread')),
        h.div.class(styles.table).children(
          ...metrics.threads.slice(0, ownerRows).map(usage =>
            h.div
              .key(usage.thread)
              .class(styles.threadLine)
              .children(
                h.button
                  .attr('type', 'button')
                  .attr('data-thread-row', usage.thread)
                  .attr('aria-label', `Show the processes of ${usage.title ?? usage.thread}`)
                  .class(classes(styles.usageRow, styles.ownerRow, styles.threadRow, styles.threadLineRow))
                  .on('click', () => HostMessage.ClickedOwner({ label: usage.thread }))
                  .children(
                    h.span
                      .class(truncate)
                      .attr('data-tip', usage.thread)
                      .children(usage.title ?? usage.thread),
                    h.span.class(styles.number).children(HostFormat.percent(machineShare(usage.cpuPercent, metrics.host.cores))),
                    h.span.class(styles.number).children(HostFormat.bytes(usage.memoryBytes)),
                    h.span.class(classes(styles.number, styles.ownerCount)).children(String(usage.processes)),
                  ),
                openThread(h, { thread: usage.thread, title: usage.title ?? usage.thread }),
              ),
          ),
          totalRow(h, { id: 'threads', cores: metrics.host.cores, rows: metrics.threads, thread: true }),
        ),
      ),
)

const columns: ReadonlyArray<{
  readonly sort: typeof ProcessSort.Type | undefined
  readonly label: string
  readonly numeric: boolean
  readonly wide: boolean
}> = [
  { sort: 'name', label: 'Name', numeric: false, wide: false },
  { sort: undefined, label: 'Owner', numeric: false, wide: true },
  { sort: 'cpu', label: 'CPU', numeric: true, wide: false },
  { sort: 'memory', label: 'Memory', numeric: true, wide: false },
  { sort: 'time', label: 'CPU time', numeric: true, wide: true },
  { sort: 'pid', label: 'PID', numeric: true, wide: true },
]

/** Opens a thread the table names in a tab beside the Host page. */
const openThread = HostDef.fragment((h, input: { readonly thread: string; readonly title: string }) =>
  h.button
    .attr('type', 'button')
    .attr('data-open-thread', input.thread)
    .attr('aria-label', `Open ${input.title} in a tab`)
    .attr('data-tip', 'Open in a tab')
    .class(buttonClasses.iconSm)
    .on('click', () => HostMessage.OpenedThread({ thread: input.thread }))
    .children(h.span.class(iconMasks.expand)),
)

const processRow = HostDef.fragment((h, model: HostModel, row: HostProcess) => {
  const leftAlone = model.target === '' && model.limits.some(status => status.leftAlone.some(agent => agent.pid === row.pid))
  // machine.kill refuses a paired host's process: End is offered on the machine it runs on, never through the peer.
  const end =
    row.killable && model.target === ''
      ? h.button
          .attr('type', 'button')
          .attr('data-process-end', String(row.pid))
          .attr('aria-label', `Stop ${row.name}`)
          .class(buttonClasses.dangerGhost)
          .disabled(model.busy)
          .on('click', () => HostMessage.ClickedEnd({ pid: row.pid }))
          .children('Stop')
      : h.span
  return h.li
    .key(String(row.pid))
    .attr('data-host-process', String(row.pid))
    .children(
      h.div
        .class(classes(styles.grid, styles.row))
        .children(
          h.div
            .class(styles.name)
            .children(
              h.span.class(classes(styles.nameText, truncate)).attr('data-tip', row.command).children(row.name),
              h.span.class(classes(styles.command, truncate, styles.wide)).children(row.command),
              h.span
                .class(classes(styles.narrowOnly, styles.narrowMeta))
                .children(row.owner === null ? [] : ownerChip(h, row.owner), `${row.pid}`, row.owner === null ? '' : row.owner.label),
            ),
          h.span
            .class(classes(styles.wide, panelClasses.chips))
            .children(
              row.owner === null
                ? []
                : [
                    ownerChip(h, row.owner),
                    h.span.class(classes(styles.command, truncate)).children(row.owner.thread ?? ''),
                    ...(row.owner.thread === null ? [] : [openThread(h, { thread: row.owner.thread, title: row.owner.thread })]),
                  ],
            ),
          h.span.class(styles.number).children(HostFormat.percent(row.cpuPercent)),
          h.span.class(styles.number).children(HostFormat.bytes(row.memoryBytes)),
          h.span.class(classes(styles.number, styles.wide)).children(cpuTime(row.cpuTimeMs)),
          h.span.class(classes(styles.number, styles.wide)).children(String(row.pid)),
          h.span.class(styles.number).children(end),
        ),
      leftAlone
        ? h.div
            .attr('data-left-alone', String(row.pid))
            .class(styles.leftAlone)
            .children('Stop surplus leaves this one alone: an agent may be working in it. You can still stop it here.')
        : [],
      model.confirming === row.pid
        ? h.div
            .attr('data-end-confirm', String(row.pid))
            .attr('role', 'alertdialog')
            .attr('aria-label', `Stop ${row.name}?`)
            .class(styles.confirm)
            .children(
              h.span.class(styles.confirmText).children(`Stop ${row.name} (${row.pid})? It gets SIGTERM; unsaved work in it is lost.`),
              h.button
                .attr('type', 'button')
                .attr('data-end-cancel', '')
                .class(buttonClasses.secondarySm)
                .on('click', () => HostMessage.CancelledEnd())
                .children('Cancel'),
              h.button
                .attr('type', 'button')
                .attr('data-end-confirm-button', '')
                .class(buttonClasses.danger)
                .disabled(model.busy)
                .on('click', () => HostMessage.ConfirmedEnd({ pid: row.pid }))
                .children('Stop process'),
            )
        : [],
    )
})

const surplusView = HostDef.fragment((h, model: HostModel) => {
  const surplus = model.target === '' ? model.limits.filter(status => status.surplus.length + status.leftAlone.length > 0) : []
  if (surplus.length === 0) return null
  return h.ul
    .attr('data-host-surplus', '')
    .class(styles.surplus)
    .children(
      ...surplus.map(status => {
        const killable = status.surplus.filter(row => row.killable).length
        const agents = status.leftAlone.length
        const left = agents === 0 ? '' : ` · ${agents} left alone, an agent may be working in ${agents === 1 ? 'it' : 'each'}`
        return h.li
          .key(status.command)
          .attr('data-surplus-limit', status.command)
          .class(styles.surplusRow)
          .children(
            h.span
              .attr('data-surplus-notice', status.command)
              .class(styles.surplusText)
              .children(`${status.running} ${status.command} running · limit ${status.max}${left}`),
            status.surplus.length === 0
              ? []
              : h.button
                  .attr('type', 'button')
                  .attr('data-surplus-end', status.command)
                  .attr('aria-label', `Stop ${killable} surplus ${status.command}`)
                  .class(buttonClasses.dangerGhost)
                  .disabled(model.busy || killable === 0)
                  .on('click', () => HostMessage.ClickedEndSurplus({ command: status.command }))
                  .children(`Stop ${killable} surplus`),
          )
      }),
    )
})

const processesView = HostDef.fragment((h, model: HostModel) =>
  h.section
    .attr('data-host-processes', '')
    .class(panelClasses.section)
    .children(
      h.div.class(panelClasses.toolbar).children(
        h.input
          .attr('type', 'search')
          .attr('id', 'host-filter')
          .attr('aria-label', 'Filter processes')
          .attr('placeholder', 'Filter by name, command or owner')
          .class(panelClasses.search)
          .value(model.query)
          .on('input', ({ value }) => HostMessage.Typed({ value })),
        PanelParts.segmented(h, {
          label: 'Which processes',
          value: model.scope ?? 'notrecode',
          options: [
            { value: 'notrecode', label: 'NOTREcode' },
            { value: 'all', label: 'All' },
          ],
          onPick: value => HostMessage.PickedScope({ value }),
          marker: 'data-host-scope',
        }),
        h.span
          .attr('data-host-matched', String(model.matched))
          .class(panelClasses.count)
          .children(
            processesUnread(model.metrics)
              ? '—'
              : model.matched > model.processes.length
                ? `${model.processes.length} of ${model.matched}`
                : `${model.matched}`,
          ),
      ),
      h.ul
        .attr('id', 'host-process-list')
        .class(styles.table)
        .children(
          h.li.key('head').children(
            h.div
              .attr('role', 'row')
              .class(classes(styles.grid, styles.head))
              .children(
                ...columns.map(column => {
                  const cell =
                    column.sort === undefined
                      ? h.span.children(column.label)
                      : h.button
                          .attr('type', 'button')
                          .attr('data-host-sort', column.sort)
                          .attr('aria-pressed', String(model.sort === column.sort))
                          .class(styles.sortButton)
                          .on('click', HostMessage.PickedSort({ value: column.sort }))
                          .children(column.label, model.sort === column.sort ? (column.numeric ? ' ↓' : ' ↑') : '')
                  return h.span
                    .key(column.label)
                    .class(classes(column.numeric && styles.number, column.wide && styles.wide))
                    .children(cell)
                }),
                h.span,
              ),
          ),
          ...model.processes.map(row => processRow(h, model, row)),
        ),
      model.processes.length === 0
        ? PanelParts.empty(h, {
            icon: panelIcons.search,
            title: processesUnread(model.metrics)
              ? 'The processes could not be read'
              : model.query === ''
                ? 'No process to show'
                : `No process matches “${model.query}”`,
            marker: 'data-host-empty',
          })
        : [],
    ),
)

const ask = (model: HostModel, change: Partial<ViewInput> = {}) =>
  LoadHost.make({ host: hostOf(model.target), scope: model.scope, sort: model.sort, query: model.query, ...change })

const targetOf = (model: HostModel): HostTarget | undefined => model.targets?.find(target => keyOf(target) === model.target)

/** The select reads '' as nothing picked, so this machine's URL key '' needs its own option value. */
const localPick = 'local'

const pickerView = HostDef.fragment((h, model: HostModel) => {
  const targets = model.targets ?? []
  if (targets.length < 2) return null
  return h.span.attr('data-host-picker', model.target).children(
    SelectField(h, {
      key: 'host',
      props: {
        id: 'host-target',
        label: 'Machine',
        value: model.target === '' ? localPick : model.target,
        options: targets.map(target => ({
          value: target._tag === 'Local' ? localPick : keyOf(target),
          label: `${target.name} · ${target._tag === 'Worker' ? 'fleet worker' : target._tag === 'Paired' ? 'paired' : 'this machine'}`,
        })),
      },
      onEmit: ({ value }) => HostMessage.PickedHost({ value: value === localPick ? '' : value }),
    }),
  )
})

/**
 * The open panel's readings, pushed by the machine it shows. The feed picks up where the panel's own history ends, so a
 * new pace or a tab shown again gets the points it missed and never the whole history twice. A credential that may read
 * the machine but is not served the feed asks for the same readings at the same pace.
 */
export const followReadings = (model: HostModel) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const held = yield* Ref.make(HostWatchFeed.hold(model.metrics?.history ?? []))
      const input = { host: hostOf(model.target), scope: model.scope, sort: model.sort, query: model.query }
      const asking = (every: Duration.Duration) =>
        Stream.tick(every).pipe(
          Stream.drop(1),
          Stream.mapEffect(() => read(client, input)),
        )
      const follow = (every: Duration.Duration) =>
        Stream.unwrap(
          Effect.map(Ref.get(held), ({ history }) => {
            const last = history.at(-1)
            return client.stream(hostWatch, { ...processesAsk(input), everyMs: Duration.toMillis(every), ...(last === undefined ? {} : { since: last.at }) })
          }),
        ).pipe(
          Stream.mapEffect(reading =>
            Ref.modify(held, current => {
              const [next, whole] = HostWatchFeed.whole(current, reading)
              return [loadedOf(whole), next]
            }),
          ),
          Stream.catch((error): Stream.Stream<HostMessage> =>
            error._tag === 'OperationDenied' && error.by !== 'transport/session'
              ? asking(every)
              : Stream.make(
                  error._tag === 'HostMonitorFailure' && error.accessChanged
                    ? HostMessage.AccessChanged()
                    : HostMessage.Failed({ message: describeError(error) }),
                ),
          ),
          Stream.concat(Stream.fromEffectDrain(Effect.sleep(followAgainAfter))),
          Stream.forever,
        )

      return PageVisibility.followInUse(pace, follow)
    }),
  )

export const panelDrawn = PanelDrawn({}).pipe(Mount.map(drawn => HostMessage.Drawn({ drawn })))

export const HostNoDeps = HostDef.make({
  init: $ =>
    $.set({
      target: '',
      targets: null,
      metrics: null,
      processes: [],
      limits: [],
      matched: 0,
      error: '',
      notice: '',
      urlScope: '',
      scope: null,
      sort: 'cpu',
      query: '',
      paused: false,
      drawn: true,
      confirming: 0,
      busy: false,
    }).run(
      hostUrl.load(values => HostMessage.ReadUrl(values)),
      LoadTargets.make(),
    ),
  update: {
    ReadUrl: ($, { host, scope: urlScope, sort, query }) => {
      const model = $.model
      const sameHost = host === model.target
      const sameScope = urlScope === model.urlScope
      if (sameHost && sameScope && sort === model.sort && query === model.query && (model.metrics !== null || model.error !== '')) return $
      const scope = urlScope === '' ? (sameHost && sameScope ? model.scope : null) : urlScope
      const view = { target: host, urlScope, scope, sort, query }
      const reset = sameHost ? {} : { metrics: null, processes: [], limits: [], matched: 0, notice: '' }
      return $.evolve({ ...view, ...reset, error: '', confirming: 0 }).run(ask({ ...model, ...view }))
    },
    TargetsLoaded: ($, { targets }) => $.evolve({ targets }),
    PickedHost: ($, { value }) => {
      if (value === $.model.target) return $
      return $.evolve({ target: value, metrics: null, processes: [], limits: [], matched: 0, error: '', notice: '', confirming: 0 }).run(
        hostUrl.save({ host: value }, 'push'),
        ask({ ...$.model, target: value }),
      )
    },
    Retried: $ => $.evolve({ error: '' }).run(ask($.model)),
    Loaded: ($, { metrics, processes, matched, scope, limits }) => $.evolve({ metrics, processes, limits, matched, scope, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    AccessChanged: ($, message) => $.evolve({ error: message }),
    PickedScope: ($, { value }) => {
      const scope = value === 'notrecode' ? 'notrecode' : 'all'
      return $.evolve({ scope, urlScope: scope }).run(hostUrl.save({ scope }, 'push'), ask($.model, { scope }))
    },
    PickedSort: ($, { value }) => $.evolve({ sort: value }).run(hostUrl.save({ sort: value }, 'push'), ask($.model, { sort: value })),
    Typed: ($, { value }) => $.evolve({ query: value }).run(hostUrl.save({ query: value }), ask($.model, { query: value })),
    OpenedThread: ($, { thread }) => $.emit(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: thread, newTab: true } })),
    ClickedOwner: ($, { label }) => {
      const filter = { scope: 'notrecode', query: label } as const
      return $.evolve({ ...filter, urlScope: filter.scope }).run(hostUrl.save(filter, 'push'), ask($.model, filter))
    },
    ClickedPause: $ => $.evolve({ paused: !$.model.paused }),
    Drawn: ($, { drawn }) => (drawn === $.model.drawn ? $ : drawn ? $.evolve({ drawn }).run(ask($.model)) : $.evolve({ drawn })),
    ClickedEnd: ($, { pid }) => $.evolve({ confirming: pid, notice: '' }),
    CancelledEnd: $ => $.evolve({ confirming: 0 }),
    ConfirmedEnd: ($, { pid }) => ($.model.busy ? $ : $.evolve({ busy: true }).run(EndProcess.make({ pid }))),
    Ended: ($, { pid, name }) => $.evolve({ busy: false, confirming: 0, notice: `Ended ${name} (${pid}).` }).run(ask($.model)),
    EndRefused: ($, { message }) => $.evolve({ busy: false, confirming: 0, notice: message }),
    ClickedEndSurplus: ($, { command }) => ($.model.busy ? $ : $.evolve({ busy: true, notice: '' }).run(EndSurplus.make({ command }))),
    EndedSurplus: ($, { ended, skipped }) =>
      $.evolve({
        busy: false,
        notice:
          ended === 0
            ? `No surplus process could be ended${skipped === 0 ? '' : ` (${skipped} left alone)`}.`
            : `Ended ${ended} surplus ${ended === 1 ? 'process' : 'processes'}${skipped === 0 ? '' : `, ${skipped} left alone`}.`,
      }).run(ask($.model)),
    SurplusRefused: ($, { message }) => $.evolve({ busy: false, notice: message }),
  },
  subscriptions: ({ model }) => [
    Subscription.make('hostUrl', hostUrl.changes.pipe(Stream.map(values => HostMessage.ReadUrl(values)))),
    // The feed starts from the opening read's history. A paired host or a worker that did not answer waits for Retry.
    model.paused ||
    !model.drawn ||
    typeof model.error !== 'string' ||
    (model.metrics === null && model.error === '') ||
    (model.target !== '' && model.error !== '')
      ? false
      : Subscription.make('readings', `${model.target}|${model.scope}|${model.sort}|${model.query}`, () => followReadings(model)),
  ],
  view: (h, model) => {
    const target = targetOf(model)
    const name = target?.name ?? (model.target === '' ? 'this machine' : model.target)
    return h.section
      .attr('id', 'host-panel')
      .attr('data-panel-page', '')
      .attr('aria-busy', String(model.metrics === null && model.error === ''))
      .onMount(panelDrawn)
      .class(classes(panelClasses.page, phoneTargets))
      .children(
        PanelParts.header(h, {
          title: 'Machine',
          subtitle: model.metrics === null ? undefined : `${model.metrics.host.name} · ${model.metrics.host.platform} · ${model.metrics.host.cores} cores`,
          actions: [
            pickerView(h, model),
            model.error === '' &&
              h.button
                .attr('type', 'button')
                .attr('data-host-pause', String(model.paused))
                .attr('aria-pressed', String(model.paused))
                .class(buttonClasses.secondarySm)
                .on('click', () => HostMessage.ClickedPause())
                .children(model.paused ? 'Resume' : 'Pause'),
          ],
        }),
        typeof model.error !== 'string' &&
          PanelParts.error(h, {
            id: 'host-error',
            message: "This device can no longer read this machine's numbers.",
            recovery: 'Ask for a new pairing link with access to the Machine panel. Open the link, pair this device, then reopen the Machine panel.',
          }),
        typeof model.error !== 'string' || model.error === ''
          ? []
          : model.target === ''
            ? PanelParts.error(h, { message: model.error, id: 'host-error', recovery: 'Check that the server is running, then reopen the panel.' })
            : PanelParts.error(h, {
                message: `${name} is not reachable: ${model.error}`,
                id: 'host-error',
                recovery:
                  target?._tag === 'Worker'
                    ? 'Check that the worker is connected (`notre fleet workers`), or pick This machine.'
                    : 'Check that it is online and still shares its machine readings (`notre peers list`), or pick This machine.',
                action: { label: 'Retry', onPress: HostMessage.Retried() },
              }),
        model.error !== '' &&
          model.metrics !== null &&
          h.p
            .attr('id', 'host-last-reading')
            .class(panelClasses.note)
            .children(`Last reading at ${new Date(model.metrics.at).toLocaleTimeString()}`),
        model.notice === '' ? [] : h.p.attr('id', 'host-notice').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        model.metrics === null
          ? model.error === ''
            ? PanelParts.loading(h, { label: `Reading ${name}`, rows: 4, marker: 'data-host-loading' })
            : []
          : [
              surplusView(h, model),
              tilesView(h, model.metrics),
              model.metrics.unavailable.length === 0
                ? null
                : h.p
                    .attr('data-host-unavailable', '')
                    .class(panelClasses.note)
                    .children(model.metrics.unavailable.map(entry => `${entry.probe}: ${entry.reason}. ${entry.hint}`).join(' ')),
              threadsView(h, model.metrics),
              notrecodeView(h, model.metrics),
              processesView(h, model),
            ],
      )
  },
})

export const Host = HostNoDeps.pipe(Component.provide([LoadHost.layer, LoadTargets.layer, EndProcess.layer, EndSurplus.layer], { local: true }))

export default { component: Host, events: IslandEvents } satisfies IslandModule
