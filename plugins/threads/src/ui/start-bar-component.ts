import { Command, Component, UiSchema } from '@effect/ui'
import { Html, HtmlCommand, HtmlSubscription } from '@effect/ui/html'
import { Combobox } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Clock, Effect, Option, Schema } from 'effect'
import { startMenuEvent } from '../ui-metadata.ts'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { hoverCard } from '@notrecode/web-plugin/hover-card'
import { hoverIntent, HoverIntent, LeftAt } from '@notrecode/web-plugin/hover-intent'
import { PhoneLook } from '@notrecode/web-plugin/phone-look'
import { anchoredPanel } from '@notrecode/web-plugin/anchored-panel'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { HostCall } from '@notrecode/web-plugin/host-call'
import { compactAge } from '@notrecode/web-plugin/compact-age'

/**
 * Where a new thread works, beside its folder chip on the new-thread page: t3code's run context ("Current checkout" /
 * "New worktree" and its branch, "Run on" a machine) and DSH's own workspace. The choices are the owner plugins'
 * operations: `workspaces.startOptions` says what the project can start from (its bookmarks or branches, local and
 * remote, and its other workspaces or worktrees, each with its last revision) and what was chosen last,
 * `workspaces.startDefault` remembers a pick per project, and `web.servers` lists the paired servers a thread can start
 * on. The page keeps the picks (`page.composer.where`, `page.composer.host`); this view only draws and emits them.
 */

const StartMode = Schema.Literals(['folder', 'workspace'])

const StartVcs = Schema.NullOr(Schema.Literals(['jj', 'git', 'multi']))

const LastRevision = { date: Schema.NullOr(Schema.Number), author: Schema.String, description: Schema.String }
const StartBase = Schema.Struct({ base: Schema.String, name: Schema.String, remote: Schema.NullOr(Schema.String), ...LastRevision })
const StartWorkspace = Schema.Struct({ name: Schema.String, path: Schema.String, ...LastRevision })
const StartOptions = Schema.Struct({
  project: Schema.String,
  vcs: StartVcs,
  bases: Schema.Array(StartBase),
  workspaces: Schema.Array(StartWorkspace),
  base: Schema.String,
  checkout: Schema.NullOr(Schema.String),
  mode: StartMode,
})
const decodeOptions = Schema.decodeUnknownEffect(StartOptions)
const ServerLink = Schema.Struct({ name: Schema.String, status: Schema.String })
const decodeServers = Schema.decodeUnknownEffect(Schema.Struct({ servers: Schema.Array(ServerLink) }))
const FleetHost = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  connected: Schema.Boolean,
  status: Schema.String,
  lastSeenAt: Schema.Number,
  paused: Schema.Boolean,
  hours: Schema.NullOr(Schema.Struct({ open: Schema.Boolean })),
  note: Schema.String,
  slots: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  outstanding: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  freeMemoryBytes: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  takesThreads: Schema.Boolean,
})
type FleetHost = typeof FleetHost.Type
const decodeFleetHosts = Schema.decodeUnknownEffect(Schema.Struct({ hosts: Schema.Array(FleetHost) }))
const HostEntry = Schema.Struct({
  /** What the thread's host is set to: the paired server's name, or the fleet host's id until it is paired. */
  id: Schema.String,
  label: Schema.String,
  /** The one grey word at a row's end, only while the machine cannot be picked now: `Offline`, `Paused`, `Draining`. */
  state: Schema.String,
  /** The rest of what a person should know before the press, in the row's hover card (a phone draws it under the name). */
  details: Schema.String,
  disabled: Schema.Boolean,
  /** Requests and streams it holds now; `null` where fleet reported nothing. */
  busy: Schema.NullOr(Schema.Int),
  /** Runs it takes at once; `null` where fleet reported nothing. */
  slots: Schema.NullOr(Schema.Int),
  /** Free memory in bytes; `null` where fleet measured nothing. */
  memory: Schema.NullOr(Schema.Number),
  /** The fleet host a pick starts NOTREcode on (`fleet.hostConnect`); `''` when the machine is ready as it is. */
  starts: Schema.String,
  /**
   * A machine a person decided keeps every thread off it. It is left out of the menu, and stays only as the row of the
   * machine this thread is already set to; the Fleet page is where that is set.
   */
  noThreads: Schema.Boolean,
})
type HostEntry = typeof HostEntry.Type

