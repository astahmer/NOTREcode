import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { meterBar } from '@notrecode/web-plugin/meter-bar'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Duration, Effect, Option, Record, Schema } from 'effect'
import { FleetHost, fleetCandidates, fleetEnroll, fleetHostForget, fleetHosts, fleetHostSet } from '../contracts.ts'

/**
 * The Fleet panel (`fleet.hosts`): every machine this coordinator knows, the way dshfiles' Hosts page and Tailscale's
 * Machines list show them — one row per host with a status dot, its name, what it is, what it holds and when it was last
 * seen — and, pressed open, the controls Buildkite's agent page and dshfiles' Edit host carry: the Auto weight, a pause
 * for a while or until resumed, a note, Tailscale's rename and Forget (previewed first, golden rule 17). "Add a machine"
 * issues an enrollment token and shows the one command to run on the other machine, counting down to the lifetime the
 * coordinator enforces and replaced once it runs out, as GitHub's device-code page never leaves an expired code on
 * screen. Every control is a fleet.hostSet, fleet.hostForget or fleet.enroll call, so the CLI and agents do the same.
 */

const pollMillis = 5_000
const tickMillis = 1_000
const pauses = [
  { label: '1 hour', minutes: 60 },
  { label: '8 hours', minutes: 480 },
  { label: '1 day', minutes: 1_440 },
  { label: 'Until resumed', minutes: 0 },
] as const
const weights = [1, 2, 4] as const

const Candidates = fleetCandidates.output
type Candidates = typeof Candidates.Type
const HostSetInput = fleetHostSet.input
type HostSetInput = typeof HostSetInput.Type

const Join = Schema.Struct({
  command: Schema.String,
  expiresAt: Schema.Number,
  copied: Schema.Boolean,
  /** The suggested machine being set up: the command then names it (`--id`). */
  machine: Schema.NullOr(Schema.String),
})
type Join = typeof Join.Type

/** What `host.metrics` answers that a row draws, read by id so the panel loads without the host-monitor plugin. */
const HostReading = Schema.Struct({
  host: Schema.Struct({ name: Schema.String, cores: Schema.Number }),
  cpuPercent: Schema.NullOr(Schema.Number),
  load: Schema.NullOr(Schema.Struct({ one: Schema.Number })),
  memory: Schema.NullOr(Schema.Struct({ totalBytes: Schema.Number, usedBytes: Schema.Number })),
  disk: Schema.NullOr(Schema.Struct({ totalBytes: Schema.Number, availableBytes: Schema.Number })),
  /**
   * The probes that did not answer for this reading, each with the reason and the one step that would fix it. Kept so a
   * meter with no number says why instead of nothing: a worker whose PATH cannot find `sysctl` reads as no memory and no
   * load, which is a fault on that machine and not a silence.
   */
  unavailable: Schema.optionalKey(Schema.Array(Schema.Struct({ probe: Schema.String, reason: Schema.String, hint: Schema.String }))),
})
type HostReading = typeof HostReading.Type
const decodeReading = Schema.decodeUnknownOption(HostReading)
/** A host's last reading and when it was taken: kept when a read fails, so a slow host dims instead of losing its meters. */
const KeptReading = Schema.Struct({ reading: HostReading, at: Schema.Number, missed: Schema.Boolean })
type KeptReading = typeof KeptReading.Type
const staleAfterMillis = 2 * pollMillis
const isStale = (kept: KeptReading, now: number) => kept.missed || now - kept.at > staleAfterMillis

const HostsModel = Schema.Struct({
  hosts: Schema.NullOr(Schema.Array(FleetHost)),
  error: Schema.NullOr(Schema.String),
  /** The host whose controls are open; one at a time, like a disclosure list. */
  open: Schema.NullOr(Schema.String),
  draft: Schema.String,
  nameDraft: Schema.String,
  /** What forgetting the open host would remove, as fleet.hostForget previewed it; null until Forget is pressed. */
  forget: Schema.NullOr(Schema.Struct({ host: Schema.String, summary: Schema.String })),
  join: Schema.NullOr(Join),
  /** What plugins found that could join (a tailnet's computers); null until read. */
  candidates: Schema.NullOr(Candidates),
  /** Candidates were asked for once: an empty fleet reads them on its first roster, Add a machine reuses the answer. */
  candidatesAsked: Schema.Boolean,
  /** The suggested machine picked from the empty state before any join command exists: the command names it once shown. */
  chosen: Schema.NullOr(Schema.String),
  titles: Schema.Record(Schema.String, Schema.String),
  /** The clock the countdown and "seen" times read: each read and each tick carries it. */
  now: Schema.Number,
  /** A fresh token was asked for because the shown one ran out; the answer replaces the command. */
  renewing: Schema.Boolean,
  /** Each connected host's last machine reading, by host id; a host that never answered has none. */
  readings: Schema.Record(Schema.String, KeptReading),
  /** The coordinator's machine, which runs no fleet work but carries the server: null until read or when nothing reads it. */
  local: Schema.NullOr(HostReading),
})
type HostsModel = typeof HostsModel.Type

export const HostsMessage = UiSchema.TaggedEnum({
  Seen: { hosts: Schema.Array(FleetHost), now: Schema.Number },
  Titled: { titles: Schema.Record(Schema.String, Schema.String) },
  Read: { readings: Schema.Record(Schema.String, HostReading), missed: Schema.Array(Schema.String), at: Schema.Number, local: Schema.NullOr(HostReading) },
  Failed: { message: Schema.String },
  Toggled: { host: Schema.String },
  Drafted: { text: Schema.String },
  NameDrafted: { text: Schema.String },
  NameSaved: { host: Schema.String },
  ForgetAsked: { host: Schema.String },
  ForgetPreviewed: { host: Schema.String, summary: Schema.String },
  ForgetConfirmed: { host: Schema.String },
  ForgetCancelled: {},
  Weighted: { host: Schema.String, weight: FleetHost.fields.weight },
  Paused: { host: Schema.String, minutes: Schema.Number },
  Resumed: { host: Schema.String },
  NoteSaved: { host: Schema.String },
  Changed: {},
  JoinAsked: {},
  JoinShown: { command: Schema.String, expiresAt: Schema.Number, now: Schema.Number },
  JoinClosed: {},
  Ticked: { now: Schema.Number },
  JoinCopyAsked: {},
  JoinCopied: { copied: Schema.Boolean },
  CandidatesSeen: { candidates: Candidates },
  SetUpAsked: { machine: Schema.NullOr(Schema.String) },
  /** Listen on this machine's network address (the tailnet's), then issue a command the other machine can dial. */
  ListenAsked: { address: Schema.String },
})