const offlineSince = (at: number, now: number): string => {
  if (at === 0) return 'Offline'
  const seen = new Date(at)
  const sameDay = seen.toDateString() === new Date(now).toDateString()
  const time = TextKit.time({ at })
  return `Offline since ${sameDay ? time : `${seen.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`}`
}

/** What a person decided about a machine that keeps every thread off it, whatever its connection. */
const notForThreads = 'Not for threads · set on the Fleet page'

const startsWhenPicked = 'Starts NOTREcode when picked'

/**
 * The row's card: whatever the row has to say first (since when it is away, why it is closed), then the note a person
 * left for the machine, its agent hours, and last what a press does before the thread starts.
 */
const cardText = (host: FleetHost, parts: ReadonlyArray<string>, does = ''): string =>
  [...parts, host.note.trim(), host.hours === null || host.hours.open ? '' : 'Outside agent hours', does].filter(part => part !== '').join(' · ')

/**
 * A fleet machine as one row: the word at its end says why it cannot be picked now and nothing else does, since the
 * rest (since when it is away, the note, its hours, what a pick does first) is in the row's hover card.
 */
const fleetRow = (host: FleetHost, id: string, now: number): HostEntry => {
  const label = host.name === '' ? host.id : host.name
  const capacity = { busy: host.outstanding ?? null, slots: host.slots ?? null, memory: host.freeMemoryBytes ?? null }
  const away = host.connected ? '' : offlineSince(host.lastSeenAt, now)
  // A machine nobody may start a thread on is left out of the menu; only the row it is already set to carries the reason.
  if (!host.takesThreads)
    return { ...capacity, id, label, state: '', details: cardText(host, [notForThreads, away]), disabled: false, starts: '', noThreads: true }
  if (host.paused) return { ...capacity, id, label, state: 'Paused', details: cardText(host, [away]), disabled: true, starts: '', noThreads: false }
  if (away !== '') return { ...capacity, id, label, state: 'Offline', details: cardText(host, [away]), disabled: true, starts: '', noThreads: false }
  if (host.status === 'draining')
    return { ...capacity, id, label, state: 'Draining', details: cardText(host, []), disabled: true, starts: '', noThreads: false }
  return { ...capacity, id, label, state: '', details: cardText(host, [], startsWhenPicked), disabled: false, starts: host.id, noThreads: false }
}

/**
 * Every machine the start bar can name, the paired servers first, then the fleet's other hosts: one list, since a person
 * picks a machine and not the way it is reached. A machine that cannot take a thread now stays listed, disabled, with the
 * reason at the end of its row; one that takes no thread at all is `noThreads`, and the view leaves it out.
 */
export const hostChoices = (
  servers: ReadonlyArray<{ readonly name: string; readonly status: string }>,
  fleetHosts: ReadonlyArray<FleetHost>,
  now: number,
): ReadonlyArray<HostEntry> => {
  const matches = (server: string, host: FleetHost) =>
    host.id.toLowerCase() === server.toLowerCase() || (host.name !== '' && host.name.toLowerCase() === server.toLowerCase())
  const paired = servers.map(({ name, status }): HostEntry => {
    const host = fleetHosts.find(each => matches(name, each))
    const away = status === 'offline' || status === 'connecting'
    if (host === undefined) {
      const state = status === 'offline' ? 'Offline' : status === 'connecting' ? 'Connecting…' : ''
      return { busy: null, slots: null, memory: null, id: name, label: name, state, details: '', disabled: away, starts: '', noThreads: false }
    }
    if (away) return fleetRow(host, name, now)
    // It answers, so a pick needs no start: only what a person decided about the machine keeps threads off it.
    const row = fleetRow(host, name, now)
    return row.state === '' && !row.noThreads ? { ...row, label: host.name === '' ? name : host.name, details: cardText(host, []), starts: '' } : row
  })
  const others = fleetHosts.filter(host => !servers.some(server => matches(server.name, host))).map(host => fleetRow(host, host.id, now))
  return [...paired, ...others]
}

const StartBarProps = Schema.Struct({
  id: Schema.String,
  /** The layout panel the page is drawn in: `page.threads.startmenu` names the focused one. */
  panel: Schema.optionalKey(Schema.String),
  /** The folder chosen on the page (`''` is the server's own). */
  project: Schema.String,
  /** The paired server the thread starts on; `''` is this machine. */
  host: Schema.String,
  mode: StartMode,
  base: Schema.String,
  /**
   * A machine on its way: one paired by Add a machine…'s Connect, or one a pick starts NOTREcode on (`starts`). The chip
   * says so, and a refusal waits on it.
   */
  pending: Schema.NullOr(Schema.Struct({ name: Schema.String, failed: Schema.Boolean, starts: Schema.Boolean })),
  /** Back from Add a machine…: the bar is drawn with Runs on open. */
  openHost: Schema.Boolean,
  addingProject: Schema.optionalKey(Schema.Boolean),
  /**
   * A phone's New page with `threads.newPageHeading` on: its two choosers are bordered 44 px controls, and the default
   * works choice leaves the row for the page's ⋯ menu.
   */
  newPage: Schema.optionalKey(Schema.Boolean),
})

export const StartBarEvents = UiSchema.TaggedEnum({
  /** What the project can start from, and the remembered pick the page starts with. */
  Loaded: { project: Schema.String, host: Schema.String, vcs: StartVcs, base: Schema.String, mode: StartMode },
  ChoseWhere: { mode: StartMode, base: Schema.String },
  /** An existing workspace or worktree: the thread works in that checkout, as if it were the chosen folder. */
  ChoseFolder: { project: Schema.String },
  ChoseHost: { host: Schema.String },
  /** A machine NOTREcode does not run on yet was picked: the page starts it there (`fleet.hostConnect`), then picks it. */
  StartedHost: { host: Schema.String, name: Schema.String },
  /** Add a machine…: the page opens the guided pairing (`page.composer.machine.add`). */
  RequestedAddMachine: { name: Schema.String },
  /** Runs on closed or picked: a Back that reopened it is answered. */
  AnsweredHost: {},
})

/** Which bookmarks or branches the menu offers to start from: the local ones, or the remotes' (GitHub's branch picker). */
const RefScope = Schema.Literals(['local', 'remote'])
type RefScope = typeof RefScope.Type

export const StartBarMessage = UiSchema.TaggedEnum({
  /** `now` dates each row's last revision ("3h", "2d") without the view reading a clock. */
  LoadedOptions: { options: Schema.NullOr(StartOptions), now: Schema.Number },
  LoadedHosts: { hosts: Schema.Array(HostEntry) },
  /** The pointer came onto a machine's row, or the arrow keys reached it. */
  PointedHost: { host: Schema.String },
  /** The pointer left a machine's row; `at` is where, so a mouse on its way to the row's card keeps it. */
  LeftHost: { host: Schema.String, at: LeftAt },
  /** The pointer rested on a row long enough for its card to open. */
  RestedOnHost: { host: Schema.String },
  ClosedHostCard: {},
  ToggledWhere: { open: Schema.Boolean },
  ToggledHost: { open: Schema.Boolean },
  /** `page.threads.startmenu` reached the page: the bar in the named panel opens that menu. */
  Heard: { panel: Schema.String, menu: Schema.Literals(['host', 'workspace', 'branch']) },
  Typed: { value: Schema.String },
  FilteredRefs: { refs: RefScope },
  Picked: { value: Schema.String },
  Remembered: { error: Schema.String },
  Focused: {},
})

/** The project's start options, on this machine or through the paired server; `null` where no workspace plugin answers. */
export class LoadOptions extends Command.Service<LoadOptions>()('start-bar/Options', {
  args: { project: Schema.String, host: Schema.String },
  success: StartBarMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ project, host }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          // No folder is a plain chat: nothing to start a workspace from, and never the server's own folder.
          if (project === '') return StartBarMessage.LoadedOptions({ options: null, now })
          return yield* HostCall.call(client, { host, operation: 'workspaces.startOptions', input: { project } }).pipe(
            Effect.flatMap(decodeOptions),
            Effect.map(options => StartBarMessage.LoadedOptions({ options, now })),
            Effect.orElseSucceed(() => StartBarMessage.LoadedOptions({ options: null, now })),
          )
        })
    }),
  )
}