const failed = (error: unknown) => HostsMessage.Failed({ message: describeError(error) })

/** `fleet.hosts`, after `delayMillis`: one loop per panel, since `switch` drops the pending read when a change reloads. */
export class LoadHosts extends Command.Service<LoadHosts>()('fleet-hosts/Load', {
  args: { delayMillis: Schema.Number },
  success: HostsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ delayMillis }) =>
        Effect.sleep(Duration.millis(delayMillis)).pipe(
          Effect.andThen(client.invoke(fleetHosts, {})),
          Effect.flatMap(output => Effect.map(Clock.currentTimeMillis, now => HostsMessage.Seen({ hosts: output.hosts, now }))),
          Effect.catch(error => Effect.succeed(failed(error))),
        )
    }),
  )
}

export class SetHost extends Command.Service<SetHost>()('fleet-hosts/Set', { args: { input: HostSetInput }, success: HostsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ input }) => client.invoke(fleetHostSet, input).pipe(Effect.match({ onSuccess: () => HostsMessage.Changed(), onFailure: failed }))
    }),
  )
}

export class ForgetHost extends Command.Service<ForgetHost>()('fleet-hosts/Forget', {
  args: { host: Schema.String, confirm: Schema.Boolean },
  success: HostsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ host, confirm }) =>
        client.invoke(fleetHostForget, confirm ? { host, confirm: true } : { host }).pipe(
          Effect.match({
            onSuccess: output => (output.forgotten ? HostsMessage.Changed() : HostsMessage.ForgetPreviewed({ host, summary: output.summary })),
            onFailure: failed,
          }),
        )
    }),
  )
}

export class Enroll extends Command.Service<Enroll>()('fleet-hosts/Enroll', { args: {}, success: HostsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(fleetEnroll, {}).pipe(
          Effect.flatMap(enrollment =>
            Effect.map(Clock.currentTimeMillis, now =>
              HostsMessage.JoinShown({
                command: `notre worker join ${enrollment.url} --token ${enrollment.token}`,
                expiresAt: now + enrollment.expiresInMs,
                now,
              }),
            ),
          ),
          Effect.catch(error => Effect.succeed(failed(error))),
        )
    }),
  )
}

/**
 * Points the coordinator at `address` (`fleet.listen`, applied at once as a new generation), then issues a fresh join
 * command on it: the one-click fix for a command only this machine could reach (owner 2026-12-14). By id, so the panel
 * needs no dependency on the config plugin.
 */
export class ListenAndEnroll extends Command.Service<ListenAndEnroll>()('fleet-hosts/ListenAndEnroll', {
  args: { address: Schema.String },
  success: HostsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ address }) =>
        client.invokeById('config.set', { key: 'fleet.listen', value: { host: address, port: 0 } }).pipe(
          Effect.andThen(client.invoke(fleetEnroll, {})),
          Effect.flatMap(enrollment =>
            Effect.map(Clock.currentTimeMillis, now =>
              HostsMessage.JoinShown({
                command: `notre worker join ${enrollment.url} --token ${enrollment.token}`,
                expiresAt: now + enrollment.expiresInMs,
                now,
              }),
            ),
          ),
          Effect.catch(error => Effect.succeed(failed(error))),
        )
    }),
  )
}

/** The titles of the threads hosts hold, read by id so the panel needs no dependency on the threads plugin. */
const ThreadTitle = Schema.Struct({ title: Schema.String })
const decodeTitle = Schema.decodeUnknownOption(ThreadTitle)

export class LoadTitles extends Command.Service<LoadTitles>()('fleet-hosts/Titles', { args: { ids: Schema.Array(Schema.String) }, success: HostsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) =>
        Effect.forEach(
          ids,
          id =>
            client.invokeById('threads.get', { thread: id }, { readOnly: true }).pipe(
              Effect.match({
                onSuccess: output => [id, Option.match(decodeTitle(output), { onNone: () => '', onSome: thread => thread.title })] as const,
                onFailure: () => [id, ''] as const,
              }),
            ),
          { concurrency: 4 },
        ).pipe(Effect.map(pairs => HostsMessage.Titled({ titles: Object.fromEntries(pairs) })))
    }),
  )
}

/**
 * Every connected host's machine and this one, as the Host panel reads them (`host.metrics`, a worker through the
 * coordinator): asked only while a Fleet panel is open, so an idle fleet samples nothing for it.
 */
export class LoadReadings extends Command.Service<LoadReadings>()('fleet-hosts/Readings', {
  args: { workers: Schema.Array(Schema.String) },
  success: HostsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const read = (input: { readonly worker?: string }) =>
        client.invokeById('host.metrics', input, { readOnly: true }).pipe(
          Effect.map(decodeReading),
          Effect.orElseSucceed(() => Option.none<HostReading>()),
        )

      return ({ workers }) =>
        Effect.all([Effect.forEach(workers, worker => Effect.map(read({ worker }), reading => [worker, reading] as const), { concurrency: 4 }), read({})], {
          concurrency: 2,
        }).pipe(
          Effect.flatMap(([pairs, local]) =>
            Effect.map(Clock.currentTimeMillis, at =>
              HostsMessage.Read({
                readings: Object.fromEntries(pairs.flatMap(([worker, reading]) => (Option.isSome(reading) ? [[worker, reading.value] as const] : []))),
                missed: pairs.flatMap(([worker, reading]) => (Option.isNone(reading) ? [worker] : [])),
                at,
                local: Option.getOrNull(local),
              }),
            ),
          ),
        )
    }),
  )
}

/** A failed read offers nothing: Add a machine still shows the command to run by hand. */
export class LoadCandidates extends Command.Service<LoadCandidates>()('fleet-hosts/Candidates', { args: {}, success: HostsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(fleetCandidates, {}).pipe(
          Effect.match({
            onSuccess: candidates => HostsMessage.CandidatesSeen({ candidates }),
            onFailure: () => HostsMessage.CandidatesSeen({ candidates: { candidates: [], notes: [] } }),
          }),
        )
    }),
  )
}

export class Tick extends Command.Service<Tick>()('fleet-hosts/Tick', { args: {}, success: HostsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.sleep(Duration.millis(tickMillis)).pipe(
        Effect.andThen(Clock.currentTimeMillis),
        Effect.map(now => HostsMessage.Ticked({ now })),
      ),
    ),
  )
}