/** Reads the paired servers and the fleet's hosts, then answers the rows the Runs on menu draws. */
export const loadHostChoices = (client: typeof KernelClient.Service) =>
  Effect.all(
    [
      client.invokeById('web.servers', {}).pipe(
        Effect.flatMap(decodeServers),
        Effect.map(answer => answer.servers),
        Effect.orElseSucceed((): ReadonlyArray<{ readonly name: string; readonly status: string }> => []),
      ),
      client.invokeById('fleet.machines', {}).pipe(
        Effect.flatMap(decodeFleetHosts),
        Effect.map(answer => answer.hosts),
        Effect.orElseSucceed((): ReadonlyArray<FleetHost> => []),
      ),
      Clock.currentTimeMillis,
    ],
    { concurrency: 'unbounded' },
  ).pipe(Effect.map(([servers, fleetHosts, now]) => StartBarMessage.LoadedHosts({ hosts: [...hostChoices(servers, fleetHosts, now)] })))

export class LoadHosts extends Command.Service<LoadHosts>()('start-bar/Hosts', { args: {}, success: StartBarMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => loadHostChoices(client)
    }),
  )
}

/** A pick is remembered for the project, where the next new thread there starts (`workspaces.startDefault`). */
export class Remember extends Command.Service<Remember>()('start-bar/Remember', {
  args: { project: Schema.String, host: Schema.String, mode: StartMode, base: Schema.String },
  success: StartBarMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ project, host, mode, base }) =>
        HostCall.call(client, { host, operation: 'workspaces.startDefault', input: base === '' ? { project, mode } : { project, mode, base } }).pipe(
          Effect.as(StartBarMessage.Remembered({ error: '' })),
          Effect.catch(error => Effect.succeed(StartBarMessage.Remembered({ error: describeError(error) }))),
        )
    }),
  )
}

const chipBase = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.75,
  maxWidth: '240px',
  height: '28px',
  paddingInline: 1,
  borderWidth: 0,
  borderStyle: 'solid',
  borderRadius: 'md',
  backgroundColor: 'transparent',
  color: 'fg-muted',
  font: 'inherit',
  fontSize: 'sm',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  phone: { height: 'tap', maxWidth: '180px' },
} as const

/** The New page's chooser on a phone: a bordered 44 px control, a raised surface and 13 px medium text. */
const newPageChipBase = {
  ...chipBase,
  height: '44px',
  minWidth: 0,
  paddingInline: 1.5,
  borderWidth: '1px',
  borderColor: 'border',
  backgroundColor: 'bg-raised',
  boxShadow: 'raised',
  color: 'fg',
  fontWeight: 'medium',
  phone: { height: 'tap', maxWidth: '180px' },
} as const

const styles = {
  // Its chips are the start row's own items: the row wraps or scrolls them with the folder chip.
  // `web.startRow: spread` (t3code's new-thread row): where the thread works and its machine move to the row's end.
  bar: css.class({
    display: 'contents',
    '[data-start-row="spread"] &': { display: 'flex', alignItems: 'center', gap: 0.5, marginLeft: 'auto' },
    // `web.startWorks: branch` (t3code's row): the branch sits next to the folder, the machine alone at the end.
    '[data-start-works="branch"] [data-start-row="spread"] &': { flex: 1, marginLeft: 0 },
  }),
  hostSpot: css.class({ '[data-start-works="branch"] &': { marginLeft: 'auto' } }),
  /** The where chip's glyph: a folder, or a branch under `web.startWorks: branch`. */
  whereIcon: css.class({ display: 'inline-flex', flex: 'none', width: '16px', height: '16px', '& > span': { width: '100%', height: '100%' } }),
  wordsOnly: css.class({ '[data-start-works="branch"] &': { display: 'none' } }),
  branchOnly: css.class({ display: 'none', '[data-start-works="branch"] &': { display: 'inline' } }),
  pendingDot: css.class({ flex: 'none', width: '8px', height: '8px', marginInline: 0.5, borderRadius: 'full' }),
  connectingDot: css.class({
    // At work, as a running turn's dot is; amber is a thread that waits for the person.
    backgroundColor: 'accent',
    animation: 'pulse 1.4s ease-in-out infinite',
    '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
  }),
  failedDot: css.class({ backgroundColor: 'danger' }),
  chip: css.class(chipBase),
  newPageChip: css.class(newPageChipBase),
  /** The default "In the folder" choice out of the row: the page's ⋯ menu opens it. */
  newPageChipHidden: css.class({ display: 'none' }),
  wideOnly: css.class({ phone: { display: 'none' } }),
  quiet: css.class({ cursor: 'default', _hover: { backgroundColor: 'transparent', color: 'fg-muted' } }),
  positioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    outline: 'none',
    zIndex: 30,
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    width: '300px',
    maxHeight: 'min(400px, 50dvh, var(--available-height, 400px))',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  wide: css.class({ width: '380px' }),
  // A name, the one word that says why it cannot be picked, and nothing more: the rest waits in the row's hover card.
  hosts: css.class({ width: '260px', maxHeight: 'min(480px, 60dvh, var(--available-height, 480px))' }),
  searchRow: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, flex: 'none', marginBottom: 0.5 }),
  search: css.class({
    boxSizing: 'border-box',
    flex: 1,
    minWidth: 0,
    width: '100%',
    height: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    appearance: 'none',
    outline: 'none',
    _focusVisible: { borderColor: 'focus' },
    phone: { height: 'tap', fontSize: 'lg' },
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', minHeight: 0, overflowY: 'auto' }),
  // Linear's and GitHub's two-way scope switch: one quiet segmented control beside the search.
  scopes: css.class({
    display: 'inline-flex',
    flex: 'none',
    padding: 0.25,
    gap: 0.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  scope: css.class({
    height: '26px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { height: '40px', paddingInline: 1.5 },
  }),
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 'px' }),
  // VS Code's "Checkout to…" row: the name and its age on the first line, who and what on the second.
  rich: css.class({ alignItems: 'flex-start', paddingBlock: 0.75 }),
  lines: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: 1, minWidth: 0 }),
  title: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }),
  name: css.class({ flex: 1, minWidth: 0 }),
  age: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  meta: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  /** What a pick does, or what its machine is for: read before the press, so darker than why another row cannot be picked. */
  effect: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  heading: css.class({ paddingInline: 1.25, paddingTop: 0.75, paddingBottom: 0.25, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  entry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    // Grey words, not a faded row: why a machine cannot be picked still has to read.
    '&[data-disabled]': { color: 'fg-subtle', cursor: 'not-allowed' },
    '&[data-disabled][data-highlighted]': { backgroundColor: 'transparent' },
    phone: { minHeight: 'tap' },
  }),
  label: css.class({ flex: 1, minWidth: 0 }),
  check: css.class({ flex: 'none', color: 'fg-muted' }),
  spacer: css.class({ flex: 'none', width: '16px' }),
  /** The one grey word at a machine's row's end, while it cannot be picked; a phone's second line already says it. */
  endWord: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', phone: { display: 'none' } }),
  /** A machine's second line, which only a phone has: a desktop keeps those words in the row's hover card. */
  phoneLine: css.class({ display: 'none', phone: { display: 'block' } }),
  /** The shared hover card's box beside a row: no room for it under a finger, which reads the second line instead. */
  hostCard: css.class({ phone: { display: 'none' } }),
  separator: css.class({ height: '1px', marginBlock: 0.5, backgroundColor: 'border' }),
  lead: css.class({ marginTop: 0.25 }),
  note: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'fg-subtle', fontSize: 'xs' }),
  error: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'danger-ink', fontSize: 'sm' }),
  suggestion: css.class({
    flexBasis: '100%',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    paddingInline: 1,
    paddingBlock: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'sm',
  }),
  suggestionText: css.class({ flex: '1 1 12rem', minWidth: 0 }),
  suggestionAction: css.class({
    flex: 'none',
    minHeight: '28px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minHeight: 'tap' },
  }),
}