/** Best effort: a page without a clipboard (plain HTTP on a LAN) leaves the command selectable. */
export class CopyJoin extends Command.Service<CopyJoin>()('fleet-hosts/Copy', { args: { text: Schema.String }, success: HostsMessage }) {
  static readonly layer = this.toLayer(Effect.succeed(({ text }) => Effect.map(copyText(text), copied => HostsMessage.JoinCopied({ copied }))))
}

/** The command for the machine being set up: the enrollment's, naming that machine so it joins under its own name. */
const joinCommand = (join: Join) => (join.machine === null ? join.command : `${join.command} --id ${join.machine}`)

/** The loopback host a join command names, or null: another machine dialling it reaches itself, never this coordinator. */
const loopbackHost = (command: string) => {
  const host = /ws:\/\/(\[[^\]]+\]|[^:/\s]+)/u.exec(command)?.[1] ?? ''
  return host === 'localhost' || host === '[::1]' || host.startsWith('127.') ? host : null
}

const ago = (at: number, now: number) => TextKit.age({ now, at, style: 'detail' })
const left = (until: number, now: number) => {
  const minutes = Math.max(1, Math.round((until - now) / 60_000))
  if (minutes < 60) return `${minutes}m left`
  return minutes < 1_440 ? `${Math.round(minutes / 60)}h left` : `${Math.round(minutes / 1_440)}d left`
}
/** What is left of a join command, as a clock reads it: `9:58`, `0:07`. */
const countdown = (until: number, now: number) => {
  const seconds = Math.max(0, Math.ceil((until - now) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(bytes < 10 * 1024 ** 3 ? 1 : 0)} GB`
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`

type Tone = 'success' | 'accent' | 'warning' | 'muted'

/** What a row's status dot and badge say. */
interface HostStatus {
  readonly tone: Tone
  readonly label: string
}

/** The words a row's status dot and badge say. */
const statusOf = (host: FleetHost, now: number): HostStatus => {
  // A pause is a person's decision, so it shows even on a host that is not connected right now.
  if (host.paused) return { tone: 'warning', label: host.pausedUntil === null ? 'Paused until resumed' : `Paused · ${left(host.pausedUntil, now)}` }
  if (host.status === 'draining') return { tone: 'warning', label: 'Draining' }
  if (host.status === 'offline' && host.denied !== null) return { tone: 'warning', label: `Needs enrolling · refused ${ago(host.denied.at, now)}` }
  if (host.status === 'offline' && host.landing.length > 0)
    return { tone: 'accent', label: `Landing · lane ${host.landing.map(gate => gate.lane).join(', ')} · no worker` }
  if (host.status === 'offline') return { tone: 'muted', label: host.lastSeenAt === 0 ? 'Never connected' : `Offline · seen ${ago(host.lastSeenAt, now)}` }
  if (host.status === 'busy') return { tone: 'accent', label: `Busy · ${host.outstanding}/${host.slots}` }
  return { tone: 'success', label: 'Online' }
}

/** What the host is and has, in one line: platform, cores, slots, free disk and memory it last reported. */
const resourcesOf = (host: FleetHost) =>
  [
    host.platform === 'unknown' ? '' : `${host.platform}${host.arch === 'unknown' ? '' : ` ${host.arch}`}`,
    host.cpus > 0 ? plural(host.cpus, 'cpu') : '',
    host.slots > 0 ? plural(host.slots, 'slot') : '',
    host.freeDiskBytes === null ? '' : `${gb(host.freeDiskBytes)} disk free`,
    host.freeMemoryBytes === null ? '' : `${gb(host.freeMemoryBytes)} memory free`,
  ]
    .filter(Boolean)
    .join(' · ')

/** Beszel's thresholds: amber past 65 %, red past 90 %. */
const meterThresholds = { warning: 0.65, danger: 0.9 }
const percent = (share: number) => `${Math.round(share)}%`

/**
 * One row's meters, Beszel's All Systems columns: CPU, memory, load over the cores, disk used, and the slots free. A
 * column a host cannot fill keeps its cell, empty, so the columns line up down the list; a paused host has no free slot.
 */
const meterColumns = [
  { kind: 'cpu', label: 'CPU' },
  { kind: 'memory', label: 'Memory' },
  { kind: 'load', label: 'Load' },
  { kind: 'disk', label: 'Disk' },
  { kind: 'slots', label: 'Slots' },
] as const

/**
 * The probes behind each meter. A reading is a sum of them — macOS has no memory total without `sysctl` and no used
 * bytes without `vm_stat`, Linux reads both from `/proc` — so a dash names the first of its own probes that failed.
 */
const meterProbes = {
  cpu: ['cpu', 'processes'],
  memory: ['memory', 'cpu'],
  load: ['load', 'cpu'],
  disk: ['disk'],
  slots: [],
} as const

/** Why a meter has no number, in the machine's words and with its way out; null when every probe behind it answered. */
const reasonFor = (reading: HostReading | null, kind: keyof typeof meterProbes): string | null => {
  const failed = (reading?.unavailable ?? []).find(entry => meterProbes[kind].some(probe => probe === entry.probe))
  return failed === undefined ? null : `${failed.reason} ${failed.hint}`
}

const metersOf = (reading: HostReading | null, slots: { readonly outstanding: number; readonly slots: number } | null) => {
  if (reading === null) return meterColumns.map(column => ({ kind: column.kind, label: column.label, measure: null, reason: null }))
  const measures = {
    cpu: reading.cpuPercent === null ? null : { value: reading.cpuPercent, max: 100, text: percent(reading.cpuPercent) },
    memory:
      reading.memory === null || reading.memory.totalBytes === 0
        ? null
        : {
            value: reading.memory.usedBytes,
            max: reading.memory.totalBytes,
            text: percent((reading.memory.usedBytes / reading.memory.totalBytes) * 100),
          },
    load: reading.load === null || reading.host.cores === 0 ? null : { value: reading.load.one, max: reading.host.cores, text: reading.load.one.toFixed(2) },
    disk:
      reading.disk === null || reading.disk.totalBytes === 0
        ? null
        : {
            value: reading.disk.totalBytes - reading.disk.availableBytes,
            max: reading.disk.totalBytes,
            text: percent(((reading.disk.totalBytes - reading.disk.availableBytes) / reading.disk.totalBytes) * 100),
          },
    slots:
      slots === null || slots.slots === 0
        ? null
        : { value: slots.outstanding, max: slots.slots, text: `${Math.max(0, slots.slots - slots.outstanding)}/${slots.slots} free` },
  }
  return meterColumns.map(column => ({
    kind: column.kind,
    label: column.label,
    measure: measures[column.kind],
    reason: measures[column.kind] === null ? reasonFor(reading, column.kind) : null,
  }))
}

const mono = { fontFamily: 'mono', fontSize: 'xs' } as const
const badge = {
  paddingInline: 0.75,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border',
  borderRadius: 'sm',
  fontSize: 'xs',
  lineHeight: 'tight',
  whiteSpace: 'nowrap',
} as const
// Lucide's copy and check, filled by the text colour: GitHub's and Tailscale's icon in the command's corner.
const copyIcon = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='14' height='14' x='8' y='8' rx='2'/%3E%3Cpath d='M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'/%3E%3C/svg%3E")`
const checkIcon = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E")`
const glyph = { width: '14px', height: '14px', backgroundColor: 'currentColor', maskRepeat: 'no-repeat', maskSize: 'contain' } as const

const styles = {
  root: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '1120px',
    minWidth: 0,
    marginInline: 'auto',
    padding: 3,
    color: 'fg',
    fontFamily: 'sans',
    phone: { padding: 1.5 },
  }),
  header: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5 }),
  titleRow: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, minWidth: 0 }),
  add: css.class({ flexShrink: 0 }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold', lineHeight: 'snug' }),
  count: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  list: css.class({
    display: 'flex',
    flexDirection: 'column',
    containerType: 'inline-size',
    margin: 0,
    padding: 0,
    listStyle: 'none',
    minWidth: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'bg-raised',
  }),
  item: css.class({
    display: 'grid',
    // One width for the action column on every row, this machine's included, so the meters line up down the list.
    gridTemplateColumns: 'minmax(0, 1fr) 6rem',
    alignItems: 'start',
    minWidth: 0,
    position: 'relative',
    phone: { gridTemplateColumns: 'minmax(0, 1fr)' },
    paneNarrow: { gridTemplateColumns: 'minmax(0, 1fr)' },
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  // A phone or a narrow pane sets Pause and Resume beside the name, above the meters: beside the meters they squeeze five columns into a third.
  quick: css.class({
    justifySelf: 'end',
    minWidth: '5rem',
    marginBlock: 1,
    marginRight: 2,
    phone: { position: 'absolute', top: 0, right: 0 },
    paneNarrow: { position: 'absolute', top: 0, right: 0 },
  }),
  // A table row on a wide screen, Beszel's: the host, then its meters in the same columns on every row; a phone stacks them.
  row: css.class({
    display: 'grid',
    gridTemplateColumns: '10px minmax(0, 15rem) minmax(0, 1fr)',
    alignItems: 'start',
    columnGap: 1.25,
    rowGap: 0.25,
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '44px',
    paddingBlock: 1,
    paddingInline: 2,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'sans',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { gridTemplateColumns: '10px minmax(0, 1fr)' },
    paneTable: { gridTemplateColumns: '10px minmax(0, 1fr)' },
  }),
  rowStatic: css.class({ cursor: 'default', _hover: { backgroundColor: 'transparent' } }),
  // A phone's name line is as tall as the Pause beside it; the dot stays on its middle.
  dot: css.class({
    width: '8px',
    height: '8px',
    marginTop: 0.75,
    borderRadius: 'round',
    phone: { $raw: { marginTop: '18px' } },
    paneNarrow: { $raw: { marginTop: '18px' } },
  }),
  dotTone: {
    success: css.class({ backgroundColor: 'success' }),
    accent: css.class({ backgroundColor: 'accent' }),
    warning: css.class({ backgroundColor: 'warning' }),
    muted: css.class({ backgroundColor: 'fg-subtle' }),
  } satisfies Record<Tone, string>,
  main: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  nameRow: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    phone: { $raw: { minHeight: '44px', paddingRight: '6rem' } },
    paneNarrow: { $raw: { minHeight: '44px', paddingRight: '6rem' } },
  }),
  name: css.class({ fontWeight: 'semibold', overflowWrap: 'anywhere' }),
  id: css.class(mono, { color: 'fg-subtle' }),
  // One class per tone: two colour atoms on one badge resolve by stylesheet order, not by the order they are listed.
  badge: css.class(badge, { color: 'fg-muted' }),
  badgeWarning: css.class(badge, { color: 'warning-ink' }),
  badgeAccent: css.class(badge, { color: 'accent-ink' }),
  meta: css.class({ color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  meters: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(5, minmax(0, 1fr))',
    maxWidth: '48rem',
    columnGap: 2,
    rowGap: 1,
    paddingTop: 0.5,
    '@container (inline-size < 32rem)': { columnGap: 1 },
    phone: { gridColumn: '2 / -1' },
    paneTable: { gridColumn: '2 / -1' },
    paneNarrow: { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' },
  }),
  metersStale: css.class({ opacity: 0.5 }),
  meterCell: css.class({ display: 'grid', rowGap: 0.5, minWidth: 0 }),
  // A phone or a pane too tight for the table labels each meter in its cell instead: the meters fold under the host's name.
  columnsRow: css.class({ minHeight: 'auto', paddingBlock: 0.75, phone: { display: 'none' }, paneTable: { display: 'none' } }),
  meterCellLabel: css.class({ display: 'none', color: 'fg-muted', fontSize: 'xs', phone: { display: 'block' }, paneTable: { display: 'block' } }),
  columnsHost: css.class({ paddingTop: 0.5, color: 'fg-muted', fontSize: 'xs', phone: { display: 'none' } }),
  meterLabel: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  meterValue: css.class(mono, { color: 'fg', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }),
  note: css.class({ color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  seen: css.class({ color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
  controls: css.class({
    gridColumn: '1 / -1',
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    paddingTop: 0.5,
    paddingBottom: 2,
    paddingRight: 2,
    $raw: { paddingLeft: '36px' },
    minWidth: 0,
    phone: { paddingLeft: 2 },
  }),
  field: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, minWidth: 0 }),
  label: css.class({ minWidth: '72px', color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  input: css.class({
    flex: '1 1 240px',
    boxSizing: 'border-box',
    minWidth: 0,
    height: '32px',
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    phone: { height: '44px', fontSize: 'field' },
  }),
  forget: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'danger',
    borderRadius: 'md',
    minWidth: 0,
  }),
  forgetText: css.class({ flex: '1 1 240px', color: 'fg', fontSize: 'xs', overflowWrap: 'anywhere' }),
  join: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.5,
    paddingInline: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'bg-raised',
  }),
  codeBox: css.class({ position: 'relative', minWidth: 0 }),
  code: css.class(mono, {
    margin: 0,
    paddingBlock: 1,
    paddingLeft: 1.25,
    paddingRight: 5,
    borderRadius: 'md',
    backgroundColor: 'bg-code',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-all',
    userSelect: 'all',
  }),
  copy: css.class({
    position: 'absolute',
    top: '4px',
    right: '4px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { width: '44px', height: '44px' },
    touch: { width: '44px', height: '44px' },
  }),
  copyGlyph: css.class(glyph, { maskImage: copyIcon }),
  checkGlyph: css.class(glyph, { maskImage: checkIcon }),
  candidates: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, paddingTop: 0.5, minWidth: 0 }),
  candidate: css.class({
    display: 'grid',
    gridTemplateColumns: '10px minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: 1.25,
    minHeight: '44px',
    paddingBlock: 0.75,
    paddingInline: 1.5,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  notice: css.class({
    margin: 0,
    paddingBlock: 4,
    paddingInline: 3,
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: 'border-strong',
    color: 'fg-muted',
    textAlign: 'center',
  }),
  /** A compact inline notice: one line of muted warning text with its fix beside it, no red block over the panel. */
  loopbackNote: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 1.5,
    rowGap: 0.75,
    margin: 0,
    paddingBlock: 0.75,
    paddingInline: 1.25,
    borderRadius: 'sm',
    backgroundColor: 'warning-subtle',
    color: 'warning-ink',
    fontSize: 'xs',
    overflowWrap: 'anywhere',
  }),
  noteText: css.class({ flex: '1 1 16rem', minWidth: 0 }),
  error: css.class({
    margin: 0,
    paddingBlock: 1.25,
    paddingInline: 1.5,
    borderRadius: 'md',
    backgroundColor: 'danger-subtle',
    color: 'danger-ink',
    overflowWrap: 'anywhere',
  }),
}

const started: HostsModel = {
  hosts: null,
  error: null,
  open: null,
  draft: '',
  nameDraft: '',
  forget: null,
  join: null,
  candidates: null,
  candidatesAsked: false,
  chosen: null,
  titles: {},
  now: 0,
  renewing: false,
  readings: {},
  local: null,
}

const setHost = (input: HostSetInput) => SetHost.make({ input })

const HostsPanelDef = Html.component({ name: 'FleetHostsPanel', model: HostsModel, message: HostsMessage, events: IslandEvents })

export const HostsPanelNoDeps = HostsPanelDef.make({
  init: $ => $.set(started).run(LoadHosts.make({ delayMillis: 0 })),
  update: {
    Seen: ($, seen) => {
      const ids = [...new Set(seen.hosts.flatMap(host => host.threads))].filter(id => !(id in $.model.titles))
      // An empty fleet offers the machines that could join right away, not only behind Add a machine.
      const ask = seen.hosts.length === 0 && !$.model.candidatesAsked
      const read = $.evolve({ hosts: seen.hosts, now: seen.now, error: null, candidatesAsked: $.model.candidatesAsked || ask })
      const workers = seen.hosts.filter(host => host.connected).map(host => host.id)
      const polling = read.run(LoadHosts.make({ delayMillis: pollMillis }))
      const polled = seen.hosts.length === 0 ? polling : polling.run(LoadReadings.make({ workers }))
      const next = ask ? polled.run(LoadCandidates.make()) : polled
      return ids.length === 0 ? next : next.run(LoadTitles.make({ ids }))
    },
    Titled: ($, titled) => $.evolve({ titles: titles => ({ ...titles, ...titled.titles }) }),
    Read: ($, read) =>
      $.evolve({
        readings: readings => ({
          ...Object.fromEntries(
            read.missed.flatMap(worker => {
              const kept = readings[worker]
              return kept === undefined ? [] : [[worker, { reading: kept.reading, at: kept.at, missed: true }] as const]
            }),
          ),
          ...Record.map(read.readings, reading => ({ reading, at: read.at, missed: false })),
        }),
        local: read.local,
      }),
    Failed: ($, failure) => $.evolve({ error: failure.message }),
    Toggled: ($, toggled) => {
      const host = $.model.hosts?.find(candidate => candidate.id === toggled.host)
      return $.evolve({ open: $.model.open === toggled.host ? null : toggled.host, draft: host?.note ?? '', nameDraft: host?.name ?? '', forget: null })
    },
    Drafted: ($, drafted) => $.evolve({ draft: drafted.text }),
    NameDrafted: ($, drafted) => $.evolve({ nameDraft: drafted.text }),
    NameSaved: ($, saved) => $.run(setHost({ host: saved.host, name: $.model.nameDraft.trim() })),
    ForgetAsked: ($, asked) => $.evolve({ forget: null }).run(ForgetHost.make({ host: asked.host, confirm: false })),
    ForgetPreviewed: ($, previewed) => $.evolve({ forget: { host: previewed.host, summary: previewed.summary }, error: null }),
    ForgetConfirmed: ($, confirmed) => $.evolve({ forget: null, open: null }).run(ForgetHost.make({ host: confirmed.host, confirm: true })),
    ForgetCancelled: $ => $.evolve({ forget: null }),
    Weighted: ($, weighted) => $.run(setHost({ host: weighted.host, weight: weighted.weight })),
    Paused: ($, paused) => $.run(setHost({ host: paused.host, pauseMinutes: paused.minutes })),
    Resumed: ($, resumed) => $.run(setHost({ host: resumed.host, resume: true })),
    NoteSaved: ($, saved) => $.run(setHost({ host: saved.host, note: $.model.draft.trim() })),
    Changed: $ => $.evolve({ error: null }).run(LoadHosts.make({ delayMillis: 0 })),
    JoinAsked: $ => ($.model.candidatesAsked ? $.run(Enroll.make()) : $.evolve({ candidatesAsked: true }).run(Enroll.make(), LoadCandidates.make())),
    ListenAsked: ($, asked) => $.evolve({ renewing: true }).run(ListenAndEnroll.make({ address: asked.address })),
    CandidatesSeen: ($, seen) => $.evolve({ candidates: seen.candidates }),
    SetUpAsked: ($, asked) =>
      $.model.join === null
        ? $.evolve({ chosen: asked.machine }).run(Enroll.make())
        : $.evolve({ join: { ...$.model.join, machine: asked.machine, copied: false } }),
    JoinShown: ($, shown) => {
      const next = $.evolve({
        join: { command: shown.command, expiresAt: shown.expiresAt, copied: false, machine: $.model.join?.machine ?? $.model.chosen },
        chosen: null,
        now: shown.now,
        renewing: false,
        error: null,
      })
      // One clock per shown command: a renewal replaces the command while the clock that asked for it keeps running.
      return $.model.join === null ? next.run(Tick.make()) : next
    },
    JoinClosed: $ => $.evolve({ join: null, renewing: false }),
    JoinCopyAsked: $ => ($.model.join === null ? $ : $.run(CopyJoin.make({ text: joinCommand($.model.join) }))),
    JoinCopied: ($, copied) => ($.model.join === null ? $ : $.evolve({ join: { ...$.model.join, copied: copied.copied } })),
    Ticked: ($, ticked) => {
      if ($.model.join === null) return $.evolve({ now: ticked.now })
      const expired = ticked.now >= $.model.join.expiresAt
      const next = $.evolve({ now: ticked.now, renewing: $.model.renewing || expired }).run(Tick.make())
      return expired && !$.model.renewing ? next.run(Enroll.make()) : next
    },
  },
  view: (h, model: HostsModel) => {
    const controls = (host: FleetHost) =>
      h.div
        .attr('data-fleet-controls', host.id)
        .attr('id', `fleet-controls-${host.id}`)
        .class(styles.controls)
        .children(
          h.div.class(styles.field).children(
            h.span.class(styles.label).children('Name'),
            h.input
              .attr('type', 'text')
              .attr('aria-label', `Name of ${host.id}`)
              .attr('data-fleet-name-input', host.id)
              .attr('placeholder', host.id)
              .attr('maxlength', '80')
              .value(model.nameDraft)
              .on('input', ({ value }) => HostsMessage.NameDrafted({ text: value }))
              .class(styles.input),
            h.button
              .attr('type', 'button')
              .attr('data-fleet-name-save', host.id)
              .disabled(model.nameDraft.trim() === host.name)
              .on('click', HostsMessage.NameSaved({ host: host.id }))
              .class(buttonClasses.secondary)
              .children('Rename'),
          ),
          h.div.class(styles.field).children(
            h.span.class(styles.label).children('Auto weight'),
            PanelParts.segmented(h, {
              label: `Auto weight of ${host.id}`,
              value: String(host.weight),
              options: weights.map(weight => ({ value: String(weight), label: `×${weight}` })),
              marker: 'data-fleet-weight',
              choice: true,
              onPick: picked => HostsMessage.Weighted({ host: host.id, weight: weights.find(weight => String(weight) === picked) ?? host.weight }),
            }),
          ),
          h.div.class(styles.field).children(
            h.span.class(styles.label).children('Pause'),
            ...(host.paused
              ? [
                  h.button
                    .attr('type', 'button')
                    .attr('data-fleet-resume', host.id)
                    .on('click', HostsMessage.Resumed({ host: host.id }))
                    .class(buttonClasses.secondary)
                    .children('Resume'),
                ]
              : pauses.map(pause =>
                  h.button
                    .attr('type', 'button')
                    .attr('data-fleet-pause', String(pause.minutes))
                    .on('click', HostsMessage.Paused({ host: host.id, minutes: pause.minutes }))
                    .class(buttonClasses.secondary)
                    .children(pause.label),
                )),
          ),
          h.div.class(styles.field).children(
            h.span.class(styles.label).children('Note'),
            h.input
              .attr('type', 'text')
              .attr('aria-label', `Note for ${host.id}`)
              .attr('data-fleet-note-input', host.id)
              .attr('placeholder', 'Windows; at most one suite; never lands')
              .attr('maxlength', '500')
              .value(model.draft)
              .on('input', ({ value }) => HostsMessage.Drafted({ text: value }))
              .class(styles.input),
            h.button
              .attr('type', 'button')
              .attr('data-fleet-note-save', host.id)
              .disabled(model.draft.trim() === host.note)
              .on('click', HostsMessage.NoteSaved({ host: host.id }))
              .class(buttonClasses.secondary)
              .children('Save'),
          ),
          model.forget?.host === host.id
            ? h.div
                .attr('role', 'alert')
                .attr('data-fleet-forget-preview', host.id)
                .class(styles.forget)
                .children(
                  h.span.class(styles.forgetText).children(`${model.forget.summary.charAt(0).toUpperCase()}${model.forget.summary.slice(1)}.`),
                  h.button
                    .attr('type', 'button')
                    .attr('data-fleet-forget-confirm', host.id)
                    .on('click', HostsMessage.ForgetConfirmed({ host: host.id }))
                    .class(buttonClasses.danger)
                    .children('Forget'),
                  h.button.attr('type', 'button').on('click', HostsMessage.ForgetCancelled()).class(buttonClasses.secondary).children('Cancel'),
                )
            : h.div.class(styles.field).children(
                h.span.class(styles.label).children('Remove'),
                h.button
                  .attr('type', 'button')
                  .attr('data-fleet-forget', host.id)
                  .on('click', HostsMessage.ForgetAsked({ host: host.id }))
                  .class(buttonClasses.secondary)
                  .children('Forget host…'),
              ),
        )

    /**
     * `unread` is why the worker's own probe measured nothing, when it said: a host whose reading never arrived still
     * gets dashes, and a dash that says what to fix on that machine beats one that ends the conversation.
     */
    const meters = (
      owner: string,
      reading: HostReading | null,
      slots: { readonly outstanding: number; readonly slots: number } | null,
      stale = false,
      unread: { readonly reason: string; readonly hint: string } | null = null,
    ) =>
      h.div
        .attr('data-fleet-meters', reading === null ? 'none' : stale ? 'stale' : '')
        .class(stale ? `${styles.meters} ${styles.metersStale}` : styles.meters)
        .children(
          ...metersOf(reading, slots).map(entry => {
            const cell = h.div.attr('data-fleet-meter', entry.kind).class(styles.meterCell)
            const label = h.span.attr('aria-hidden', 'true').class(styles.meterCellLabel).children(entry.label)
            const measure = entry.measure
            const reason = entry.reason ?? (unread === null ? null : `${unread.reason} ${unread.hint}`)
            if (measure === null)
              return cell.children(
                label,
                h.span
                  .attr('data-fleet-meter-value', '')
                  .attr('title', reason ?? undefined)
                  .class(styles.meterValue)
                  .children('—'),
              )
            return cell.children(
              label,
              h.span.attr('data-fleet-meter-value', '').class(styles.meterValue).children(measure.text),
              meterBar(h, {
                key: `meter-${owner}-${entry.kind}`,
                value: measure.value,
                max: measure.max,
                label: entry.label,
                valueText: measure.text,
                tone: 'auto',
                thresholds: meterThresholds,
                size: 'md',
              }),
            )
          }),
        )

    // The meter labels once, above the rows, as a table header: every row's meters share these columns.
    const columnsRow = () =>
      h.li
        .key('fleet-columns')
        .attr('aria-hidden', 'true')
        .attr('data-fleet-columns', '')
        .class(styles.item)
        .children(
          h.div
            .class(`${styles.row} ${styles.rowStatic} ${styles.columnsRow}`)
            .children(
              h.span(),
              h.span.class(styles.columnsHost).children('Host'),
              h.div.class(styles.meters).children(...meterColumns.map(column => h.span.class(styles.meterLabel).children(column.label))),
            ),
        )

    const localRow = (reading: HostReading) =>
      h.li
        .key('fleet-local')
        .attr('data-fleet-local', '')
        .class(styles.item)
        .children(
          h.div
            .class(`${styles.row} ${styles.rowStatic}`)
            .children(
              h.span.attr('aria-hidden', 'true').class(`${styles.dot} ${styles.dotTone.success}`),
              h.span
                .class(styles.main)
                .children(
                  h.span
                    .class(styles.nameRow)
                    .children(
                      h.span.attr('data-fleet-name', '').class(styles.name).children(reading.host.name),
                      h.span.class(styles.badge).children('This machine'),
                    ),
                ),
              meters('local', reading, null),
            ),
        )

    const hostRow = (host: FleetHost) => {
      const status = statusOf(host, model.now)
      const open = model.open === host.id
      const kept = host.connected ? model.readings[host.id] : undefined
      const stale = kept !== undefined && isStale(kept, model.now)
      const resources = kept === undefined ? resourcesOf(host) : ''
      const working = host.threads.map(id => model.titles[id] || id.slice(0, 8))
      return h.li
        .key(host.id)
        .attr('data-fleet-host', host.id)
        .attr('data-status', host.status)
        .class(styles.item)
        .children(
          h.button
            .attr('type', 'button')
            .attr('aria-expanded', open ? 'true' : 'false')
            .attr('aria-controls', `fleet-controls-${host.id}`)
            .on('click', HostsMessage.Toggled({ host: host.id }))
            .class(styles.row)
            .children(
              h.span.attr('aria-hidden', 'true').class(`${styles.dot} ${styles.dotTone[status.tone]}`),
              h.span.class(styles.main).children(
                h.span.class(styles.nameRow).children(
                  h.span
                    .attr('data-fleet-name', '')
                    .class(styles.name)
                    .children(host.name === '' ? host.id : host.name),
                  ...(host.name === '' ? [] : [h.span.attr('data-fleet-id', '').class(styles.id).children(host.id)]),
                  h.span
                    .attr('data-fleet-status', '')
                    .class(status.tone === 'warning' ? styles.badgeWarning : status.tone === 'accent' ? styles.badgeAccent : styles.badge)
                    .children(kept !== undefined && !host.paused && host.status === 'busy' ? 'Busy' : status.label),
                  ...(kept === undefined || !stale
                    ? []
                    : [
                        h.span
                          .attr('data-fleet-stale', '')
                          .class(styles.badgeWarning)
                          .children(`Stale · read ${ago(kept.at, model.now)}`),
                      ]),
                  ...(host.connected || host.lastSeenAt === 0 ? [] : [h.span.class(styles.seen).children(ago(host.lastSeenAt, model.now))]),
                ),
                ...(host.weight === 1 ? [] : [h.span.attr('data-fleet-weight-badge', '').class(styles.meta).children(`Weight ×${host.weight}`)]),
                ...(resources === '' ? [] : [h.span.class(styles.meta).children(resources)]),
                ...(working.length === 0
                  ? []
                  : [
                      h.span
                        .attr('data-fleet-threads', '')
                        .class(styles.meta)
                        .children(`Working on ${working.join(', ')}`),
                    ]),
                ...(host.note === '' ? [] : [h.span.attr('data-fleet-note', '').class(styles.note).children(host.note)]),
              ),
              meters(
                host.id,
                kept === undefined ? null : kept.reading,
                kept === undefined || host.paused ? null : { outstanding: host.outstanding, slots: host.slots },
                stale,
                kept === undefined ? (host.unavailable ?? null) : null,
              ),
            ),
          // A host that never joined has nothing to stop yet: holding it before its first join stays in the opened row.
          ...(!host.paused && host.lastSeenAt === 0
            ? []
            : [
                h.button
                  .attr('type', 'button')
                  .attr('aria-label', `${host.paused ? 'Resume' : 'Pause'} ${host.name === '' ? host.id : host.name}`)
                  .attr(host.paused ? 'data-fleet-quick-resume' : 'data-fleet-quick-pause', host.id)
                  .on('click', host.paused ? HostsMessage.Resumed({ host: host.id }) : HostsMessage.Paused({ host: host.id, minutes: 0 }))
                  .class(`${buttonClasses.secondarySm} ${styles.quick}`)
                  .children(host.paused ? 'Resume' : 'Pause'),
              ]),
          ...(open ? [controls(host)] : []),
        )
    }

    /**
     * Tailscale's Machines list inside Add a machine: the online computers a plugin found that the fleet does not know,
     * each with Set up, which names it in the command above. Nothing runs on the other machine from here.
     */
    const candidateList = (found: Candidates | null) => {
      if (found === null || (found.candidates.length === 0 && found.notes.length === 0)) return []
      return [
        h.div
          .attr('data-fleet-candidates', String(found.candidates.length))
          .class(styles.candidates)
          .children(
            h.span.class(styles.label).children('On your tailnet'),
            ...(found.candidates.length === 0
              ? []
              : [
                  h.ul
                    .attr('aria-label', 'Machines that can join')
                    .class(styles.list)
                    .children(
                      ...found.candidates.map(candidate => {
                        const chosen = model.join?.machine === candidate.name
                        return h.li
                          .key(candidate.name)
                          .attr('data-fleet-candidate', candidate.name)
                          .class(styles.candidate)
                          .children(
                            h.span.attr('aria-hidden', 'true').class(`${styles.dot} ${styles.dotTone.success}`),
                            h.span
                              .class(styles.main)
                              .children(
                                h.span.class(styles.name).children(candidate.name),
                                h.span.class(styles.meta).children([candidate.os, candidate.address].filter(Boolean).join(' · ')),
                              ),
                            h.button
                              .attr('type', 'button')
                              .attr('data-fleet-setup', candidate.name)
                              .attr('aria-pressed', chosen ? 'true' : 'false')
                              .on('click', HostsMessage.SetUpAsked({ machine: chosen ? null : candidate.name }))
                              .class(buttonClasses.secondary)
                              .children(chosen ? 'Selected' : 'Set up'),
                          )
                      }),
                    ),
                ]),
            ...found.notes.map(note => h.span.attr('data-fleet-candidates-note', note.source).class(styles.meta).children(note.message)),
          ),
      ]
    }

    const joinSection = (join: Join) => {
      const loopback = loopbackHost(join.command)
      const self = model.candidates?.self
      return h.section
        .attr('aria-label', 'Add a machine')
        .attr('data-fleet-join', '')
        .class(styles.join)
        .children(
          h.span
            .attr('data-fleet-join-target', join.machine ?? '')
            .class(styles.meta)
            .children(join.machine === null ? 'On the other machine, run:' : `On ${join.machine}, run:`),
          h.div.class(styles.codeBox).children(
            h.pre.class(styles.code).children(joinCommand(join)),
            h.button
              .attr('type', 'button')
              .attr('data-fleet-join-copy', '')
              .attr('aria-label', join.copied ? 'Copied' : 'Copy the command')
              .attr('data-tip', join.copied ? 'Copied' : 'Copy')
              .on('click', HostsMessage.JoinCopyAsked())
              .class(styles.copy)
              .children(h.span.attr('aria-hidden', 'true').class(join.copied ? styles.checkGlyph : styles.copyGlyph)),
          ),
          ...(loopback === null
            ? []
            : [
                h.div
                  .attr('role', 'note')
                  .attr('data-fleet-join-loopback', '')
                  .class(styles.loopbackNote)
                  .children(
                    h.span
                      .class(styles.noteText)
                      .children(
                        self === undefined
                          ? `Other machines can't reach this server: it listens on ${loopback} only. Run notre config set fleet.listen '{"host":"<this machine's tailnet address>","port":0}' here, then add the machine again.`
                          : `Other machines can't reach this server: it listens on ${loopback} only. ${self.address} is ${self.name}'s address on your tailnet (from Tailscale): listening there lets every machine on the tailnet join.`,
                      ),
                    ...(self === undefined
                      ? []
                      : [
                          h.button
                            .attr('type', 'button')
                            .attr('data-fleet-join-listen', self.address)
                            .attr('disabled', model.renewing ? '' : undefined)
                            .attr('aria-busy', model.renewing ? 'true' : 'false')
                            .on('click', HostsMessage.ListenAsked({ address: self.address }))
                            .class(buttonClasses.secondary)
                            .attr('data-tip', `This server also listens on ${self.address}, then the join command uses it`)
                            .children(`Listen on tailnet ${self.address}`),
                        ]),
                  ),
              ]),
          h.div.class(styles.field).children(
            h.span
              .attr('data-fleet-join-expiry', '')
              .attr('role', 'timer')
              .class(styles.meta)
              .children(
                model.renewing
                  ? 'Expired · issuing a new command…'
                  : `Expires in ${countdown(join.expiresAt, model.now)}${join.machine === null ? ' · joins under its hostname; --id <name> picks another' : ''}`,
              ),
            h.button.attr('type', 'button').on('click', HostsMessage.JoinClosed()).class(buttonClasses.secondary).children('Done'),
          ),
          ...candidateList(model.candidates),
        )
    }

    const hosts = model.hosts ?? []
    const here = model.local === null ? 0 : 1
    const connected = hosts.filter(host => host.connected).length + here
    const paused = hosts.filter(host => host.paused).length
    const counts = [plural(hosts.length + here, 'host'), `${connected} connected`, ...(paused === 0 ? [] : [`${paused} paused`])].join(' · ')
    const body =
      model.hosts === null
        ? h.p.attr('role', 'status').class(styles.notice).children('Loading hosts…')
        : hosts.length === 0
          ? h.p
              .attr('role', 'status')
              .attr('data-fleet-state', 'empty')
              .class(styles.notice)
              .children('No machine has joined yet. Add a machine to run tests and turns on it.')
          : h.ul
              .attr('aria-label', 'Hosts')
              .class(styles.list)
              .children(columnsRow(), ...(model.local === null ? [] : [localRow(model.local)]), ...hosts.map(hostRow))
    return h.div
      .attr('data-fleet-panel', '')
      .class(styles.root)
      .children(
        h.header
          .attr('data-panel-header', '')
          .class(styles.header)
          .children(
            h.div
              .class(styles.titleRow)
              .children(
                h.h1.class(styles.title).children('Fleet'),
                ...(model.hosts === null ? [] : [h.span.attr('data-fleet-count', '').class(styles.count).children(counts)]),
              ),
            h.button
              .attr('type', 'button')
              .attr('data-fleet-add', '')
              .on('click', HostsMessage.JoinAsked())
              .class(`${buttonClasses.secondary} ${styles.add}`)
              .children('Add a machine'),
          ),
        ...(model.join === null ? [] : [joinSection(model.join)]),
        ...(model.error === null ? [] : [h.p.attr('role', 'status').attr('data-fleet-state', 'error').class(styles.error).children(model.error)]),
        body,
        // With no machine yet and no join command open, the ones that could join are offered here, one press each.
        ...(hosts.length === 0 && model.hosts !== null && model.join === null ? candidateList(model.candidates) : []),
      )
  },
})

export const HostsPanel = HostsPanelNoDeps.pipe(
  Component.provide([
    LoadHosts.layer,
    SetHost.layer,
    ForgetHost.layer,
    Enroll.layer,
    ListenAndEnroll.layer,
    LoadTitles.layer,
    LoadReadings.layer,
    LoadCandidates.layer,
    Tick.layer,
    CopyJoin.layer,
  ]),
)

export default { component: HostsPanel, events: IslandEvents } satisfies IslandModule