const StartBarModel = Schema.Struct({
  options: Schema.NullOr(StartOptions),
  now: Schema.Number,
  refs: RefScope,
  hosts: Schema.Array(HostEntry),
  /** Which machine's row the pointer or the arrow keys are on, and which row's card is open. */
  hover: HoverIntent,
  whereOpen: Schema.Boolean,
  hostOpen: Schema.Boolean,
  query: Schema.String,
  error: Schema.String,
})
type StartBarModel = typeof StartBarModel.Type

const HostChip = Html.ref('StartBarHostChip', 'button')

const HeardDetail = Schema.Struct({ panel: Schema.String, menu: Schema.Literals(['host', 'workspace', 'branch']) })

const heard = HtmlSubscription.onCustomEvent(startMenuEvent, ({ detail }) =>
  Option.getOrUndefined(Option.map(Schema.decodeUnknownOption(HeardDetail)(detail), decoded => StartBarMessage.Heard(decoded))),
)

const StartBarDef = Html.component({ name: 'StartBar', props: StartBarProps, model: StartBarModel, message: StartBarMessage, events: StartBarEvents })

/** jj calls it a workspace, git a worktree: the label follows the repository, as t3code's and DSH's do. */
const workspaceLabel = (vcs: typeof StartVcs.Type) => (vcs === 'git' ? 'New worktree' : 'New workspace')

interface Row {
  readonly value: string
  readonly label: string
  readonly section: string
  readonly selected: boolean
  /** Who wrote the last revision and what it says, under the name; `''` for a one-line row. */
  readonly meta?: string
  /** When that revision was committed, epoch milliseconds. */
  readonly date?: number | null
  /** A row the menu lists but cannot pick yet, with its reason at the row's end. */
  readonly disabled?: boolean
  /** The one grey word at a row's end, only while it cannot be picked now; `''` for none. */
  readonly state?: string
  /** The rest of what a person should know before the press, in the row's hover card. */
  readonly details?: string
}

const metaOf = (entry: { readonly author: string; readonly description: string }) =>
  [entry.author, entry.description === '' ? '(no description)' : entry.description].filter(part => part !== '').join(' · ')

const folderName = (project: string) => project.split('/').findLast(part => part !== '') ?? project

const whereRows = (model: StartBarModel, props: typeof StartBarProps.Type): ReadonlyArray<Row> => {
  const options = model.options
  const project = options?.project ?? props.project
  const inFolder: Row = { value: 'mode:folder', label: folderName(project), section: 'folder', selected: props.mode === 'folder', meta: project }
  if (options === null || options.vcs === null) return [inFolder]
  const needle = model.query.trim().toLowerCase()
  const matches = (...texts: ReadonlyArray<string>) => needle === '' || texts.some(text => text.toLowerCase().includes(needle))
  const chosenBase = props.base === '' ? options.base : props.base
  const workspaces = options.workspaces
    .filter(entry => matches(entry.name, entry.path, entry.author, entry.description))
    .map(entry => ({
      value: `workspace:${entry.path}`,
      label: entry.name,
      section: 'workspaces',
      selected: false,
      meta: entry.description === '' && entry.author === '' ? entry.path : metaOf(entry),
      date: entry.date,
    }))
  const bases = options.bases
    .filter(entry => (entry.remote === null) === (model.refs === 'local') && matches(entry.base, entry.author, entry.description))
    .map(entry => ({
      value: `base:${entry.base}`,
      label: entry.base,
      section: 'bases',
      selected: props.mode === 'workspace' && entry.base === chosenBase,
      meta: metaOf(entry),
      date: entry.date,
    }))
  return [...(matches(inFolder.label, project) ? [inFolder] : []), ...workspaces, ...bases]
}

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(bytes < 10 * 1024 ** 3 ? 1 : 0)} GB`

/** Capacity words a machine row reads: `Online, 0 of 8 slots busy, 41 GB memory free`, or `?` where fleet gave nothing. */
const hostMeta = (entry: HostEntry) => {
  const slots = entry.busy === null || entry.slots === null ? 'slots ?' : `${entry.busy} of ${entry.slots} slots busy`
  const memory = entry.memory === null ? 'memory ?' : `${gb(entry.memory)} memory free`
  return `Online, ${slots}, ${memory}`
}

/**
 * The menu's rows: this machine, then every machine that can take a thread, and the one this thread is already set to
 * even when it takes none (a ticked row is the only sign of where the thread is).
 */
const hostRows = (model: StartBarModel, props: typeof StartBarProps.Type): ReadonlyArray<Row> => [
  { value: 'host:', label: 'This machine', section: 'Runs on', selected: props.host === '', disabled: false, state: '', details: '' },
  ...model.hosts
    .filter(host => !host.noThreads || host.id === props.host)
    .map(host => ({
      value: `host:${host.id}`,
      label: host.label,
      section: 'Runs on',
      selected: props.host === host.id,
      disabled: host.disabled,
      state: host.state,
      details:
        host.starts === '' && !host.disabled && !host.noThreads && (host.busy !== null || host.slots !== null || host.memory !== null)
          ? [host.details, hostMeta(host)].filter(Boolean).join(' · ')
          : host.details,
    })),
]

/** The Runs on menu's last row (Linear's and Raycast's "Add…" at a list's foot): never a host name, which is `host:<name>`. */
const addMachineValue = 'add-machine'

/** A row's element id, so the hover card can be placed against it: `host:studio` is a value, not an id. */
const hostRowId = (id: string, value: string) => `${id}-host-row-${value.replace(/[^a-zA-Z0-9_-]/gu, '-')}`

/** What a Works row picks: in the folder, or a new workspace from the row's base. */
const whereChoice = (input: { readonly value: string; readonly base: string }) => {
  if (input.value === 'mode:folder') return { mode: 'folder' as const, base: input.base }
  if (input.value.startsWith('base:')) return { mode: 'workspace' as const, base: input.value.slice('base:'.length) }
  return undefined
}

export const StartBarNoDeps = StartBarDef.make({
  init: $ =>
    $.set({
      options: null,
      now: 0,
      refs: 'local',
      hosts: [],
      hover: hoverIntent.idle,
      whereOpen: false,
      hostOpen: $.props.openHost && !$.props.addingProject,
      query: '',
      error: '',
    }).run(LoadOptions.make({ project: $.props.project, host: $.props.host }), LoadHosts.make()),
  subscriptions: $ => [
    heard,
    // The rest, the linger and the way to a card the pointer travels to: one card shared by the menu's rows, as a list's rows have.
    ...hoverIntent.subscriptions({
      key: 'start-host',
      state: $.model.hover,
      card: '[data-start-host-card]',
      rested: host => StartBarMessage.RestedOnHost({ host }),
      closed: () => StartBarMessage.ClosedHostCard(),
    }),
  ],
  update: {
    LoadedOptions: ($, { options, now }) => {
      const next = $.evolve({ options, now })
      return next.emit(
        StartBarEvents.Loaded({
          project: $.props.project,
          host: $.props.host,
          vcs: options?.vcs ?? null,
          base: options?.base ?? '',
          mode: options === null || options.vcs === null ? 'folder' : options.mode,
        }),
      )
    },
    // Opening the draft moves focus. Let that finish before the machine menu takes focus.
    LoadedHosts: ($, { hosts }) => $.evolve({ hosts, hostOpen: $.model.hostOpen || ($.props.addingProject === true && $.props.openHost) }),
    // The arrow keys move the menu's highlight: the row they reach opens its card at once, as a focused trigger's does.
    PointedHost: ($, { host }) => $.evolve({ hover: hoverIntent.pointed($.model.hover, host) }),
    LeftHost: ($, { host, at }) => $.evolve({ hover: hoverIntent.left($.model.hover, host, at) }),
    RestedOnHost: ($, { host }) => $.evolve({ hover: hoverIntent.rested($.model.hover, host) }),
    ClosedHostCard: $ => $.evolve({ hover: hoverIntent.closed() }),
    ToggledWhere: ($, { open }) => $.evolve({ whereOpen: open, query: '', error: '' }),
    // Closing gives the focus back to the chip: the menu leaves the page with its focus.
    ToggledHost: ($, { open }) =>
      open
        ? $.evolve({ hostOpen: true, hover: hoverIntent.closed() })
        : $.evolve({ hostOpen: false, hover: hoverIntent.closed() })
            .run(HtmlCommand.focus(HostChip, () => StartBarMessage.Focused()))
            .emit(StartBarEvents.AnsweredHost()),
    Heard: ($, { panel, menu }) => {
      if ($.props.panel !== panel) return $

      return menu === 'host'
        ? $.evolve({ hostOpen: true, whereOpen: false, hover: hoverIntent.closed() })
        : $.evolve({ whereOpen: true, hostOpen: false, query: '', error: '' })
    },
    Typed: ($, { value }) => $.evolve({ query: value }),
    FilteredRefs: ($, { refs }) => $.evolve({ refs }),
    Picked: ($, { value }) => {
      if (value === addMachineValue)
        return $.evolve({ hostOpen: false })
          .emit(StartBarEvents.AnsweredHost())
          .emit(StartBarEvents.RequestedAddMachine({ name: '' }))
      if (value.startsWith('host:')) {
        const host = value.slice('host:'.length)
        const entry = $.model.hosts.find(each => each.id === host)
        if (entry?.disabled === true) return $
        const closed = $.evolve({ hostOpen: false })
        return ($.props.addingProject ? closed : closed.run(HtmlCommand.focus(HostChip, () => StartBarMessage.Focused())))
          .emit(StartBarEvents.AnsweredHost())
          .emit(
            entry === undefined || entry.starts === ''
              ? StartBarEvents.ChoseHost({ host })
              : StartBarEvents.StartedHost({ host: entry.starts, name: entry.label }),
          )
      }
      if (value.startsWith('workspace:'))
        return $.evolve({ whereOpen: false, query: '' }).emit(StartBarEvents.ChoseFolder({ project: value.slice('workspace:'.length) }))
      const options = $.model.options
      const project = options?.project ?? ''
      const choice = whereChoice({ value, base: $.props.base })
      if (choice === undefined) return $
      const closed = $.evolve({ whereOpen: false, query: '' }).emit(StartBarEvents.ChoseWhere(choice))
      return project === '' ? closed : closed.run(Remember.make({ project, host: $.props.host, mode: choice.mode, base: choice.base }))
    },
    Remembered: ($, { error }) => $.evolve({ error }),
    Focused: $ => $,
  },
  view: (h, model) => {
    const props = h.props
    const options = model.options
    const vcs = options?.vcs ?? null
    const whereLabel =
      props.mode === 'workspace' && vcs !== null ? `${workspaceLabel(vcs)} · ${props.base === '' ? (options?.base ?? '') : props.base}` : 'In the folder'
    // The branch the folder's checkout is on, which `web.startWorks: branch` shows instead of "In the folder".
    const branchName = options?.checkout ?? ''
    const pending = props.pending
    // Flash's background Connect: the chip carries the pairing while the person keeps typing, and its refusal after.
    const pendingLabel = (machine: NonNullable<typeof pending>) => {
      if (machine.starts) return machine.name
      return machine.failed ? `Retry ${machine.name}` : `Connecting ${machine.name}…`
    }
    const chosen = props.host === '' ? 'This machine' : (model.hosts.find(entry => entry.id === props.host)?.label ?? props.host)
    const hostLabel = pending === null ? chosen : pendingLabel(pending)
    // A refused pairing goes back to its form; a machine that did not start has its next step under the chips.
    const refusedPairing = pending !== null && pending.failed && !pending.starts
    const rows = whereRows(model, props)
    const groupLabel = (key: string) => {
      if (key === 'folder') return 'In the folder'
      if (key === 'workspaces') return vcs === 'git' ? 'Existing worktrees' : 'Existing workspaces'
      return `${workspaceLabel(vcs)} from`
    }
    const richRow = (combobox: Component.Headless.Parts<typeof Combobox>, row: Row) => {
      const when = compactAge(row.date, model.now)
      return combobox
        .item({ element: h.div, value: row.value })
        .class(classes(styles.entry, styles.rich))
        .attr('data-where-option', row.value)
        .attr('aria-selected', row.selected ? 'true' : 'false')
        .children(
          row.selected
            ? h.span.class(classes(iconMasks.check, styles.check, styles.lead)).attr('aria-hidden', 'true')
            : h.span.class(classes(styles.spacer, styles.lead)),
          h.span
            .class(styles.lines)
            .children(
              h.span
                .class(styles.title)
                .children(h.span.class(classes(styles.name, truncate)).children(row.label), when !== '' && h.span.class(styles.age).children(when)),
              !(row.meta === undefined || row.meta === '') && h.span.class(classes(styles.meta, truncate)).children(row.meta),
            ),
        )
    }
    const groupsView = (combobox: Component.Headless.Parts<typeof Combobox>) =>
      ['folder', 'workspaces', 'bases'].flatMap(key => {
        const inGroup = rows.filter(row => row.section === key)
        if (inGroup.length === 0) return []
        return [
          combobox
            .group({ element: h.div, group: key })
            .class(styles.group)
            .attr('data-where-group', key)
            .children(
              combobox.groupLabel({ element: h.div, group: key }).class(styles.heading).children(groupLabel(key)),
              ...inGroup.map(row => richRow(combobox, row)),
            ),
        ]
      })
    const scopeButton = (scope: RefScope, label: string) =>
      h.button
        .attr('type', 'button')
        .attr('data-where-refs', scope)
        .attr('aria-pressed', model.refs === scope ? 'true' : 'false')
        .class(styles.scope)
        // A press switches on mousedown and keeps the caret in the search, as the items do; a key press is the click.
        .on('mousedown', StartBarMessage.FilteredRefs({ refs: scope }), { preventDefault: true })
        .on('click', StartBarMessage.FilteredRefs({ refs: scope }))
        .children(label)
    const sheet = PhoneLook.sheet()
    const phone = PhoneLook.isPhone()
    const whereHidden = props.newPage === true && props.mode === 'folder'
    const where =
      vcs === null
        ? props.newPage === true
          ? null
          : h.span
              .attr('id', `${props.id}-where`)
              .attr('data-start-where', 'folder')
              .attr('data-tip', 'Not a repository: the thread works in the folder')
              .attr('data-tip-side', 'top')
              .class(classes(styles.chip, styles.quiet, styles.wideOnly))
              .children(h.span.class(iconMasks.folder).attr('aria-hidden', 'true'), h.span.class(truncate).children('In the folder'))
        : Combobox(h, {
            key: 'start-where',
            props: {
              open: model.whereOpen,
              inputValue: model.query,
              items: rows.map(row => ({ value: row.value, label: row.label, group: row.section })),
              filteredItems: rows.map(row => ({ value: row.value, label: row.label, group: row.section })),
              multiple: true,
              value: [],
              ...(phone ? { modal: true } : {}),
              inputInPopup: true,
              autoHighlight: true,
              id: `${props.id}-where`,
              side: 'top',
              align: 'start',
              sideOffset: 4,
            },
            onEmit: {
              RequestedOpen: () => StartBarMessage.ToggledWhere({ open: true }),
              RequestedClose: ({ reason }) => (reason === 'none' ? undefined : StartBarMessage.ToggledWhere({ open: false })),
              Picked: ({ value }) => {
                const picked = Array.isArray(value) ? value.at(-1) : value
                return typeof picked === 'string' ? StartBarMessage.Picked({ value: picked }) : undefined
              },
              RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? StartBarMessage.Typed({ value: inputValue }) : undefined),
              Highlighted: () => undefined,
              Settled: () => undefined,
            },
            view: combobox =>
              h.span.children(
                combobox
                  .trigger(h.button)
                  .attr('type', 'button')
                  .attr('aria-label', `Works: ${whereLabel}`)
                  .attr('data-start-where', props.mode)
                  .attr('data-tip', props.mode === 'workspace' ? 'The thread gets its own workspace' : 'The thread edits the folder itself')
                  .attr('data-tip-side', 'top')
                  .attr('hidden', whereHidden ? '' : undefined)
                  .class(props.newPage === true ? (whereHidden ? styles.newPageChipHidden : styles.newPageChip) : styles.chip)
                  .children(
                    props.mode === 'workspace' || branchName === ''
                      ? h.span.class(props.mode === 'workspace' ? iconMasks.folderPlus : iconMasks.folder).attr('aria-hidden', 'true')
                      : h.span
                          .class(styles.whereIcon)
                          .attr('aria-hidden', 'true')
                          .children(h.span.class(classes(iconMasks.folder, styles.wordsOnly)), h.span.class(classes(iconMasks.branch, styles.branchOnly))),
                    props.mode === 'workspace' || branchName === ''
                      ? h.span.class(truncate).children(whereLabel)
                      : h.span
                          .class(truncate)
                          .children(h.span.class(styles.wordsOnly).children(whereLabel), h.span.class(styles.branchOnly).children(branchName)),
                    h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true'),
                  ),
                combobox.backdrop(h.div.class(classes(anchoredPanel.backdrop, sheet?.backdropClass ?? false))),
                combobox.positioner(h.div.class(styles.positioner)).children(
                  combobox
                    .popup(h.div.class(classes(styles.popup, anchoredPanel.searchSheet, styles.wide)))
                    .attr('id', `${props.id}-where-popup`)
                    .attr('data-start-where-popup', '')
                    .children(
                      sheet?.handle(h, () => StartBarMessage.ToggledWhere({ open: false })),
                      h.div
                        .class(styles.searchRow)
                        .attr('data-sheet-search', '')
                        .children(
                          combobox
                            .input(h.input)
                            .attr('id', `${props.id}-where-search`)
                            .attr('aria-label', vcs === 'git' ? 'Search worktrees and branches' : 'Search workspaces and bookmarks')
                            .attr('placeholder', 'Search…')
                            .attr('autocomplete', 'off')
                            .attr('spellcheck', 'false')
                            .class(styles.search),
                          h.div
                            .attr('role', 'group')
                            .attr('aria-label', vcs === 'git' ? 'Branches' : 'Bookmarks')
                            .class(styles.scopes)
                            .children(scopeButton('local', 'Local'), scopeButton('remote', 'Remote')),
                        ),
                      combobox.list(h.div.class(styles.list)).children(...groupsView(combobox)),
                      combobox.empty(h.div.class(styles.note)).children('Nothing matches'),
                      model.error !== '' && h.p.class(styles.error).attr('role', 'alert').children(model.error),
                    ),
                ),
              ),
          })
    // A choice with nothing to search is a menu (Raycast's and Linear's "Run on"), drawn only while open and anchored to
    // its chip, as the model picker and the tab menu are: the kit's Menu moves the focus into its rows and asks to close
    // on Escape or a press outside; the chip toggles it and takes the focus back (owner round 17, r17-img1).
    const hosts = hostRows(model, props)
    const hostChip = h.button
      .attr('type', 'button')
      .attr('id', `${props.id}-host`)
      .attr('aria-label', refusedPairing ? `${pending.name} did not connect: open it again` : `Runs on: ${hostLabel}`)
      .attr('aria-haspopup', 'menu')
      .attr('aria-expanded', model.hostOpen ? 'true' : 'false')
      .attr('aria-controls', model.hostOpen ? `${props.id}-host-popup` : undefined)
      .attr('data-start-host', props.host === '' ? 'local' : props.host)
      .attr('data-tip', 'The machine the thread runs on')
      .attr('data-tip-side', 'top')
      .class(props.newPage === true ? styles.newPageChip : styles.chip)
      .ref(HostChip)
      .attr('data-start-pending', pending === null ? undefined : pending.failed ? 'failed' : 'connecting')
      // A refusal opens the form again with its words under the fields; otherwise the chip opens Runs on.
      .on('click', refusedPairing ? StartBarMessage.Picked({ value: addMachineValue }) : StartBarMessage.ToggledHost({ open: !model.hostOpen }))
      .children(
        pending === null
          ? h.span.class(iconMasks.monitor).attr('aria-hidden', 'true')
          : h.span.class(classes(styles.pendingDot, pending.failed ? styles.failedDot : styles.connectingDot)).attr('aria-hidden', 'true'),
        h.span.class(truncate).children(hostLabel),
        h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true'),
      )
    const hostMenu = () =>
      Menu(h, {
        key: 'start-host',
        props: {
          open: true,
          id: `${props.id}-host-menu`,
          triggerId: `${props.id}-host`,
          anchor: `${props.id}-host`,
          items: [
            ...hosts.map(row => ({ value: row.value, label: row.label, disabled: row.disabled === true })),
            { value: addMachineValue, label: 'Add a machine…' },
          ],
          side: 'top',
          align: 'start',
          sideOffset: 4,
          finalFocus: false,
          // The focus lands on the first row however it opened, as VS Code's quick pick and Linear's menus do.
          openMethod: 'keyboard',
          autoHighlight: true,
          ...(phone ? { modal: true } : {}),
        },
        onEmit: {
          Picked: ({ value }) => StartBarMessage.Picked({ value }),
          // The arrow keys are the pointer here: the row they reach is the row whose card opens.
          Highlighted: ({ value, reason }) => (value === null || reason !== 'keyboard' ? undefined : StartBarMessage.PointedHost({ host: value })),
          RequestedQuery: () => undefined,
          Settled: () => undefined,
          RequestedOpen: () => undefined,
          // The chip's own click closes it: a press on the chip is not one outside.
          RequestedClose: ({ reason }) => (reason === 'trigger-press' ? undefined : StartBarMessage.ToggledHost({ open: false })),
        },
        view: menu => {
          const list = menu.positioner(h.div.class(styles.positioner)).children(
            menu
              .popup(h.div.class(classes(styles.popup, anchoredPanel.searchSheet, styles.hosts)))
              .attr('id', `${props.id}-host-popup`)
              .attr('aria-label', 'Runs on')
              .children(
                sheet?.handle(h, () => StartBarMessage.ToggledHost({ open: false })),
                h.div.class(styles.heading).attr('aria-hidden', 'true').children('Runs on'),
                menu.radioGroup({ element: h.div.class(styles.list), value: `host:${props.host}` }).children(
                  ...hosts.map(row => {
                    const rowId = hostRowId(props.id, row.value)
                    const details = row.details ?? ''
                    return (
                      menu
                        .radioItem({ element: h.div, value: row.value, closeOnClick: true })
                        .class(styles.entry)
                        .attr('id', rowId)
                        .attr('data-host-option', row.value)
                        // The row's own words are its description too: a screen reader hears what the card shows.
                        .attr('aria-describedby', details === '' ? undefined : `${rowId}-details`)
                        .on('mouseenter', StartBarMessage.PointedHost({ host: row.value }))
                        .on('mouseleave', payload => StartBarMessage.LeftHost({ host: row.value, at: hoverIntent.at(payload) }))
                        .children(
                          row.selected ? h.span.class(classes(iconMasks.check, styles.check)).attr('aria-hidden', 'true') : h.span.class(styles.spacer),
                          h.span.class(styles.lines).children(
                            h.span.class(truncate).children(row.label),
                            // A phone keeps the second line; on a desktop the same words are in the row's card.
                            details !== '' &&
                              h.span
                                .class(classes(row.disabled === true ? styles.meta : styles.effect, styles.phoneLine))
                                .attr('id', `${rowId}-details`)
                                .attr('data-host-details', '')
                                .children(details),
                          ),
                          row.state !== undefined &&
                            row.state !== '' &&
                            h.span.class(classes(styles.endWord, truncate)).attr('data-host-word', row.state).children(row.state),
                        )
                    )
                  }),
                ),
                menu.separator(h.div.class(styles.separator)),
                menu
                  .item({ element: h.div, value: addMachineValue })
                  .class(styles.entry)
                  .attr('data-host-option', addMachineValue)
                  .children(
                    h.span.class(classes(iconMasks.plus, styles.check)).attr('aria-hidden', 'true'),
                    h.span.class(classes(styles.label, truncate)).children('Add a machine…'),
                  ),
              ),
          )
          return h.span.children(menu.backdrop(h.div.class(classes(anchoredPanel.backdrop, sheet?.backdropClass ?? false))), list)
        },
      })
    /**
     * The card of the row the pointer or the arrow keys are on: the kit's hover card, as the thread list's rows have, so
     * a row says one line and keeps the rest one rest away (owner review of the Runs on pictures).
     */
    const hostCard = () => {
      const row = hosts.find(each => each.value === model.hover.open)
      const details = row?.details ?? ''
      const PreviewCard = hoverIntent.previewCard()
      if (row === undefined || details === '' || PreviewCard === undefined) return null
      const rowId = hostRowId(props.id, row.value)
      return PreviewCard(h, {
        key: 'start-host-card',
        props: {
          open: true,
          triggerId: rowId,
          // Placed against the whole row, past its end, so it never covers the row's own words.
          anchor: rowId,
          side: 'inline-end',
          align: 'start',
          sideOffset: 16,
          collisionPadding: 8,
          positionMethod: 'fixed',
        },
        onEmit: {
          RequestedOpen: () => undefined,
          // The intent owns that timing: a card the kit closed on its own hover would close under the pointer on its way in.
          RequestedClose: ({ reason }) => (hoverIntent.owns(reason) ? undefined : StartBarMessage.ClosedHostCard()),
          Settled: () => undefined,
        },
        view: card =>
          h.div.attr('data-part', 'start-host-card').children(
            card.portal(h.div)?.children(
              card.positioner(h.div.class(hoverCard.positioner)).children(
                card
                  .popup(h.div.class(classes(hoverCard.popup, styles.hostCard)))
                  .attr('data-start-host-card', row.value)
                  .on('mouseenter', StartBarMessage.PointedHost({ host: row.value }))
                  .on('mouseleave', payload => StartBarMessage.LeftHost({ host: row.value, at: hoverIntent.at(payload) }))
                  .children(
                    h.div.class(hoverCard.head).children(h.span.class(classes(hoverCard.title, truncate)).children(row.label)),
                    h.div
                      .class(hoverCard.line)
                      .children(
                        h.span.class(classes(iconMasks.monitor, hoverCard.lineGlyph)).attr('data-line-glyph', '').attr('aria-hidden', 'true'),
                        h.span.children(details),
                      ),
                  ),
              ),
            ),
          ),
      })
    }
    const host = h.span.class(styles.hostSpot).children(hostChip, model.hostOpen && hostMenu(), model.hostOpen && hostCard())
    // An offline chosen machine would swallow the text: say it is offline and name a machine free right now.
    const pickedHost = props.host === '' ? undefined : model.hosts.find(entry => entry.id === props.host)
    const offline = pickedHost?.state === 'Offline' ? pickedHost : undefined
    const free = model.hosts.find(
      entry => !entry.disabled && !entry.noThreads && entry.starts === '' && entry.busy !== null && entry.slots !== null && entry.busy < entry.slots,
    )
    const freeLabel = free?.label ?? 'This machine'
    const suggestion =
      offline === undefined
        ? null
        : h.div
            .attr('data-start-offline', offline.id)
            .attr('role', 'status')
            .class(styles.suggestion)
            .children(
              h.span
                .class(styles.suggestionText)
                .children(
                  `${offline.label} is offline. Your text is kept. ${free === undefined ? 'You can start it on this machine.' : `${free.label} is free right now.`}`,
                ),
              h.button
                .attr('type', 'button')
                .attr('data-start-use-host', free?.id ?? 'local')
                .class(styles.suggestionAction)
                .on('click', StartBarMessage.Picked({ value: free === undefined ? 'host:' : `host:${free.id}` }))
                .children(`Use ${freeLabel}`),
              h.button
                .attr('type', 'button')
                .attr('data-start-pick-host', '')
                .class(styles.suggestionAction)
                .on('click', StartBarMessage.ToggledHost({ open: true }))
                .children('Pick a machine'),
            )
    return h.span.class(styles.bar).attr('id', props.id).attr('data-part', 'start-bar').children(where, host, suggestion)
  },
})

export const StartBar = StartBarNoDeps.pipe(Component.provide([LoadOptions.layer, LoadHosts.layer, Remember.layer], { local: true }))
